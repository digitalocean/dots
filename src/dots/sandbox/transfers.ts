/**
 * The parts of `files.upload` and `files.download` that do no network I/O to the
 * sandbox API or to Spaces: reading a local source, writing a destination,
 * planning the parts, and reading the transfer documents. Hand-written; `make
 * generate` does not touch `src/dots/sandbox/`.
 *
 * The orchestration (the API calls, Spaces, retries, cancel) is in
 * `fileTransfers.ts`.
 */

import { createHash } from "node:crypto";
import { once } from "node:events";
import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { Writable } from "node:stream";
import { NotFoundError, SandboxError } from "./errors.js";

/** How many parts are sent at once. */
export const DEFAULT_CONCURRENCY = 4;
/** The most part URLs one `part-upload-urls` call returns. */
export const PART_URL_BATCH = 1000;
/** The most bytes one direct upload carries. Larger uploads use staged parts. */
export const DIRECT_MAX_BYTES = 50 * 1024 * 1024;
/**
 * The limits a test may lower. `partUrlBatch` is the most parts one window sends, and so the most
 * part URLs one `part-upload-urls` call asks for. `directMaxBytes` selects the direct upload path.
 * @internal
 */
export const tuning = { partUrlBatch: PART_URL_BATCH, directMaxBytes: DIRECT_MAX_BYTES };
/** The most parts a transfer can have. */
export const MAX_PARTS = 10_000;
/** Times one part is retried before the upload gives up on it. */
export const PART_RETRIES = 3;
/** Waits before each retry of a part, a `429` or a `503`. */
export const RETRY_DELAYS_MS = [500, 1_000, 2_000];
/** Polls start `POLL_FIRST_MS` apart and grow by `POLL_FACTOR` up to `POLL_MAX_MS`. */
export const POLL_FIRST_MS = 1_000;
export const POLL_FACTOR = 1.5;
export const POLL_MAX_MS = 5_000;
/** Bytes hashed, written or streamed at a time. */
export const CHUNK = 1 << 20;
/** A presigned URL this close to its expiry is treated as expired, so a part is not started on a URL that dies mid-request. */
export const URL_EXPIRY_MARGIN_MS = 30_000;
/** The most times a request to Spaces is repeated with a fresh URL. */
export const MAX_URL_REFRESHES = 3;
/** Statuses from Spaces that are worth sending the same request again. */
export const RETRYABLE_STORAGE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Where time passes. Mutable for tests, which swap `sleep` for a recorder.
 * @internal
 */
export const clock = {
    sleep(ms: number, signal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                reject(signal!.reason);
            };
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    },
    now: () => Date.now(),
};

/** The outcome of `files.upload` and `files.download`. */
export interface FileTransferResult {
    /** The staged transfer's ID. Quote it to support. Absent for a direct transfer. */
    transferId?: string;
    /** Bytes in the file: copied into the sandbox, or written to the destination. */
    bytesWritten: number;
    /** Lowercase hex SHA-256 of those bytes. */
    sha256: string;
}

/** Called as bytes move: `(doneBytes, totalBytes)`. May be async; the transfer waits for it. */
export type ProgressCallback = (done: number, total: number) => void | Promise<void>;

/** A transfer document: what the start, status and part URL routes answer, in the generated camelCase. */
export interface TransferDoc {
    transferId?: string | null;
    status?: string | null;
    partSize?: string | number | null;
    partUrls?: Array<{ partNumber?: number | null; uploadUrl?: string | null }> | null;
    expiresAt?: Date | null;
    bytesWritten?: string | number | null;
    sha256?: string | null;
    errorMessage?: string | null;
    downloadUrl?: string | null;
}

/** Reads an int64 the API sends as a string. Anything else is 0. */
export function toInt(raw: unknown): number {
    const n = Number(raw ?? 0);
    return Number.isFinite(n) ? n : 0;
}

export function sha256Of(): ReturnType<typeof createHash> {
    return createHash("sha256");
}

// -- local source ------------------------------------------------------------

/** What `files.upload` accepts: a local path (a `string`, never the content), bytes, or a `Blob`. */
export type FileSource = string | Uint8Array | ArrayBuffer | Blob;

