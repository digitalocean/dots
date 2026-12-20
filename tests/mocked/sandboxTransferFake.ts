/**
 * A fake of the sandbox staged file transfer routes and the Spaces URLs.
 *
 * `FakeTransfers.install()` replaces `globalThis.fetch`, so the real SDK runs
 * through its real pipeline (the generated client, the guard, the retry
 * handler) against this class. Tests set the `*Script` knobs to make a call fail
 * a given number of times, then read `requests` to see what was sent.
 */

import { createHash } from "node:crypto";

export const API = "https://sandbox.test";
export const SPACES = "https://spaces.test";
export const FAR_FUTURE = "2099-01-01T00:00:00Z";
export const LONG_AGO = "2001-01-01T00:00:00Z";

export interface Req {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Uint8Array;
}

export const path = (r: Req) => new URL(r.url).pathname;
export const host = (r: Req) => new URL(r.url).origin;
export const version = (r: Req) => new URL(r.url).searchParams.get("v");
export const json = (r: Req) => JSON.parse(Buffer.from(r.body ?? []).toString("utf8"));

/** A scripted step: a status, a `[status, message]` pair, or an error to throw from `fetch`. */
export type Step = number | [number, string] | Error;

const REASONS: Record<number, string> = {
    400: "invalid_argument",
    404: "not_found",
    413: "too_large",
    429: "rate_limited",
    503: "service_unavailable",
};

function reply(status: number, doc: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(doc), { status, headers: { "content-type": "application/json", ...headers } });
}

export function apiError(status: number, message: string): Response {
    return reply(status, { id: REASONS[status] ?? "internal", message, request_id: "req-1" }, { "x-request-id": "req-1" });
}

export const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

export class FakeTransfers {
    sandboxId = "sb-1";
    uploadId = "up-1";
    downloadId = "dl-1";
    /** Bytes per part the start response asks for. */
    partSize = 4;
    /** Start returns part URLs inline only for files of at most this many parts. */
    inlineLimit = 1000;
    expiresAt = FAR_FUTURE;
    /** What a download serves. */
    payload: Uint8Array = new Uint8Array();

    startScript: Step[] = [];
    commitScript: Step[] = [];
    putScript: Record<number, Step[]> = {};
    downloadStartScript: Step[] = [];
    getScript: Step[] = [];
    /** The next staged fetch sends this many bytes of the payload, then the connection breaks. Used once. */
    breakGetAfter?: number;

    /** Bytes accepted by the raw write route. */
    directUploaded = new Uint8Array();
    directWriteScript: Step[] = [];
    directReadScript: Step[] = [];
    /** Full raw read body, including its footer. Defaults to `payload` plus a valid footer. */
    directResponse?: Uint8Array;
    /** Split a raw response into chunks of this size, including its footer. */
    directChunkSize?: number;
    directSizeHint?: string | number;
    /** The next raw read sends this many bytes, then the connection breaks. Used once. */
    directBreakAfter?: number;

    /** Polls answered `in_progress` before the final answer. */
    uploadPollsBeforeFinal = 0;
    downloadPollsBeforeFinal = 0;
    /** Merged over the final poll answer, e.g. a `failed` status. */
    finalUpload: Record<string, unknown> = {};
    finalDownload: Record<string, unknown> = {};

    requests: Req[] = [];
    parts = new Map<number, Uint8Array>();
    urlVersion = 0;
    private uploadPolls = 0;
    private downloadPolls = 0;
    private original?: typeof fetch;

    constructor(init: Partial<FakeTransfers> = {}) {
        Object.assign(this, init);
    }

    // -- what a test reads -----------------------------------------------------

    apiRequests = () => this.requests.filter((r) => host(r) === API);
    storageRequests = () => this.requests.filter((r) => host(r) === SPACES);
    calls = (method: string, suffix: string) =>
        this.apiRequests().filter((r) => r.method === method && path(r).endsWith(suffix));
    uploaded(): Buffer {
        return Buffer.concat([...this.parts.keys()].sort((a, b) => a - b).map((n) => this.parts.get(n)!));
    }

    // -- wiring ----------------------------------------------------------------

