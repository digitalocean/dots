/**
 * Preview URLs: `GET /v2/sandboxes/{sandbox_id}/ingress`.
 *
 * A sandbox publishes up to 5 guest ports. Choose them with `ingressPorts` on `Sandbox.create`, or take the
 * defaults (8642, 8080, 9090, 8000, 9000). `sandbox.expose(port)` returns the HTTPS URL of one of them.
 *
 * ```ts
 * const sandbox = await Sandbox.create({ ingressPorts: [3000] });
 * await sandbox.commands.start("python3", { args: ["-m", "http.server", "3000"] });
 * const site = await sandbox.expose(3000);
 * console.log(site.url); // send a DigitalOcean token as a Bearer header with each request
 * ```
 */

import type { Ingress_url_state2, Sandbox_ingress_url } from "../models/index.js";
import type { DigitalOceanClient } from "../digitalOceanClient.js";
import { call, required, SandboxError, SandboxTimeoutError } from "./errors.js";

/** The publish state of a preview URL. */
export type PreviewUrlState = Ingress_url_state2;

/** The ports a sandbox publishes when `ingressPorts` is left out. */
export const DEFAULT_PREVIEW_PORTS: readonly number[] = [8642, 8080, 9090, 8000, 9000];

const MAX_INGRESS_PORTS = 5;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
// Ports the platform uses inside the sandbox. The API refuses them, so refuse them before the request.
const PLATFORM_PORTS = new Set([4317, 4318, 8443, 9100, 9101, 9119, 18000, 49983, 50051]);

/** A preview URL record as the API last returned it. */
export interface PreviewUrlInfo {
    ingressUrlId: string;
    sandboxId: string;
    /** The guest port the URL routes to. */
    port: number;
    /** The HTTPS URL. */
    url: string;
    state: PreviewUrlState;
    createdAt?: Date;
}

export interface PreviewUrlWaitOptions {
    /** Defaults to 2 minutes. */
    timeoutMs?: number;
    /** Defaults to 1 s. */
    pollIntervalMs?: number;
}

export interface ExposeOptions extends PreviewUrlWaitOptions {
    /**
     * Wait until the URL serves requests. Defaults to `true`. With `false` the URL can still be
     * `INGRESS_URL_STATE_PENDING`: call {@link PreviewUrl.waitUntilReady} before you rely on it.
     */
    wait?: boolean;
}

/** Checks one preview port. `where` names it in the error. */
export function checkIngressPort(port: number, where: string): void {
    if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
        throw new SandboxError(`${where}: the port must be a whole number from ${MIN_PORT} to ${MAX_PORT}, got ${port}`);
    }
    if (PLATFORM_PORTS.has(port)) throw new SandboxError(`${where}: port ${port} is used by the platform inside the sandbox`);
}

/** Checks the `ingressPorts` of `Sandbox.create`. */
export function checkIngressPorts(ports: readonly number[]): void {
    if (ports.length > MAX_INGRESS_PORTS) throw new SandboxError(`Sandbox.create: at most ${MAX_INGRESS_PORTS} \`ingressPorts\``);
    const seen = new Set<number>();
    ports.forEach((p, i) => {
        checkIngressPort(p, `Sandbox.create: ingressPorts[${i}]`);
        if (seen.has(p)) throw new SandboxError(`Sandbox.create: ingressPorts[${i}]: port ${p} is given twice`);
        seen.add(p);
    });
}

export function toPreviewUrlInfo(m: Sandbox_ingress_url | null | undefined): PreviewUrlInfo {
    if (!m?.url) throw new SandboxError("the API response did not include the preview URL");
    return {
        ingressUrlId: m.ingressUrlId ?? "",
        sandboxId: m.sandboxId ?? "",
        port: m.port ?? 0,
        url: m.url,
        state: m.state ?? "INGRESS_URL_STATE_UNSPECIFIED",
        createdAt: m.createdAt ?? undefined,
    };
}

export class PreviewUrl {
    /** The record as last returned by the API. Call {@link refresh} to update it. */
    info: PreviewUrlInfo;

    constructor(
        private readonly client: DigitalOceanClient,
        info: PreviewUrlInfo,
    ) {
        this.info = info;
    }

    get url(): string {
        return this.info.url;
    }
    get port(): number {
        return this.info.port;
    }
    get sandboxId(): string {
        return this.info.sandboxId;
    }
    get state(): PreviewUrlState {
        return this.info.state;
    }
    /** Whether the URL served requests when it was last read. */
    get ready(): boolean {
        return this.info.state === "INGRESS_URL_STATE_READY";
    }

    /** Reads the URL again. */
    async refresh(): Promise<this> {
        this.info = await fetchPreviewUrl(this.client, this.info.sandboxId, this.info.port);
        return this;
    }

    /** Polls until the URL serves requests. Raises {@link SandboxTimeoutError} when the wait runs out. */
    async waitUntilReady(opts: PreviewUrlWaitOptions = {}): Promise<this> {
        const deadline = Date.now() + (opts.timeoutMs ?? 2 * 60_000);
        while (!this.ready) {
            if (Date.now() >= deadline) {
                throw new SandboxTimeoutError(`the preview URL for port ${this.port} was not ready in time (last state ${this.state})`);
            }
            await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 1_000));
            await this.refresh();
        }
        return this;
    }
}

export async function fetchPreviewUrl(client: DigitalOceanClient, sandboxId: string, port: number): Promise<PreviewUrlInfo> {
    checkIngressPort(port, "expose");
    const res = await call(() => client.v2.sandboxes.bySandbox_id(sandboxId).ingress.get({ queryParameters: { port } }));
    return toPreviewUrlInfo(required(res, "the preview URL").ingressUrl);
}

/** Publishes `port` (on the first call) and returns its preview URL. */
export async function expose(client: DigitalOceanClient, sandboxId: string, port: number, opts: ExposeOptions = {}): Promise<PreviewUrl> {
    const url = new PreviewUrl(client, await fetchPreviewUrl(client, sandboxId, port));
    return opts.wait === false ? url : url.waitUntilReady(opts);
}