/** A local file or buffer of known size that several parts can read at once. */
export class Source {
    constructor(
        readonly size: number,
        private readonly read: (offset: number, length: number) => Promise<Uint8Array>,
        private readonly release?: () => Promise<void>,
    ) {}

    /** Reads exactly `length` bytes starting `offset` bytes in, or throws when the file got shorter than it was when the upload started. */
    async readAt(offset: number, length: number): Promise<Uint8Array> {
        const data = await this.read(offset, length);
        if (data.byteLength !== length) {
            throw new SandboxError(
                `the file changed while it was being uploaded: expected ${length} bytes at offset ${offset}, read ${data.byteLength}`,
            );
        }
        return data;
    }

    /** The lowercase hex SHA-256 of the whole source. */
    async sha256(): Promise<string> {
        const digest = sha256Of();
        for (let offset = 0; offset < this.size; ) {
            const chunk = await this.readAt(offset, Math.min(CHUNK, this.size - offset));
            digest.update(chunk);
            offset += chunk.byteLength;
        }
        return digest.digest("hex");
    }

    /** Closes what this source opened. */
    async close(): Promise<void> {
        await this.release?.();
    }
}

/** Opens the thing to upload. A `string` is a path to a local file. */
export async function openSource(source: unknown): Promise<Source> {
    if (typeof source === "string") {
        const handle = await open(source, "r");
        try {
            const { size } = await handle.stat();
            return new Source(size, (offset, length) => readFully(handle, offset, length), () => handle.close());
        } catch (err) {
            await handle.close().catch(() => undefined);
            throw err;
        }
    }
    if (source instanceof Uint8Array) {
        return new Source(source.byteLength, async (offset, length) => source.subarray(offset, offset + length));
    }
    if (source instanceof ArrayBuffer) {
        const view = new Uint8Array(source);
        return new Source(view.byteLength, async (offset, length) => view.subarray(offset, offset + length));
    }
    if (typeof Blob !== "undefined" && source instanceof Blob) {
        return new Source(source.size, async (offset, length) => new Uint8Array(await source.slice(offset, offset + length).arrayBuffer()));
    }
    throw new SandboxError("`source` must be a local path, a Uint8Array, an ArrayBuffer or a Blob");
}

async function readFully(handle: FileHandle, offset: number, length: number): Promise<Uint8Array> {
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
}

// -- local destination -------------------------------------------------------

/** Where `files.download` writes: a path, a Node `Writable`, or a web `WritableStream`. */
export type FileDestination = string | Writable | WritableStream<Uint8Array>;

const REWIND_MESSAGE =
    "the download failed part way and its destination cannot be rewound to start over; pass a path";

/**
 * Where a download is written. A path is written to a sibling `.part` file and
 * renamed into place by `commit`, so a failed download never leaves a partial
 * file and never replaces an existing one. A stream the caller passed is
 * written as is and left open.
 */
export interface Sink {
    write(data: Uint8Array): Promise<void>;
    /** Throws away what was written, so a failed fetch can start over. */
    reset(): Promise<void>;
    /** Finishes a successful download. */
    commit(): Promise<void>;
    /** Removes what a failed download left behind. Never throws. */
    discard(): Promise<void>;
}

class FileSink implements Sink {
    private position = 0;
    constructor(
        private readonly handle: FileHandle,
        private readonly path: string,
        private readonly temp: string,
    ) {}
    async write(data: Uint8Array): Promise<void> {
        let done = 0;
        while (done < data.byteLength) {
            const { bytesWritten } = await this.handle.write(data, done, data.byteLength - done, this.position + done);
            done += bytesWritten;
        }
        this.position += data.byteLength;
    }
    async reset(): Promise<void> {
        await this.handle.truncate(0);
        this.position = 0;
    }
    async commit(): Promise<void> {
        await this.handle.close();
        await rename(this.temp, this.path);
    }
    async discard(): Promise<void> {
        await this.handle.close().catch(() => undefined);
        await unlink(this.temp).catch(() => undefined);
    }
}