    install(): this {
        this.original = globalThis.fetch;
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
            const headers: Record<string, string> = {};
            new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
            const raw = init?.body as unknown;
            let body: Uint8Array | undefined;
            if (typeof raw === "string") body = new TextEncoder().encode(raw);
            else if (raw instanceof ArrayBuffer) body = new Uint8Array(raw);
            else if (raw instanceof Uint8Array) body = raw;
            const req: Req = { method: (init?.method ?? "GET").toUpperCase(), url, headers, body };
            this.requests.push(req);
            return host(req) === SPACES ? this.storage(req) : this.api(req);
        }) as typeof fetch;
        return this;
    }

    uninstall(): void {
        if (this.original) globalThis.fetch = this.original;
    }

    // -- the fake itself ---------------------------------------------------------

    private scripted(script: Step[]): Response | undefined {
        const step = script.shift();
        if (step === undefined || step === 200) return undefined;
        if (step instanceof Error) throw step;
        if (Array.isArray(step)) return apiError(step[0], step[1]);
        return apiError(step, "scripted failure");
    }

    private urls(numbers: number[]) {
        this.urlVersion++;
        return numbers.map((n) => ({ part_number: n, upload_url: `${SPACES}/up/${n}?v=${this.urlVersion}` }));
    }

    private api(req: Req): Response {
        const prefix = `/v2/sandboxes/${this.sandboxId}`;
        if (path(req) === prefix && req.method === "GET") {
            return reply(200, {
                sandbox: { sandbox_id: this.sandboxId, template: "coding-base", state: "SANDBOX_STATE_RUNNING", created_at: "2026-11-20T12:00:00Z" },
            });
        }
        if (!path(req).startsWith(`${prefix}/files/`)) return apiError(404, "sandbox not found");
        const route = path(req).slice(`${prefix}/files/`.length);
        if (route === "write" && req.method === "POST") {
            const failed = this.scripted(this.directWriteScript);
            if (failed) return failed;
            this.directUploaded = Buffer.from(req.body ?? new Uint8Array());
            return reply(200, { path: new URL(req.url).searchParams.get("path"), bytes_written: String(this.directUploaded.byteLength) });
        }
        if (route === "read" && req.method === "GET") {
            const failed = this.scripted(this.directReadScript);
            if (failed) return failed;
            const footer = new TextEncoder().encode(`DOWSSHA1${sha(this.payload)}\n`);
            const body = this.directResponse ?? Buffer.concat([this.payload, footer]);
            const headers: Record<string, string> = { "content-type": "application/octet-stream" };
            if (this.directSizeHint !== undefined) headers["x-workspace-size-bytes"] = String(this.directSizeHint);
            if (this.directBreakAfter !== undefined) {
                const head = body.slice(0, this.directBreakAfter);
                this.directBreakAfter = undefined;
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(head);
                    },
                    pull(controller) {
                        controller.error(new TypeError("terminated", { cause: new Error("other side closed") }));
                    },
                });
                return new Response(stream, { status: 200, headers });
            }
            if (this.directChunkSize !== undefined) {
                const size = this.directChunkSize;
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        for (let offset = 0; offset < body.byteLength; offset += size) {
                            controller.enqueue(body.slice(offset, offset + size));
                        }
                        controller.close();
                    },
                });
                return new Response(stream, { status: 200, headers });
            }
            return new Response(body as unknown as BodyInit, { status: 200, headers });
        }
        const doc = req.body?.byteLength ? json(req) : {};

        if (route === "upload" && req.method === "POST") {
            const failed = this.scripted(this.startScript);
            if (failed) return failed;
            const size = Number(doc.size_bytes ?? 0);
            const count = Math.max(1, Math.ceil(size / this.partSize));
            const out: Record<string, unknown> = {
                transfer_id: this.uploadId,
                status: "pending",
                part_size: String(this.partSize),
                expires_at: this.expiresAt,
            };
            if (count <= this.inlineLimit) out.part_urls = this.urls(Array.from({ length: count }, (_, i) => i + 1));
            return reply(201, out);
        }
        const up = `upload/${this.uploadId}`;
        if (route === `${up}/part-upload-urls` && req.method === "POST") {
            return reply(200, { transfer_id: this.uploadId, part_urls: this.urls(doc.part_numbers), expires_at: FAR_FUTURE });
        }
        if (route === `${up}/commit` && req.method === "POST") {
            const failed = this.scripted(this.commitScript);
            if (failed) return failed;
            return reply(202, { transfer_id: this.uploadId, status: "in_progress" });
        }
        if (route === up && req.method === "GET") {
            if (++this.uploadPolls <= this.uploadPollsBeforeFinal) return reply(200, { transfer_id: this.uploadId, status: "in_progress" });
            const data = this.uploaded();
            return reply(200, {
                transfer_id: this.uploadId,
                status: "completed",
                bytes_written: String(data.byteLength),
                sha256: sha(data),
                ...this.finalUpload,
            });
        }
        if (route === `${up}/cancel` && req.method === "POST") {
            return reply(200, { transfer_id: this.uploadId, aborted: true, status: "aborted" });
        }

        if (route === "download" && req.method === "POST") {
            const failed = this.scripted(this.downloadStartScript);
            if (failed) return failed;
            return reply(202, { transfer_id: this.downloadId, status: "pending" });
        }
        const down = `download/${this.downloadId}`;
        if (route === down && req.method === "GET") {
            if (++this.downloadPolls <= this.downloadPollsBeforeFinal) return reply(200, { transfer_id: this.downloadId, status: "in_progress" });
            this.urlVersion++;
            return reply(200, {
                transfer_id: this.downloadId,
                status: "completed",
                bytes_written: String(this.payload.byteLength),
                sha256: sha(this.payload),
                download_url: `${SPACES}/dl/file?v=${this.urlVersion}`,
                expires_at: this.expiresAt,
                ...this.finalDownload,
            });
        }
        if (route === `${down}/cancel` && req.method === "POST") {
            return reply(200, { transfer_id: this.downloadId, aborted: true, status: "aborted" });
        }
        return apiError(404, `no such route: ${req.method} ${route}`);
    }

    private storage(req: Req): Response {
        if (req.method === "PUT") {
            const number = Number(/^\/up\/(\d+)$/.exec(path(req))![1]);
            const step = (this.putScript[number] ??= []).shift() ?? 200;
            if (step instanceof Error) throw step;
            if (typeof step === "number" && step !== 200) return new Response("<Error>refused</Error>", { status: step });
            this.parts.set(number, Buffer.from(req.body ?? new Uint8Array()));
            return new Response("", { status: 200, headers: { etag: '"etag"' } });
        }
        if (req.method === "GET") {
            const step = this.getScript.shift() ?? 200;
            if (step instanceof Error) throw step;
            if (typeof step === "number" && step !== 200) return new Response("<Error>refused</Error>", { status: step });
            if (this.breakGetAfter !== undefined) {
                const head = this.payload.slice(0, this.breakGetAfter);
                this.breakGetAfter = undefined;
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(head);
                    },
                    pull(controller) {
                        controller.error(new TypeError("terminated", { cause: new Error("other side closed") }));
                    },
                });
                return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
            }
            return new Response(this.payload as unknown as BodyInit, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        return new Response("", { status: 405 });
    }
}

/** What `fetch` throws when the connection drops. */
export const connectionReset = () => new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
