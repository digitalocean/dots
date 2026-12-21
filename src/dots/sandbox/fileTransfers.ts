/**
 * `files.upload` and `files.download`: direct transfers for small files and
 * staged transfers for large ones. Hand-written; `make generate` does not touch
 * `src/dots/sandbox/`.
 *
 * An upload of at most 50 MiB goes to `/files/write` with its SHA-256 in
 * `X-Content-Sha256`. A regular-file download tries `/files/read` first and
 * uses staged storage only when that request answers 413 before any payload
 * arrives. Archive downloads always use staged storage because their final
 * size is not known before streaming. Direct downloads hold back and verify
 * their checksum footer without buffering the whole file.
 *
 * Retries live in one place. The generated client's own retry handler would
 * repeat a `POST` answered 429, 503 or 504 on top of this module's retry and
 * could start a second transfer, so every generated route here turns it off
 * (`maxRetries: 0`) and {@link api} is the only retry.
 */

import { RetryHandlerOptions } from "@microsoft/kiota-http-fetchlibrary";
import { HttpMethod, openStream, prepareRequest } from "../streaming/harnessStream.js";
import type { Connection } from "./config.js";
import { call, SandboxError, TooLargeError } from "./errors.js";
import * as t from "./transfers.js";

/** Turns the generated client's retry off for one request. */
const NO_PIPELINE_RETRY = [new RetryHandlerOptions({ maxRetries: 0 })];
const POST = { options: NO_PIPELINE_RETRY };

/** Time one part may take to send, and the longest a download may go without a byte. */
const PART_TIMEOUT_MS = 600_000;
const IDLE_TIMEOUT_MS = 120_000;

/** Raw file routes are intentionally not part of the generated client. */
const WRITE_URI = "{+baseurl}/v2/sandboxes/{sandbox_id}/files/write{?path,is_archive}";
const READ_URI = "{+baseurl}/v2/sandboxes/{sandbox_id}/files/read{?path,as_archive}";
/** "DOWSSHA1", 64 lowercase hexadecimal SHA-256 characters, and a newline. */
const FOOTER_BYTES = 73;
const FOOTER = /^DOWSSHA1([0-9a-f]{64})\n$/;

/** Options of `files.upload`. */
export interface FileUploadOptions {
    /** `source` is a tar archive to extract at `path`. It is passed through, not built here. */
    isArchive?: boolean;
    /** How many staged parts are sent at once. Default 4. At the default part size each one holds up to 16 MiB in memory. */
    concurrency?: number;
    /** Called as `(sentBytes, totalBytes)` when the direct upload is accepted or a staged part is stored. */
    onProgress?: t.ProgressCallback;
    /** Aborts the transfer. A staged transfer is then canceled. */
    signal?: AbortSignal;
}

/** Options of `files.download`. */
export interface FileDownloadOptions {
    /** Download `path` as a tar archive through the staged Spaces workflow. Required for a directory. */
    asArchive?: boolean;
    /** Called as `(receivedBytes, totalBytes)` as the bytes arrive. */
    onProgress?: t.ProgressCallback;
    /** Aborts the transfer. A staged transfer is then canceled. */
    signal?: AbortSignal;
}

class Stopped extends Error {}
class Expired extends Error {}
class Retry extends Error {
    constructor(readonly error: SandboxError) {
        super(error.message);
    }
}

function networkMessage(err: unknown): string {
    const e = err as { message?: string; cause?: { message?: string } };
    return [e?.message, e?.cause?.message].filter(Boolean).join(": ").replace(/\s+/g, " ").slice(0, 200);
}

