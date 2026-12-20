/**
 * Mocked tests for `sandbox.files.upload` and `sandbox.files.download`.
 *
 * The staged file transfer: eight routes on the sandbox API, with the bytes
 * going to Spaces through presigned URLs. Everything runs through the real SDK
 * (generated client, guard, retry handler) against `FakeTransfers`.
 *
 * The cases mirror the pydo suite, so the two SDKs are held to one behavior.
 */

import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
    ConflictError,
    InvalidRequestError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    Sandbox,
    SandboxError,
    ServiceError,
    TooLargeError,
} from "../../src/dots/sandbox/index.js";
import * as t from "../../src/dots/sandbox/transfers.js";
import { API, FakeTransfers, LONG_AGO, connectionReset, json, path, sha, version, type Step } from "./sandboxTransferFake.js";

const OPTS = { token: "test-token", apiUrl: API };
const DATA = new TextEncoder().encode("0123456789");
const DIGEST = sha(DATA);
const PAYLOAD = new TextEncoder().encode("hello, sandbox\n");
const bodies = (reqs: Parameters<typeof json>[0][]) => reqs.map(json);
const header = (req: { headers: Record<string, string> }, name: string) => req.headers[name.toLowerCase()];

let fake: FakeTransfers;
let sleeps: number[];
let tmp: string;
const realSleep = t.clock.sleep;
const batch = t.tuning.partUrlBatch;
const directMaxBytes = t.tuning.directMaxBytes;

function make(init: Partial<FakeTransfers> = {}): FakeTransfers {
    fake = new FakeTransfers({ directReadScript: [413], ...init }).install();
    return fake;
}

async function files() {
    return (await Sandbox.get("sb-1", OPTS)).files;
}

beforeEach(async () => {
    delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
    delete process.env.DIGITALOCEAN_API_URL;
    sleeps = [];
    t.clock.sleep = async (ms: number, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        sleeps.push(ms);
    };
    t.tuning.directMaxBytes = -1; // keep this suite focused on staging; direct behavior has its own suite
    tmp = await mkdtemp(join(tmpdir(), "dots-transfers-"));
});

afterEach(async () => {
    fake?.uninstall();
    t.clock.sleep = realSleep;
    t.tuning.partUrlBatch = batch;
    t.tuning.directMaxBytes = directMaxBytes;
    await rm(tmp, { recursive: true, force: true });
});

const upload = async (source: t.FileSource = DATA, opts = {}, remote = "/workspace/a.bin") => (await files()).upload(remote, source, opts);
const download = async (dest: t.FileDestination, opts = {}, remote = "/workspace/a.bin") => (await files()).download(remote, dest, opts);

/** A Node Writable that keeps what it was given. */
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

// -- upload ------------------------------------------------------------------