class NodeStreamSink implements Sink {
    private written = 0;
    constructor(private readonly stream: Writable) {}
    async write(data: Uint8Array): Promise<void> {
        this.written += data.byteLength;
        if (!this.stream.write(data)) await once(this.stream, "drain");
    }
    async reset(): Promise<void> {
        if (this.written > 0) throw new SandboxError(REWIND_MESSAGE);
    }
    async commit(): Promise<void> {}
    async discard(): Promise<void> {}
}

class WebStreamSink implements Sink {
    private written = 0;
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
    constructor(stream: WritableStream<Uint8Array>) {
        this.writer = stream.getWriter();
    }
    async write(data: Uint8Array): Promise<void> {
        this.written += data.byteLength;
        await this.writer.ready;
        await this.writer.write(data);
    }
    async reset(): Promise<void> {
        if (this.written > 0) throw new SandboxError(REWIND_MESSAGE);
    }
    async commit(): Promise<void> {
        this.writer.releaseLock();
    }
    async discard(): Promise<void> {
        try {
            this.writer.releaseLock();
        } catch {
            // already released
        }
    }
}

/** Opens the download destination: a path, a `Writable` or a `WritableStream`. */
export async function openSink(dest: unknown): Promise<Sink> {
    if (typeof dest === "string") {
        if (!dest.trim()) throw new SandboxError("`dest` is required");
        const temp = `${dest}.${randomBytes(4).toString("hex")}.part`;
        return new FileSink(await open(temp, "wx"), dest, temp);
    }
    if (typeof WritableStream !== "undefined" && dest instanceof WritableStream) return new WebStreamSink(dest);
    const stream = dest as Writable | null | undefined;
    if (stream && typeof stream.write === "function" && typeof stream.on === "function") return new NodeStreamSink(stream);
    throw new SandboxError("`dest` must be a path, a Node Writable or a WritableStream");
}

// -- parts -------------------------------------------------------------------

/** How many parts `size` bytes make. An empty file is one empty part. */
export function partCount(size: number, partSize: number): number {
    return Math.max(1, Math.ceil(size / partSize));
}

/** The `[offset, length]` of 1-based part `number`. */
export function partRange(number: number, size: number, partSize: number): [number, number] {
    const offset = (number - 1) * partSize;
    return [offset, Math.max(0, Math.min(partSize, size - offset))];
}

/** Reads `part_size` from the start response and checks it fits the file. */
export function checkPartSize(raw: unknown, size: number): number {
    const partSize = toInt(raw);
    if (partSize <= 0) throw new SandboxError("the API response did not include a part size");
    if (partCount(size, partSize) > MAX_PARTS) {
        throw new SandboxError(`the file needs more than ${MAX_PARTS} parts at the part size of ${partSize} bytes`);
    }
    return partSize;
}

/** The presigned part URLs received so far, with when they expire. */
export class PartUrls {
    private readonly urls = new Map<number, { url: string; expires?: number }>();

    /** Takes the `partUrls` of a start or `part-upload-urls` response. */
    add(doc: TransferDoc | undefined | null): void {
        const expires = doc?.expiresAt instanceof Date && !Number.isNaN(doc.expiresAt.getTime()) ? doc.expiresAt.getTime() : undefined;
        for (const item of doc?.partUrls ?? []) {
            const number = toInt(item.partNumber);
            if (number > 0 && item.uploadUrl) this.urls.set(number, { url: item.uploadUrl, expires });
        }
    }

    /** The URL for a part, or `undefined` when there is none or it is about to expire. */
    get(number: number, now: number): string | undefined {
        const entry = this.urls.get(number);
        if (!entry) return undefined;
        if (entry.expires !== undefined && entry.expires - now < URL_EXPIRY_MARGIN_MS) return undefined;
        return entry.url;
    }

    /** Forgets a URL that storage refused. */
    drop(number: number): void {
        this.urls.delete(number);
    }

    /** The parts among `numbers` that have no usable URL. */
    missing(numbers: number[], now: number): number[] {
        return numbers.filter((n) => this.get(n, now) === undefined);
    }
}

// -- request bodies and documents --------------------------------------------

/** The body of `POST /files/upload`. */
export function uploadStartBody(path: string, size: number, digest: string, isArchive: boolean) {
    return {
        path,
        sha256: digest,
        sizeBytes: size > 0 ? size : undefined,
        isArchive: isArchive ? true : undefined,
    };
}

