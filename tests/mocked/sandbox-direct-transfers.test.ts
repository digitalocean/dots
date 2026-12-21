/**
 * Direct sandbox file transfer tests. The real handwritten transport and
 * generated sandbox client run against the shared FakeTransfers fetch fake.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
    ConflictError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    Sandbox,
    SandboxError,
    ServiceError,
    TooLargeError,
} from "../../src/dots/sandbox/index.js";
import * as t from "../../src/dots/sandbox/transfers.js";
import { API, FakeTransfers, json, path, sha } from "./sandboxTransferFake.js";

const OPTS = { token: "test-token", apiUrl: API };
const DATA = new TextEncoder().encode("hello, direct transfer\n");
const PAYLOAD = new TextEncoder().encode("downloaded payload\n");
const DIRECT_MAX = t.DIRECT_MAX_BYTES;
const header = (req: { headers: Record<string, string> }, name: string) => req.headers[name.toLowerCase()];

let fake: FakeTransfers;
let sleeps: number[];
let tmp: string;
const realSleep = t.clock.sleep;

function make(init: Partial<FakeTransfers> = {}): FakeTransfers {
    fake = new FakeTransfers(init).install();
    return fake;
}

async function files() {
    return (await Sandbox.get("sb-1", OPTS)).files;
}

async function upload(source: t.FileSource = DATA, opts = {}, remote = "/workspace/a.bin") {
    return (await files()).upload(remote, source, opts);
}

async function download(dest: t.FileDestination, opts = {}, remote = "/workspace/a.bin") {
    return (await files()).download(remote, dest, opts);
}

function collector() {
    const chunks: Buffer[] = [];
    const stream = new Writable({
        write(chunk, _enc, done) {
            chunks.push(Buffer.from(chunk));
            done();
        },
    });
    return { stream, bytes: () => Buffer.concat(chunks) };
}

function directBody(payload: Uint8Array, digest = sha(payload)): Uint8Array {
    return Buffer.concat([payload, Buffer.from(`DOWSSHA1${digest}\n`)]);
}

beforeEach(async () => {
    delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
    delete process.env.DIGITALOCEAN_API_URL;
    sleeps = [];
    t.clock.sleep = async (ms: number, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        sleeps.push(ms);
    };
    tmp = await mkdtemp(join(tmpdir(), "dots-direct-transfers-"));
});

afterEach(async () => {
    fake?.uninstall();
    t.clock.sleep = realSleep;
    await rm(tmp, { recursive: true, force: true });
});

describe("direct upload", () => {
    const sources: Record<string, () => Promise<t.FileSource>> = {
        bytes: async () => DATA,
        arrayBuffer: async () => DATA.buffer.slice(DATA.byteOffset, DATA.byteOffset + DATA.byteLength) as ArrayBuffer,
        blob: async () => new Blob([DATA]),
        path: async () => {
            const file = join(tmp, "source.bin");
            await writeFile(file, DATA);
            return file;
        },
    };

    it.each(Object.keys(sources))("sends %s in one authenticated raw request", async (kind) => {
        make();
        const progress: Array<[number, number]> = [];
        const result = await upload(await sources[kind](), { onProgress: (done: number, total: number) => void progress.push([done, total]) });

        expect(result).toEqual({ bytesWritten: DATA.byteLength, sha256: sha(DATA) });
        expect(fake.directUploaded).toEqual(DATA);
        expect(fake.calls("POST", "/write")).toHaveLength(1);
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
        expect(fake.storageRequests()).toHaveLength(0);
        const req = fake.calls("POST", "/write")[0];
        expect(header(req, "Authorization")).toBe("Bearer test-token");
        expect(header(req, "Content-Type")).toBe("application/octet-stream");
        expect(header(req, "X-Content-Sha256")).toBe(sha(DATA));
        expect(req.body).toEqual(DATA);
        expect(new URL(req.url).searchParams.get("path")).toBe("/workspace/a.bin");
        expect(progress).toEqual([[DATA.byteLength, DATA.byteLength]]);
    });

    it("sends an empty file directly", async () => {
        make();
        const result = await upload(new Uint8Array());
        expect(result.bytesWritten).toBe(0);
        expect(fake.calls("POST", "/write")).toHaveLength(1);
        expect(fake.calls("POST", "/write")[0].body?.byteLength).toBe(0);
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
    });

    it("encodes the path and archive query independently", async () => {
        make();
        await upload(DATA, { isArchive: true }, "/workspace/a folder/a&b?.tar");
        const url = new URL(fake.calls("POST", "/write")[0].url);
        expect(path(fake.calls("POST", "/write")[0])).toBe("/v2/sandboxes/sb-1/files/write");
        expect(url.searchParams.get("path")).toBe("/workspace/a folder/a&b?.tar");
        expect(url.searchParams.get("is_archive")).toBe("true");
        expect([...url.searchParams.keys()]).toEqual(["path", "is_archive"]);
    });

    it("uses direct upload at exactly 50 MiB", async () => {
        make();
        const bytes = new Uint8Array(DIRECT_MAX);
        const result = await upload(bytes);
        expect(result.bytesWritten).toBe(DIRECT_MAX);
        expect(fake.calls("POST", "/write")).toHaveLength(1);
        expect(header(fake.calls("POST", "/write")[0], "X-Content-Sha256")).toBe(sha(bytes));
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
    });

    it("uses the adjacent staged path above 50 MiB", async () => {
        make({ partSize: DIRECT_MAX + 1 });
        const bytes = new Uint8Array(DIRECT_MAX + 1);
        const result = await upload(bytes);
        expect(result).toEqual({ transferId: "up-1", bytesWritten: DIRECT_MAX + 1, sha256: sha(bytes) });
        expect(fake.calls("POST", "/write")).toHaveLength(0);
        expect(fake.calls("POST", "/upload")).toHaveLength(1);
        expect(fake.storageRequests()).toHaveLength(1);
    });

    it("retries ordinary busy API responses without staging", async () => {
        make({ directWriteScript: [429, 503] });
        await upload();
        expect(fake.calls("POST", "/write")).toHaveLength(3);
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
        expect(sleeps).toEqual([500, 1000]);
    });

    it("does not turn a direct 413 into a staged upload", async () => {
        make({ directWriteScript: [413] });
        await expect(upload()).rejects.toBeInstanceOf(TooLargeError);
        expect(fake.calls("POST", "/write")).toHaveLength(1);
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
    });

    it("honors caller cancellation without starting a staged transfer", async () => {
        make();
        const controller = new AbortController();
        const reason = new Error("stop upload");
        await expect(upload(DATA, { signal: controller.signal, onProgress: () => controller.abort(reason) })).rejects.toBe(reason);
        expect(fake.calls("POST", "/write")).toHaveLength(1);
        expect(fake.calls("POST", "/upload")).toHaveLength(0);
    });
});

describe("direct download", () => {
    it("writes only the verified payload and uses the size header only as a progress hint", async () => {
        make({ payload: PAYLOAD, directSizeHint: PAYLOAD.byteLength + 100 });
        const dest = join(tmp, "out.bin");
        await writeFile(dest, "old");
        const progress: Array<[number, number]> = [];
        const result = await download(dest, { onProgress: (done: number, total: number) => void progress.push([done, total]) });

        expect(result).toEqual({ bytesWritten: PAYLOAD.byteLength, sha256: sha(PAYLOAD) });
        expect(await readFile(dest)).toEqual(Buffer.from(PAYLOAD));
        expect(await readdir(tmp)).toEqual(["out.bin"]);
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(fake.calls("GET", "/info")).toHaveLength(0);
        expect(fake.storageRequests()).toHaveLength(0);
        expect(header(fake.calls("GET", "/read")[0], "Authorization")).toBe("Bearer test-token");
        expect(progress).toEqual([[PAYLOAD.byteLength, PAYLOAD.byteLength + 100]]);
    });

    it("verifies an empty file rather than treating it as a missing footer", async () => {
        make({ payload: new Uint8Array() });
        const result = await download(join(tmp, "empty"));
        expect(result.bytesWritten).toBe(0);
        expect((await readFile(join(tmp, "empty"))).byteLength).toBe(0);
    });

    it("always stages archive downloads without trying the direct route", async () => {
        make({ payload: PAYLOAD });
        const path = "/workspace/a folder/a&b?";
        const dest = collector();
        const result = await download(dest.stream, { asArchive: true }, path);
        expect(result).toEqual({ transferId: "dl-1", bytesWritten: PAYLOAD.byteLength, sha256: sha(PAYLOAD) });
        expect(dest.bytes()).toEqual(Buffer.from(PAYLOAD));
        expect(dest.stream.writableEnded).toBe(false);
        expect(fake.calls("GET", "/read")).toHaveLength(0);
        expect(fake.calls("GET", "/info")).toHaveLength(0);
        expect(fake.calls("POST", "/download")).toHaveLength(1);
        expect(json(fake.calls("POST", "/download")[0])).toEqual({ path, as_archive: true });
        expect(fake.storageRequests()).toHaveLength(1);
    });

    it("writes into a Node Writable without closing it or returning the footer", async () => {
        make({ payload: PAYLOAD });
        const sink = collector();
        await download(sink.stream);
        expect(sink.bytes()).toEqual(Buffer.from(PAYLOAD));
        expect(sink.stream.writableEnded).toBe(false);
    });

    it("writes into a web WritableStream without closing it or returning the footer", async () => {
        make({ payload: PAYLOAD });
        const chunks: Uint8Array[] = [];
        const stream = new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(chunk) });
        await download(stream);
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(PAYLOAD));
        expect(stream.locked).toBe(false);
    });

    it("falls back to staging only for a clean 413 before the payload", async () => {
        make({ payload: PAYLOAD, directReadScript: [413] });
        const dest = join(tmp, "out.bin");
        const result = await download(dest);
        expect(result).toEqual({ transferId: "dl-1", bytesWritten: PAYLOAD.byteLength, sha256: sha(PAYLOAD) });
        expect(await readFile(dest)).toEqual(Buffer.from(PAYLOAD));
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("GET", "/info")).toHaveLength(0);
        expect(fake.calls("POST", "/download")).toHaveLength(1);
        expect(fake.storageRequests()).toHaveLength(1);
    });

    it.each([
        [403, PermissionDeniedError],
        [404, NotFoundError],
        [409, ConflictError],
        [429, RateLimitError],
        [500, ServiceError],
    ] as const)("does not fall back after HTTP %i", async (status, kind) => {
        make({ payload: PAYLOAD, directReadScript: [status, status, status, status] });
        const err = await download(join(tmp, "out.bin")).catch((e) => e);
        expect(err).toBeInstanceOf(kind);
        expect(err.status).toBe(status);
        expect(fake.calls("GET", "/read")).toHaveLength(status === 429 ? 4 : 1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(fake.storageRequests()).toHaveLength(0);
        expect(await readdir(tmp)).toEqual([]);
    });

    it("retries ordinary busy API responses before a direct payload", async () => {
        make({ payload: PAYLOAD, directReadScript: [429, 503] });
        await download(join(tmp, "out.bin"));
        expect(fake.calls("GET", "/read")).toHaveLength(3);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(sleeps).toEqual([500, 1000]);
    });

    it.each([
        ["missing", PAYLOAD],
        ["truncated", directBody(PAYLOAD).slice(0, -1)],
        ["malformed", directBody(PAYLOAD, sha(PAYLOAD).toUpperCase())],
    ])("a %s footer is final and preserves an existing destination", async (_name, response) => {
        make({ payload: PAYLOAD, directResponse: response });
        const dest = join(tmp, "out.bin");
        await writeFile(dest, "old");
        const err = await download(dest).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toMatch(/checksum footer/);
        expect(await readFile(dest, "utf8")).toBe("old");
        expect(await readdir(tmp)).toEqual(["out.bin"]);
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
    });

    it("a checksum mismatch is final and preserves an existing destination", async () => {
        make({ payload: PAYLOAD, directResponse: directBody(PAYLOAD, "0".repeat(64)) });
        const dest = join(tmp, "out.bin");
        await writeFile(dest, "old");
        await expect(download(dest)).rejects.toThrow(/integrity check/);
        expect(await readFile(dest, "utf8")).toBe("old");
        expect(await readdir(tmp)).toEqual(["out.bin"]);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
    });

    it("verifies a footer split into one-byte chunks", async () => {
        make({ payload: PAYLOAD, directChunkSize: 1 });
        const dest = collector();
        const result = await download(dest.stream);
        expect(result).toEqual({ bytesWritten: PAYLOAD.byteLength, sha256: sha(PAYLOAD) });
        expect(dest.bytes()).toEqual(Buffer.from(PAYLOAD));
    });

    it("never replays a broken response body or starts staging", async () => {
        make({ payload: PAYLOAD, directBreakAfter: 3 });
        await expect(download(collector().stream)).rejects.toThrow();
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(fake.storageRequests()).toHaveLength(0);
    });

    it("never replays or falls back after payload bytes reached a caller-owned stream", async () => {
        const payload = new Uint8Array(160).fill(0x61);
        make({ payload, directBreakAfter: 120 });
        const dest = collector();
        await expect(download(dest.stream)).rejects.toThrow();
        expect(dest.bytes()).toEqual(Buffer.alloc(120 - 73, 0x61));
        expect(dest.stream.writableEnded).toBe(false);
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(fake.storageRequests()).toHaveLength(0);
    });

    it("honors caller cancellation and leaves no partial local file", async () => {
        make({ payload: PAYLOAD });
        const controller = new AbortController();
        const reason = new Error("stop download");
        await expect(
            download(join(tmp, "out.bin"), { signal: controller.signal, onProgress: () => controller.abort(reason) }),
        ).rejects.toBe(reason);
        expect(fake.calls("GET", "/read")).toHaveLength(1);
        expect(fake.calls("POST", "/download")).toHaveLength(0);
        expect(fake.calls("POST", "/cancel")).toHaveLength(0);
        expect(await readdir(tmp)).toEqual([]);
    });
});