describe("upload", () => {
    const sources: Record<string, () => Promise<t.FileSource>> = {
        bytes: async () => DATA,
        arrayBuffer: async () => DATA.buffer.slice(DATA.byteOffset, DATA.byteOffset + DATA.byteLength) as ArrayBuffer,
        blob: async () => new Blob([DATA]),
        path: async () => {
            const file = join(tmp, "src.bin");
            await writeFile(file, DATA);
            return file;
        },
    };

    it.each(Object.keys(sources))("sends every part and commits (%s)", async (kind) => {
        make();
        const progress: Array<[number, number]> = [];
        const result = await upload(await sources[kind](), { onProgress: (s: number, total: number) => void progress.push([s, total]) });

        expect(result).toEqual({ transferId: "up-1", bytesWritten: 10, sha256: DIGEST });
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
        expect([...fake.parts.keys()].sort().map((n) => fake.parts.get(n)!.byteLength)).toEqual([4, 4, 2]);
        expect(json(fake.calls("POST", "/upload")[0])).toEqual({ path: "/workspace/a.bin", sha256: DIGEST, size_bytes: 10 });
        expect(bodies(fake.calls("POST", "/commit"))).toEqual([{ sha256: DIGEST }]);
        expect(progress.at(-1)).toEqual([10, 10]);
        expect(progress.map(([s]) => s)).toEqual([...progress.map(([s]) => s)].sort((a, b) => a - b));
        expect(progress).toHaveLength(3);
        expect(fake.calls("POST", "/cancel")).toHaveLength(0);
    });

    it("never sends the token to storage", async () => {
        make();
        await upload();
        expect(fake.storageRequests()).toHaveLength(3);
        for (const req of fake.storageRequests()) expect(header(req, "Authorization")).toBeUndefined();
        for (const req of fake.apiRequests()) expect(header(req, "Authorization")).toBe("Bearer test-token");
    });

    it("an empty file is one empty part", async () => {
        make();
        const result = await upload(new Uint8Array());
        expect([...fake.parts.entries()].map(([n, b]) => [n, b.byteLength])).toEqual([[1, 0]]);
        expect(result.bytesWritten).toBe(0);
        expect(json(fake.calls("POST", "/upload")[0])).not.toHaveProperty("size_bytes");
    });

    it("passes the archive flag through", async () => {
        make();
        await upload(DATA, { isArchive: true });
        expect(json(fake.calls("POST", "/upload")[0]).is_archive).toBe(true);
    });

    it.each([1, 2, 8])("works at concurrency %i", async (workers) => {
        make({ partSize: 1 });
        await upload(DATA, { concurrency: workers });
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
    });

    it("polls with backoff", async () => {
        make({ uploadPollsBeforeFinal: 3 });
        await upload();
        expect(sleeps).toEqual([1000, 1500, 2250]);
    });

    it("asks for part URLs in batches for a large file", async () => {
        t.tuning.partUrlBatch = 3;
        make({ partSize: 1, inlineLimit: 3 });
        await upload();
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
        expect(bodies(fake.calls("POST", "/part-upload-urls")).map((b) => b.part_numbers)).toEqual([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10]]);
    });

    it("replaces URLs close to expiry before use", async () => {
        make({ expiresAt: LONG_AGO });
        await upload();
        expect(bodies(fake.calls("POST", "/part-upload-urls")).map((b) => b.part_numbers)).toEqual([[1, 2, 3]]);
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
    });

    it("replaces a refused URL for that part only", async () => {
        make({ putScript: { 2: [403] } });
        await upload();
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
        expect(bodies(fake.calls("POST", "/part-upload-urls")).map((b) => b.part_numbers)).toEqual([[2]]);
        const puts = fake.storageRequests().filter((r) => path(r) === "/up/2");
        expect(puts).toHaveLength(2);
        expect(version(puts[0])).not.toBe(version(puts[1]));
    });

    it("retries a part that fails once", async () => {
        make({ putScript: { 2: [500] } });
        await upload();
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
        expect(sleeps).toEqual([500]);
        expect(fake.storageRequests().filter((r) => path(r) === "/up/2")).toHaveLength(2);
    });

    it("retries a dropped connection", async () => {
        make({ putScript: { 1: [connectionReset()] } });
        await upload();
        expect(fake.uploaded()).toEqual(Buffer.from(DATA));
        expect(sleeps).toEqual([500]);
    });

    it("cancels the upload when a part keeps failing", async () => {
        make({ putScript: { 1: [503, 503, 503, 503] } });
        const err = await upload().catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toMatch(/storage refused a part/);
        expect(err.transferId).toBe("up-1");
        expect(sleeps).toEqual([500, 1000, 2000]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
        expect(fake.calls("POST", "/commit")).toHaveLength(0);
    });

    it("does not retry a part storage rejects outright", async () => {
        make({ putScript: { 1: [400] } });
        await expect(upload()).rejects.toThrow(/HTTP 400/);
        expect(sleeps).toEqual([]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("gives up on URLs that are always refused", async () => {
        make({ partSize: 10, putScript: { 1: Array(10).fill(403) } });
        await expect(upload()).rejects.toThrow(/keeps refusing/);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("fails on a hash mismatch from the sandbox", async () => {
        make({ finalUpload: { sha256: "0".repeat(64) } });
        const err = await upload().catch((e) => e);
        expect(err.message).toMatch(/integrity check/);
        expect(err.transferId).toBe("up-1");
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it.each([
        ["error_message", { status: "failed", error_message: "no space left on device" }, "no space left on device"],
        ["no_message", { status: "failed" }, "the upload failed"],
        ["aborted", { status: "aborted" }, "the upload was canceled"],
    ])("reports a failed import (%s)", async (_name, final, message) => {
        make({ finalUpload: final });
        const err = await upload().catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toBe(message);
        expect(err.transferId).toBe("up-1");
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("cancels the upload when the caller's callback throws", async () => {
        make();
        const abort = new Error("stop");
        await expect(upload(DATA, { onProgress: () => { throw abort; } })).rejects.toBe(abort);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
        expect(fake.calls("POST", "/commit")).toHaveLength(0);
    });

    it("cancels the upload when the caller's signal aborts", async () => {
        make();
        const controller = new AbortController();
        const reason = new Error("user abort");
        await expect(
            upload(DATA, { signal: controller.signal, onProgress: () => controller.abort(reason) }),
        ).rejects.toBe(reason);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
        expect(fake.calls("POST", "/commit")).toHaveLength(0);
    });

    it.each([
        [400, InvalidRequestError],
        [403, PermissionDeniedError],
        [404, NotFoundError],
        [409, ConflictError],
        [413, TooLargeError],
        [500, ServiceError],
    ] as const)("types a start error %i and does not retry it", async (status, kind) => {
        make({ startScript: [[status, "refused"]] });
        const err = await upload().catch((e) => e);
        expect(err).toBeInstanceOf(kind);
        expect(err.status).toBe(status);
        expect(err.requestId).toBe("req-1");
        expect(sleeps).toEqual([]);
        expect(fake.calls("POST", "/upload")).toHaveLength(1);
        expect(fake.calls("POST", "/cancel")).toHaveLength(0); // nothing was created to cancel
    });

    it("retries a busy sandbox with backoff", async () => {
        make({ startScript: [429, 503] });
        expect((await upload()).transferId).toBe("up-1");
        expect(sleeps).toEqual([500, 1000]);
        expect(fake.calls("POST", "/upload")).toHaveLength(3);
    });

    it("gives up on a sandbox that stays busy, and the pipeline does not retry on top", async () => {
        make({ startScript: [429, 429, 429, 429] });
        await expect(upload()).rejects.toBeInstanceOf(RateLimitError);
        expect(sleeps).toEqual([500, 1000, 2000]);
        // Exactly 4 starts: the generated client's own retry is off, so this is the only retry layer.
        expect(fake.calls("POST", "/upload")).toHaveLength(4);
    });

    it("a start answered 503 is not retried by the pipeline either", async () => {
        make({ startScript: [503, 503, 503, 503] });
        await expect(upload()).rejects.toBeInstanceOf(ServiceError);
        expect(fake.calls("POST", "/upload")).toHaveLength(4);
    });

    it("commits again after a 503 on commit", async () => {
        make({ commitScript: [503] });
        await upload();
        expect(fake.calls("POST", "/commit")).toHaveLength(2);
        expect(sleeps).toEqual([500]);
    });

    it.each([
        ["empty path", ["", DATA], {}, /`path`/],
        ["bad source", ["/w/a", 123], {}, /`source` must be/],
        ["zero concurrency", ["/w/a", DATA], { concurrency: 0 }, /concurrency/],
        ["fractional concurrency", ["/w/a", DATA], { concurrency: 1.5 }, /concurrency/],
        ["string concurrency", ["/w/a", DATA], { concurrency: "4" }, /concurrency/],
    ] as const)("fails before any request: %s", async (_name, args, opts, message) => {
        make();
        const f = await files();
        fake.requests.length = 0;
        await expect(f.upload(args[0] as string, args[1] as never, opts as never)).rejects.toThrow(message);
        expect(fake.requests).toHaveLength(0);
    });

    it("a string source is a path, not the content", async () => {
        make();
        const f = await files();
        fake.requests.length = 0;
        await expect(f.upload("/workspace/a.txt", "Hello")).rejects.toMatchObject({ code: "ENOENT" });
        expect(fake.requests).toHaveLength(0);
    });

    it("a missing local file fails before any request", async () => {
        make();
        const f = await files();
        fake.requests.length = 0;
        await expect(f.upload("/workspace/a", join(tmp, "nope.bin"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(fake.requests).toHaveLength(0);
    });

    it("fails when the file shrinks mid-upload", async () => {
        make();
        const file = join(tmp, "src.bin");
        await writeFile(file, DATA);
        const f = await files();
        let shrunk = false;
        await expect(
            f.upload("/workspace/a", file, {
                concurrency: 1,
                onProgress: async () => {
                    if (!shrunk) {
                        shrunk = true;
                        await truncate(file, 3);
                    }
                },
            }),
        ).rejects.toThrow(/file changed/);
        expect(fake.calls("POST", "/commit")).toHaveLength(0);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });
});

// -- download ----------------------------------------------------------------

describe("download", () => {
    it("writes the file and verifies it", async () => {
        make({ payload: PAYLOAD, downloadPollsBeforeFinal: 1 });
        const dest = join(tmp, "out.bin");
        const progress: Array<[number, number]> = [];
        const result = await download(dest, { onProgress: (r: number, total: number) => void progress.push([r, total]) });

        expect(result).toEqual({ transferId: "dl-1", bytesWritten: PAYLOAD.byteLength, sha256: sha(PAYLOAD) });
        expect(await readFile(dest)).toEqual(Buffer.from(PAYLOAD));
        expect(await readdir(tmp)).toEqual(["out.bin"]); // the .part file is gone
        expect(bodies(fake.calls("POST", "/download"))).toEqual([{ path: "/workspace/a.bin" }]);
        expect(progress.at(-1)).toEqual([PAYLOAD.byteLength, PAYLOAD.byteLength]);
        expect(sleeps).toEqual([1000]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(0);
    });

    it("never sends the token to storage", async () => {
        make({ payload: PAYLOAD });
        await download(join(tmp, "out.bin"));
        expect(fake.storageRequests()).toHaveLength(1);
        expect(header(fake.storageRequests()[0], "Authorization")).toBeUndefined();
        for (const req of fake.apiRequests()) expect(header(req, "Authorization")).toBe("Bearer test-token");
    });

    it("writes into a Node Writable and leaves it open", async () => {
        make({ payload: PAYLOAD });
        const sink = collector();
        await download(sink.stream);
        expect(sink.bytes()).toEqual(Buffer.from(PAYLOAD));
        expect(sink.stream.writableEnded).toBe(false);
    });

    it("writes into a WritableStream and leaves it open", async () => {
        make({ payload: PAYLOAD });
        const chunks: Uint8Array[] = [];
        const stream = new WritableStream<Uint8Array>({ write: (c) => void chunks.push(c) });
        await download(stream);
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(PAYLOAD));
        expect(stream.locked).toBe(false);
    });

    it("downloads an empty file", async () => {
        make({ payload: new Uint8Array() });
        const result = await download(join(tmp, "empty"));
        expect((await readFile(join(tmp, "empty"))).byteLength).toBe(0);
        expect(result.bytesWritten).toBe(0);
    });

    it("passes the archive flag", async () => {
        make({ payload: new TextEncoder().encode("tar") });
        await download(collector().stream, { asArchive: true }, "/workspace/dir");
        expect(bodies(fake.calls("POST", "/download"))).toEqual([{ path: "/workspace/dir", as_archive: true }]);
    });

    it.each([
        ["hash", { sha256: "0".repeat(64) }, /integrity check/],
        ["size", { bytes_written: "99" }, /incomplete/],
    ])("a bad download (%s) leaves nothing and keeps the old file", async (_name, final, message) => {
        make({ payload: PAYLOAD, finalDownload: final });
        const dest = join(tmp, "out.bin");
        await writeFile(dest, "old");
        const err = await download(dest).catch((e) => e);
        expect(err.message).toMatch(message);
        expect(err.transferId).toBe("dl-1");
        expect(await readFile(dest, "utf8")).toBe("old");
        expect(await readdir(tmp)).toEqual(["out.bin"]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("a missing remote file is NotFoundError", async () => {
        make({ finalDownload: { status: "failed", error_message: "file not found" } });
        const err = await download(join(tmp, "out.bin")).catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.message).toMatch(/file not found/);
        expect(err.status).toBe(404);
        expect(await readdir(tmp)).toEqual([]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("reports a failed download's error message", async () => {
        make({ finalDownload: { status: "failed", error_message: "export timed out" } });
        const err = await download(join(tmp, "out.bin")).catch((e) => e);
        expect(err.message).toBe("export timed out");
        expect(err.constructor).toBe(SandboxError);
    });

    it("replaces an expired download URL", async () => {
        make({ payload: PAYLOAD, getScript: [403] });
        await download(join(tmp, "out.bin"));
        expect(await readFile(join(tmp, "out.bin"))).toEqual(Buffer.from(PAYLOAD));
        const gets = fake.storageRequests();
        expect(gets).toHaveLength(2);
        expect(version(gets[0])).not.toBe(version(gets[1]));
    });

    it.each([
        ["500", [500] as Step[]],
        ["connection", [connectionReset()] as Step[]],
        ["429_then_503", [429, 503] as Step[]],
    ])("starts over after a flaky fetch (%s)", async (_name, script) => {
        make({ payload: PAYLOAD, getScript: [...script] });
        await download(join(tmp, "out.bin"));
        expect(await readFile(join(tmp, "out.bin"))).toEqual(Buffer.from(PAYLOAD));
        expect(sleeps).toEqual([500, 1000].slice(0, script.length));
    });

    it("gives up on a fetch that keeps failing", async () => {
        make({ payload: PAYLOAD, getScript: [500, 500, 500, 500] });
        await expect(download(join(tmp, "out.bin"))).rejects.toThrow(/HTTP 500/);
        expect(sleeps).toEqual([500, 1000, 2000]);
        expect(await readdir(tmp)).toEqual([]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("does not retry storage rejecting the fetch", async () => {
        make({ payload: PAYLOAD, getScript: [404] });
        await expect(download(join(tmp, "out.bin"))).rejects.toThrow(/HTTP 404/);
        expect(sleeps).toEqual([]);
    });

    it("a restart into a stream that cannot rewind is an error", async () => {
        make({ payload: PAYLOAD, breakGetAfter: 3 });
        await expect(download(collector().stream)).rejects.toThrow(/cannot be rewound/);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });

    it("a body that breaks off mid-download starts over into a file", async () => {
        make({ payload: PAYLOAD, breakGetAfter: 3 });
        const dest = join(tmp, "out.bin");
        await download(dest);
        expect(await readFile(dest)).toEqual(Buffer.from(PAYLOAD));
        expect(sleeps).toEqual([500]);
        expect(await readdir(tmp)).toEqual(["out.bin"]);
    });

    it.each([
        [404, NotFoundError],
        [413, TooLargeError],
        [409, ConflictError],
    ] as const)("types a download start error %i", async (status, kind) => {
        make({ downloadStartScript: [[status, "refused"]] });
        await expect(download(join(tmp, "out.bin"))).rejects.toBeInstanceOf(kind);
        expect(await readdir(tmp)).toEqual([]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(0);
    });

    it("retries a busy sandbox on the download start", async () => {
        make({ payload: PAYLOAD, downloadStartScript: [429] });
        await download(join(tmp, "out.bin"));
        expect(sleeps).toEqual([500]);
    });

    it("a bad destination fails before any request", async () => {
        make({ payload: PAYLOAD });
        const f = await files();
        fake.requests.length = 0;
        await expect(f.download("/workspace/a", join(tmp, "missing-dir", "out.bin"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(f.download("/workspace/a", 123 as never)).rejects.toThrow(/`dest` must be/);
        await expect(f.download("", collector().stream)).rejects.toThrow(/`path`/);
        expect(fake.requests).toHaveLength(0);
    });

    it("leaves no .part file when the caller aborts", async () => {
        make({ payload: PAYLOAD });
        const controller = new AbortController();
        const reason = new Error("user abort");
        await expect(
            download(join(tmp, "out.bin"), { signal: controller.signal, onProgress: () => controller.abort(reason) }),
        ).rejects.toBe(reason);
        expect(await readdir(tmp)).toEqual([]);
        expect(fake.calls("POST", "/cancel")).toHaveLength(1);
    });
});

// -- the pure pieces -----------------------------------------------------------

describe("transfer helpers", () => {
    it.each([
        [0, 16, 1],
        [1, 16, 1],
        [16, 16, 1],
        [17, 16, 2],
        [50 * 1024 ** 3, 16 * 1024 ** 2, 3200],
    ])("partCount(%i, %i) = %i", (size, partSize, count) => {
        expect(t.partCount(size, partSize)).toBe(count);
    });

    it.each([
        [1, [0, 4]],
        [2, [4, 4]],
        [3, [8, 2]],
    ])("partRange(%i)", (number, expected) => {
        expect(t.partRange(number, 10, 4)).toEqual(expected);
    });

    it.each([
        ["4", 10, true],
        [4, 10, true],
        ["0", 10, false],
        [null, 10, false],
        [1, 10001, false],
    ])("checkPartSize(%p, %i) ok=%p", (raw, size, ok) => {
        if (ok) expect(t.checkPartSize(raw, size)).toBe(Number(raw));
        else expect(() => t.checkPartSize(raw, size)).toThrow(SandboxError);
    });

    it.each([
        [429, undefined, 0, 500],
        [503, undefined, 2, 2000],
        [503, 7, 0, 7000],
        [503, undefined, 3, undefined],
        [500, undefined, 0, undefined],
        [404, undefined, 0, undefined],
    ])("transferRetryDelayMs(status %i, retryAfter %p, attempt %i) = %p", (status, retryAfter, attempt, expected) => {
        expect(t.transferRetryDelayMs(attempt, new SandboxError("x", status, undefined, undefined, retryAfter))).toBe(expected);
    });

    it.each([
        [0, 1000],
        [1, 1500],
        [2, 2250],
        [6, 5000],
        [50, 5000],
    ])("pollDelayMs(%i) backs off to a ceiling", (attempt, expected) => {
        expect(t.pollDelayMs(attempt)).toBeCloseTo(expected);
    });
});
