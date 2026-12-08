/**
 * Sandbox preview URLs (`GET /v2/sandboxes/{id}/ingress?port=N`).
 *
 * Hand-written; preserved across `make generate`. The Kiota client on
 * `feat/sandbox-sdk` does not expose this route yet, so the request uses the
 * same auth and `guardedFetch` as the rest of the sandbox SDK.
 */

import { HttpMethod } from "@microsoft/kiota-abstractions";
import { prepareRequest } from "../streaming/harnessStream.js";
import { guardedFetch, type Connection } from "./config.js";
import { errorForStatus, SandboxError, SandboxTimeoutError } from "./errors.js";

/** Publish state while the platform is still wiring the hostname. */
export const PREVIEW_URL_PENDING = "INGRESS_URL_STATE_PENDING";

/** Publish state when the URL serves requests. */
export const PREVIEW_URL_READY = "INGRESS_URL_STATE_READY";

/** Default guest ports when `ingressPorts` is omitted on create. */
export const DEFAULT_PREVIEW_PORTS = [8642, 8080, 9090, 8000, 9000] as const;

const PLATFORM_PORTS = new Set([4317, 4318, 8443, 9100, 9101, 9119, 18000, 49983, 50051]);
const MAX_INGRESS_PORTS = 5;
const MIN_INGRESS_PORT = 1024;
const MAX_INGRESS_PORT = 65535;

/** An HTTPS preview URL for one port of a sandbox. */
export interface PreviewURL {
    ingressUrlId: string;
    sandboxId: string;
    port: number;
    url: string;
    state: string;
    createdAt?: Date;
    /** True when the URL serves requests. */
    readonly ready: boolean;
}

export interface GetPreviewUrlOptions {
    /** When true (default), poll until the URL is ready. */
    wait?: boolean;
    /** Defaults to 60 seconds when waiting. */
    timeoutMs?: number;
    /** Defaults to 1 second when waiting. */
    pollIntervalMs?: number;
}

/** Validates a single preview port. */
export function requirePort(port: number, where = "getPreviewUrl"): number {
    if (!Number.isInteger(port) || port < MIN_INGRESS_PORT || port > MAX_INGRESS_PORT) {
        throw new SandboxError(`Sandbox.${where}: \`port\` must be between ${MIN_INGRESS_PORT} and ${MAX_INGRESS_PORT}`);
    }
    if (PLATFORM_PORTS.has(port)) {
        throw new SandboxError(`Sandbox.${where}: port ${port} is reserved by the platform`);
    }
    return port;
}

/** Validates create-time `ingressPorts`. */
export function checkIngressPorts(ports: number[]): number[] {
    if (ports.length > MAX_INGRESS_PORTS) {
        throw new SandboxError(`Sandbox.create: at most ${MAX_INGRESS_PORTS} \`ingressPorts\``);
    }
    const seen = new Set<number>();
    return ports.map((port, i) => {
        const value = requirePort(port, `create: ingressPorts[${i}]`);
        if (seen.has(value)) {
            throw new SandboxError(`Sandbox.create: ingressPorts[${i}]: duplicate port ${value}`);
        }
        seen.add(value);
        return value;
    });
}

/** Calls `GET …/ingress?port=N` once and returns the preview URL. */
export async function getPreviewUrlOnce(conn: Connection, sandboxId: string, port: number): Promise<PreviewURL> {
    const prepared = await prepareRequest(
        HttpMethod.GET,
        "{+baseurl}/v2/sandboxes/{sandbox_id}/ingress?port={port}",
        { sandbox_id: sandboxId },
        { port },
        conn.transport,
        { Accept: "application/json" },
    );
    const response = await guardedFetch(prepared.url, { method: "GET", headers: prepared.headers });
    let body: unknown;
    try {
        body = response.status === 204 ? undefined : await response.json();
    } catch {
        body = undefined;
    }
    if (!response.ok) {
        const err = body as { message?: string; id?: string; request_id?: string } | undefined;
        throw errorForStatus(
            response.status,
            err?.message || `HTTP ${response.status}`,
            err?.id,
            err?.request_id ?? response.headers.get("x-request-id") ?? undefined,
        );
    }
    return toPreviewURL(body);
}

/** Polls until the preview URL is ready, or the wait runs out. */
export async function waitUntilPreviewReady(
    conn: Connection,
    sandboxId: string,
    port: number,
    opts: Pick<GetPreviewUrlOptions, "timeoutMs" | "pollIntervalMs"> = {},
): Promise<PreviewURL> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;
    let preview = await getPreviewUrlOnce(conn, sandboxId, port);
    while (!preview.ready) {
        if (Date.now() >= deadline) {
            throw new SandboxTimeoutError(
                `preview URL for port ${port} was not ready in time (last state ${preview.state})`,
            );
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        preview = await getPreviewUrlOnce(conn, sandboxId, port);
    }
    return preview;
}

function toPreviewURL(body: unknown): PreviewURL {
    const root = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
    const raw =
        root && "ingress_url" in root && root.ingress_url && typeof root.ingress_url === "object"
            ? (root.ingress_url as Record<string, unknown>)
            : root;
    if (!raw || typeof raw.url !== "string" || !raw.url) {
        throw new SandboxError("the API response did not include the preview URL");
    }
    const state = typeof raw.state === "string" ? raw.state : "INGRESS_URL_STATE_UNSPECIFIED";
    const created = typeof raw.created_at === "string" ? new Date(raw.created_at) : undefined;
    return {
        ingressUrlId: String(raw.ingress_url_id ?? ""),
        sandboxId: String(raw.sandbox_id ?? ""),
        port: Number(raw.port ?? 0),
        url: raw.url,
        state,
        createdAt: created && !Number.isNaN(created.getTime()) ? created : undefined,
        get ready() {
            return this.state === PREVIEW_URL_READY;
        },
    };
}