/** One route's operations, for `sandboxId`. */
function routes(conn: Connection, sandboxId: string) {
    const files = conn.client.v2.sandboxes.bySandbox_id(sandboxId).files;
    return {
        startUpload: (body: Parameters<typeof files.upload.post>[0]) => files.upload.post(body, POST),
        partUrls: (id: string, partNumbers: number[]) =>
            files.upload.byTransfer_id(id).partUploadUrls.post({ partNumbers }, POST),
        commit: (id: string, sha256: string) => files.upload.byTransfer_id(id).commit.post({ sha256 }, POST),
        uploadStatus: (id: string) => files.upload.byTransfer_id(id).get(),
        cancelUpload: (id: string) => files.upload.byTransfer_id(id).cancel.post({}, POST),
        startDownload: (body: Parameters<typeof files.download.post>[0]) => files.download.post(body, POST),
        downloadStatus: (id: string) => files.download.byTransfer_id(id).get(),
        cancelDownload: (id: string) => files.download.byTransfer_id(id).cancel.post({}, POST),
    };
}

/** Calls one route. A `429` or `503` is retried with backoff. */
async function api<T>(operation: () => Promise<T | undefined>, signal?: AbortSignal, retry = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
            return ((await call(operation)) ?? {}) as T;
        } catch (err) {
            const delay = retry && err instanceof SandboxError ? t.transferRetryDelayMs(attempt, err) : undefined;
            if (delay === undefined) throw err;
            await t.clock.sleep(delay, signal);
        }
    }
}

/** Sends one direct upload and verifies the server accepted it. */
async function directUpload(
    conn: Connection,
    sandboxId: string,
    path: string,
    src: t.Source,
    digest: string,
    opts: FileUploadOptions,
): Promise<t.FileTransferResult> {
    const body = await src.readAt(0, src.size);
    const response = await api(async () => {
        const transport = { ...conn.transport, signal: opts.signal };
        const request = await prepareRequest(
            HttpMethod.POST,
            WRITE_URI,
            { sandbox_id: sandboxId },
            { path, is_archive: opts.isArchive === true ? true : undefined },
            transport,
            {
                Accept: "application/json",
                "Content-Type": "application/octet-stream",
                "X-Content-Sha256": digest,
            },
        );
        return openStream(request, { method: "POST", body: body as unknown as RequestInit["body"] }, transport);
    }, opts.signal);
    await response.body?.cancel().catch(() => undefined);
    await t.report(opts.onProgress, src.size, src.size);
    opts.signal?.throwIfAborted();
    return { bytesWritten: src.size, sha256: digest };
}

/** Opens a direct download. `undefined` means only a pre-payload 413 asked for staging. */
async function openDirectDownload(
    conn: Connection,
    sandboxId: string,
    path: string,
    opts: FileDownloadOptions,
): Promise<Response | undefined> {
    try {
        return await api(async () => {
            const transport = { ...conn.transport, signal: opts.signal };
            const request = await prepareRequest(
                HttpMethod.GET,
                READ_URI,
                { sandbox_id: sandboxId },
                { path, as_archive: opts.asArchive === true ? true : undefined },
                transport,
                { Accept: "application/octet-stream, application/json" },
            );
            return openStream(request, { method: "GET" }, transport);
        }, opts.signal);
    } catch (err) {
        if (err instanceof TooLargeError) return undefined;
        throw err;
    }
}

/** Cancels a transfer once, best effort. Canceling a finished one is harmless. */
async function cancel(operation: () => Promise<unknown>): Promise<void> {
    try {
        await api(operation, undefined, false);
    } catch {
        // best effort
    }
}