/** The body of `POST /files/download`. */
export function downloadStartBody(path: string, asArchive: boolean) {
    return { path, asArchive: asArchive ? true : undefined };
}

/** Checks the sandbox path argument. */
export function requireRemotePath(path: unknown): string {
    if (typeof path !== "string" || !path.trim()) throw new SandboxError("`path` is required");
    return path;
}

/** The size of a staged download in bytes, or 0 when the API has not said. */
export function downloadTotal(doc: TransferDoc | undefined): number {
    return toInt(doc?.bytesWritten);
}

/** The `transferId` of a start response. */
export function requireTransferId(doc: TransferDoc | undefined): string {
    if (!doc?.transferId) throw new SandboxError("the API response did not include a transfer ID");
    return doc.transferId;
}

/**
 * Reads a transfer's status: `true` when completed, `false` while it runs.
 * Throws for a transfer that failed or was canceled, with the API's
 * `errorMessage` as is. A download whose path does not exist throws
 * {@link NotFoundError}.
 */
export function isCompleted(doc: TransferDoc | undefined, kind: "upload" | "download"): boolean {
    const status = doc?.status;
    if (status === "completed") return true;
    if (status === "failed" || status === "aborted") {
        const message = doc?.errorMessage || `the ${kind} ${status === "failed" ? "failed" : "was canceled"}`;
        if (message.toLowerCase().includes("file not found")) throw new NotFoundError(message, 404);
        throw new SandboxError(message);
    }
    return false;
}

/** Checks the `concurrency` option. */
export function requireConcurrency(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new SandboxError("`concurrency` must be a positive integer");
    }
    return value;
}

/** Builds the result of a completed upload and checks the hash the sandbox saw. */
export function uploadResult(doc: TransferDoc | undefined, transferId: string, size: number, digest: string): FileTransferResult {
    const reported = doc?.sha256 || "";
    if (reported && reported !== digest) {
        throw new SandboxError(`the upload failed its integrity check: SHA-256 ${digest} sent, sandbox has ${reported}`);
    }
    return { transferId, bytesWritten: toInt(doc?.bytesWritten) || size, sha256: reported || digest };
}

/** Checks a fetched download against what the status route reported and builds the result. */
export function downloadResult(doc: TransferDoc | undefined, transferId: string, received: number, digest: string): FileTransferResult {
    const expectedSize = toInt(doc?.bytesWritten);
    if (expectedSize && expectedSize !== received) {
        throw new SandboxError(`the download is incomplete: ${received} bytes received, expected ${expectedSize}`);
    }
    const expected = doc?.sha256 || "";
    if (expected && expected !== digest) {
        throw new SandboxError(`the download failed its integrity check: SHA-256 ${digest}, expected ${expected}`);
    }
    return { transferId, bytesWritten: received, sha256: digest };
}

// -- waiting -----------------------------------------------------------------

/**
 * Milliseconds to wait before retrying a `429` or `503`, or `undefined` to
 * give up. `attempt` counts from 0. `Retry-After` wins over the default backoff.
 */
export function transferRetryDelayMs(attempt: number, err: SandboxError): number | undefined {
    if ((err.status !== 429 && err.status !== 503) || attempt >= RETRY_DELAYS_MS.length) return undefined;
    if (err.retryAfter !== undefined) return err.retryAfter * 1_000;
    return RETRY_DELAYS_MS[attempt];
}

/** Milliseconds to wait before retry `attempt` (from 0) of a part. */
export function partDelayMs(attempt: number): number {
    return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

/** Milliseconds to wait after poll `attempt` (from 0). */
export function pollDelayMs(attempt: number): number {
    return Math.min(POLL_FIRST_MS * POLL_FACTOR ** attempt, POLL_MAX_MS);
}

/** Records the transfer on a {@link SandboxError}, for support. */
export function stamp(err: unknown, transferId: string): void {
    if (err instanceof SandboxError && err.transferId === undefined) err.transferId = transferId;
}

/** Calls the progress callback and waits for it. */
export async function report(onProgress: ProgressCallback | undefined, done: number, total: number): Promise<void> {
    if (onProgress) await onProgress(done, total);
}