/** Polls a transfer until it completes, and throws if it failed or was canceled. */
async function wait(operation: () => Promise<t.TransferDoc | undefined>, kind: "upload" | "download", signal?: AbortSignal): Promise<t.TransferDoc> {
    for (let attempt = 0; ; attempt++) {
        const doc = await api(operation, signal);
        if (t.isCompleted(doc, kind)) return doc;
        await t.clock.sleep(t.pollDelayMs(attempt), signal);
    }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Sends one part to its presigned URL. Returns `"stored"`, or `"expired"` when
 * Spaces refused the URL and a fresh one is needed. Retries what is worth
 * retrying. No `Authorization` header: the URL carries its own signature.
 */
async function putPart(url: string, src: t.Source, offset: number, length: number, stop: { stopped: boolean }, signal?: AbortSignal): Promise<"stored" | "expired"> {
    const data = await src.readAt(offset, length);
    for (let attempt = 0; ; attempt++) {
        if (stop.stopped) throw new Stopped();
        signal?.throwIfAborted();
        let failure: SandboxError;
        try {
            const response = await fetch(url, {
                method: "PUT",
                body: data as unknown as RequestInit["body"],
                signal: withTimeout(signal, PART_TIMEOUT_MS),
            });
            await response.body?.cancel().catch(() => undefined);
            const status = response.status;
            if (status >= 200 && status < 300) return "stored";
            if (status === 403) return "expired";
            failure = new SandboxError(`storage refused a part (HTTP ${status})`, status);
            if (!t.RETRYABLE_STORAGE_STATUSES.has(status)) throw failure;
        } catch (err) {
            if (signal?.aborted) throw signal.reason;
            if (err instanceof SandboxError) throw err;
            failure = new SandboxError(`could not send a part to storage: ${networkMessage(err)}`);
        }
        if (attempt >= t.PART_RETRIES) throw failure;
        await t.clock.sleep(t.partDelayMs(attempt), signal);
    }
}

/**
 * Sends every part, `workers` at a time, in windows of at most 1000 parts. Part
 * URLs come inline from the start call for up to 1000 parts and from
 * `part-upload-urls` after that. A part whose URL storage refuses (it expired)
 * goes back for a fresh one.
 */
async function sendParts(
    ops: ReturnType<typeof routes>,
    transferId: string,
    started: t.TransferDoc,
    src: t.Source,
    workers: number,
    onProgress: t.ProgressCallback | undefined,
    signal: AbortSignal | undefined,
): Promise<void> {
    const partSize = t.checkPartSize(started.partSize, src.size);
    const urls = new t.PartUrls();
    urls.add(started);
    let pending = Array.from({ length: t.partCount(src.size, partSize) }, (_, i) => i + 1);
    let sent = 0;
    let stalled = 0;
    const stop = { stopped: false };
    while (pending.length) {
        const window = pending.slice(0, t.tuning.partUrlBatch);
        const missing = urls.missing(window, t.clock.now());
        if (missing.length) urls.add(await api(() => ops.partUrls(transferId, missing), signal));
        const expired: number[] = [];
        let next = 0;
        let failure: unknown;
        let failed = false;
        const worker = async () => {
            while (next < window.length && !stop.stopped) {
                const number = window[next++];
                try {
                    const url = urls.get(number, t.clock.now());
                    if (url === undefined) throw new SandboxError(`the API did not return an upload URL for part ${number}`);
                    const [offset, length] = t.partRange(number, src.size, partSize);
                    const outcome = await putPart(url, src, offset, length, stop, signal);
                    if (outcome === "expired") {
                        urls.drop(number);
                        expired.push(number);
                        continue;
                    }
                    sent += length;
                    await t.report(onProgress, sent, src.size);
                } catch (err) {
                    if (!(err instanceof Stopped) && !failed) {
                        failed = true;
                        failure = err;
                    }
                    stop.stopped = true;
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(workers, window.length) }, worker));
        if (failed) throw failure;
        stalled = expired.length === window.length ? stalled + 1 : 0;
        if (stalled >= t.MAX_URL_REFRESHES) {
            throw new SandboxError("storage keeps refusing the upload URLs; try the upload again");
        }
        pending = [...expired.sort((a, b) => a - b), ...pending.slice(window.length)];
    }
}

/** Fetches the file once, hashing as it writes. Returns `{ sha256, received }`. */
async function getOnce(url: string, sink: t.Sink, total: number, onProgress: t.ProgressCallback | undefined, signal?: AbortSignal) {
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(new Error("timed out waiting for storage")), IDLE_TIMEOUT_MS);
    };
    const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    arm();
    try {
        let response: Response;
        try {
            // identity: the bytes are the file as stored, whatever transfer encoding Spaces applied.
            response = await fetch(url, { method: "GET", headers: { "accept-encoding": "identity" }, signal: combined });
        } catch (err) {
            if (signal?.aborted) throw signal.reason;
            throw new Retry(new SandboxError(`could not fetch the file from storage: ${networkMessage(err)}`));
        }
        const status = response.status;
        if (status === 403) {
            await response.body?.cancel().catch(() => undefined);
            throw new Expired();
        }
        if (status >= 400) {
            await response.body?.cancel().catch(() => undefined);
            const error = new SandboxError(`storage refused the download (HTTP ${status})`, status);
            if (t.RETRYABLE_STORAGE_STATUSES.has(status)) throw new Retry(error);
            throw error;
        }
        const digest = t.sha256Of();
        let received = 0;
        const reader = response.body?.getReader();
        try {
            while (reader) {
                let step: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
                try {
                    step = await reader.read();
                } catch (err) {
                    if (signal?.aborted) throw signal.reason;
                    throw new Retry(new SandboxError(`the download from storage broke off: ${networkMessage(err)}`));
                }
                if (step.done) break;
                arm();
                digest.update(step.value);
                await sink.write(step.value);
                received += step.value.byteLength;
                await t.report(onProgress, received, total);
            }
        } finally {
            await reader?.cancel().catch(() => undefined);
        }
        return { sha256: digest.digest("hex"), received };
    } finally {
        clearTimeout(timer);
    }
}

/** Streams a direct response into `sink`, leaving only the checksum footer out. */
async function receiveDirectDownload(
    response: Response,
    sink: t.Sink,
    onProgress: t.ProgressCallback | undefined,
    signal: AbortSignal | undefined,
): Promise<t.FileTransferResult> {
    const sizeHint = response.headers.get("X-Workspace-Size-Bytes");
    const parsedTotal = sizeHint !== null && /^\d+$/.test(sizeHint) ? Number(sizeHint) : 0;
    const total = Number.isFinite(parsedTotal) ? parsedTotal : 0;
    const reader = response.body!.getReader();
    const digest = t.sha256Of();
    let received = 0;
    let tail = new Uint8Array();
    try {
        for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            if (!value.byteLength) continue;
            const combined = new Uint8Array(tail.byteLength + value.byteLength);
            combined.set(tail);
            combined.set(value, tail.byteLength);
            const payloadEnd = Math.max(0, combined.byteLength - FOOTER_BYTES);
            const payload = combined.subarray(0, payloadEnd);
            tail = combined.subarray(payloadEnd);
            if (payload.byteLength) {
                digest.update(payload);
                await sink.write(payload);
                received += payload.byteLength;
                await t.report(onProgress, received, total);
            }
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
    const actual = digest.digest("hex");
    const match = tail.byteLength === FOOTER_BYTES ? FOOTER.exec(new TextDecoder().decode(tail)) : null;
    if (!match) throw new SandboxError("the download is truncated: its checksum footer is missing or malformed");
    if (match[1] !== actual) {
        throw new SandboxError(`the download failed its integrity check: SHA-256 ${actual}, expected ${match[1]}`);
    }
    return { bytesWritten: received, sha256: actual };
}

/**
 * Streams the download URL into `sink` and checks the result. A URL that
 * expired gets a fresh one from the status route. A broken connection starts
 * the fetch over.
 */
async function fetchFile(
    ops: ReturnType<typeof routes>,
    transferId: string,
    first: t.TransferDoc,
    sink: t.Sink,
    onProgress: t.ProgressCallback | undefined,
    signal: AbortSignal | undefined,
): Promise<t.FileTransferResult> {
    let doc = first;
    const total = t.downloadTotal(doc);
    let retries = 0;
    let refreshes = 0;
    for (;;) {
        const url = doc.downloadUrl;
        if (!url) throw new SandboxError("the API response did not include a download URL");
        try {
            const { sha256, received } = await getOnce(url, sink, total, onProgress, signal);
            return t.downloadResult(doc, transferId, received, sha256);
        } catch (err) {
            if (err instanceof Expired) {
                if (refreshes >= t.MAX_URL_REFRESHES) {
                    throw new SandboxError("storage keeps refusing the download URL; try the download again");
                }
                refreshes++;
                await sink.reset();
                doc = await wait(() => ops.downloadStatus(transferId), "download", signal);
            } else if (err instanceof Retry) {
                if (retries >= t.PART_RETRIES) throw err.error;
                await t.clock.sleep(t.partDelayMs(retries), signal);
                retries++;
                await sink.reset();
            } else {
                throw err;
            }
        }
    }
}

/**
 * Uploads a file of up to 50 GiB into a sandbox. A source of at most 50 MiB
 * goes directly to the API; a larger one is sent to Spaces in parts. If a
 * staged transfer fails after it starts, it is canceled so it holds no storage,
 * and the error carries its `transferId`.
 */
export async function uploadFile(
    conn: Connection,
    sandboxId: string,
    remotePath: string,
    source: t.FileSource,
    opts: FileUploadOptions = {},
): Promise<t.FileTransferResult> {
    const path = t.requireRemotePath(remotePath);
    const workers = t.requireConcurrency(opts.concurrency ?? t.DEFAULT_CONCURRENCY);
    const src = await t.openSource(source);
    try {
        const digest = await src.sha256();
        if (src.size <= t.tuning.directMaxBytes) {
            return await directUpload(conn, sandboxId, path, src, digest, opts);
        }
        const ops = routes(conn, sandboxId);
        const started = await api(() => ops.startUpload(t.uploadStartBody(path, src.size, digest, opts.isArchive === true)), opts.signal);
        const transferId = t.requireTransferId(started);
        try {
            await sendParts(ops, transferId, started, src, workers, opts.onProgress, opts.signal);
            await api(() => ops.commit(transferId, digest), opts.signal);
            const doc = await wait(() => ops.uploadStatus(transferId), "upload", opts.signal);
            return t.uploadResult(doc, transferId, src.size, digest);
        } catch (err) {
            await cancel(() => ops.cancelUpload(transferId));
            t.stamp(err, transferId);
            throw err;
        }
    } finally {
        await src.close();
    }
}

/**
 * Downloads a file of up to 50 GiB from a sandbox. A regular file tries the
 * direct route first. Only a 413 before its payload starts the staged fallback;
 * every other failure is final so a stream that cannot rewind is never
 * replayed. Archives always use Spaces because the final archive size is not
 * known before streaming. A failed download to a path leaves no partial file
 * behind.
 */
export async function downloadFile(
    conn: Connection,
    sandboxId: string,
    remotePath: string,
    dest: t.FileDestination,
    opts: FileDownloadOptions = {},
): Promise<t.FileTransferResult> {
    const path = t.requireRemotePath(remotePath);
    const ops = routes(conn, sandboxId);
    const sink = await t.openSink(dest);
    let transferId: string | undefined;
    try {
        if (opts.asArchive !== true) {
            const direct = await openDirectDownload(conn, sandboxId, path, opts);
            if (direct !== undefined) {
                const result = await call(() => receiveDirectDownload(direct, sink, opts.onProgress, opts.signal));
                opts.signal?.throwIfAborted();
                await sink.commit();
                return result;
            }
        }

        const started = await api(() => ops.startDownload(t.downloadStartBody(path, opts.asArchive === true)), opts.signal);
        transferId = t.requireTransferId(started);
        const id = transferId;
        const doc = await wait(() => ops.downloadStatus(id), "download", opts.signal);
        const result = await fetchFile(ops, id, doc, sink, opts.onProgress, opts.signal);
        opts.signal?.throwIfAborted();
        await sink.commit();
        return result;
    } catch (err) {
        await sink.discard();
        if (transferId !== undefined) {
            const id = transferId;
            await cancel(() => ops.cancelDownload(id));
            t.stamp(err, id);
        }
        throw err;
    }
}
