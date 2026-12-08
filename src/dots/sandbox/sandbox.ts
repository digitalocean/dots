/**
 * DigitalOcean Sandbox SDK over `/v2/sandboxes`.
 *
 * Hand-written: `make generate` does not touch `src/dots/sandbox/`. Every call goes
 * through the generated Kiota client, so auth, retries and User-Agent match
 * the rest of the SDK.
 *
 * ```ts
 * import { Sandbox } from "@digitalocean/dots/sandbox";
 * const sandbox = await Sandbox.create({ template: "coding-base" });
 * await sandbox.pause();
 * await sandbox.resume();
 * await sandbox.kill();
 * ```
 */

import type { DigitalOceanClient } from "../digitalOceanClient.js";
import { Commands } from "./commands.js";
import { createExec, type ExecCallable } from "./exec.js";
import { Files } from "./files.js";
import { connect, rejectUnknownOptions, type ClientOptions, type Connection } from "./config.js";
import { call, NotFoundError, required, SandboxError, SandboxTimeoutError } from "./errors.js";
import { getMetrics, type GetMetricsOptions, type Metric } from "./metrics.js";
import { attachShell, type ShellOptions } from "./shell.js";
import {
    checkIngressPorts,
    getPreviewUrlOnce,
    requirePort,
    waitUntilPreviewReady,
    type GetPreviewUrlOptions,
    type PreviewURL,
} from "./ingress.js";
import { createSnapshot, type Snapshot, type SnapshotCreateOptions } from "./snapshots.js";
import { toInfo, type SandboxInfo, type SandboxState } from "./types.js";

export type { GetPreviewUrlOptions, PreviewURL };

/** The private `Sandbox` constructor, for the paginator in this module. */
type SandboxConstructor = new (conn: Connection, info: SandboxInfo) => Sandbox;

export type { GetMetricsOptions, Metric };

/** Template used when `template` is omitted. */
export const DEFAULT_TEMPLATE = "coding-base";

/** `size_slug` used when `size` is omitted. The API requires one and it must be an enabled size. */
export const DEFAULT_SIZE = "mars-2vcpu-4gb";

export interface SandboxCreateOptions extends ClientOptions {
    /** Template to create the sandbox from. Defaults to {@link DEFAULT_TEMPLATE}. */
    template?: string;
    /** Size slug. Defaults to {@link DEFAULT_SIZE}. */
    size?: string;
    /** `false` limits egress to the platform file-transfer host. Defaults to unrestricted. */
    allowInternetAccess?: boolean;
    /** Environment variables for the sandbox. The values are secrets. */
    envVars?: Record<string, string>;
    /**
     * Start from a `COMPLETE` snapshot of your team. `size` must match the snapshot's source sandbox (pass it if
     * the source did not use the default) and `envVars` must be empty: the snapshot keeps its environment.
     */
    restoreFromSnapshotId?: string;
    /** Egress allow lists and an optional customer VPC. Set at create time only and never returned. */
    network?: SandboxNetwork;
    /**
     * Spaces or S3 buckets mounted with FUSE before `create` returns. At most 8, and not with
     * `restoreFromSnapshotId`. The keys are used for the mount only and are never returned.
     */
    mounts?: SandboxMount[];
    /**
     * Attach a persistent workspace (see `Workspace`) at `/workspace`. Its data outlives the sandbox. The
     * workspace must be `AVAILABLE`. Not with `restoreFromSnapshotId` or `mounts`.
     */
    workspaceId?: string;
    /**
     * Guest ports the sandbox may publish as preview URLs (see {@link Sandbox.getPreviewUrl}). Empty or
     * omitted takes the defaults (8642, 8080, 9090, 8000, 9000); a non-empty list replaces them. At most 5,
     * each 1024–65535, no duplicates. Platform ports are refused. Fixed for the life of the sandbox.
     */
    ingressPorts?: number[];
}

/** One Spaces or S3 FUSE mount. */
export interface SandboxMount {
    /** Where the bucket appears: a plain absolute path below `/workspace`, such as `/workspace/data`. */
    path: string;
    /** The bucket name only, not a path or prefix. */
    bucket: string;
    /** An `https://` storage endpoint, such as `https://nyc3.digitaloceanspaces.com`. */
    endpoint: string;
    accessKey: string;
    secretKey: string;
    /** A folder inside the bucket, such as `data/2026`. */
    prefix?: string;
    readOnly?: boolean;
}

/** The outcome of one fork: the new sandbox, or why it did not start. */
export interface ForkResult {
    sandbox?: Sandbox;
    error?: { id: string; message: string };
    /**
     * The snapshot the fork started from. You own it and it counts against your snapshot quota:
     * delete it when you no longer need it.
     */
    snapshotId?: string;
}

/** Create-time egress for a sandbox. At least one of `allowHosts`, `allowIps` or `vpcUuid` is required. */
export interface SandboxNetwork {
    /** Domains allowed through the proxy, such as `api.github.com` or `*.example.com`. No IPs, URLs or ports. */
    allowHosts?: string[];
    /** Exact IPv4 or IPv6 addresses. No CIDRs or hostnames. */
    allowIps?: string[];
    /** A customer VPC in the sandbox's region to route egress through. */
    vpcUuid?: string;
    /** A subnet of `vpcUuid`. The VPC's default subnet is used when omitted. */
    subnetUuid?: string;
}

export interface SandboxListOptions extends ClientOptions {
    /** Return only sandboxes in this state. */
    state?: SandboxState;
    /** Page size. */
    limit?: number;
    /** Resume after the `nextToken` of an earlier page. */
    nextToken?: string;
}

export interface WaitOptions {
    /** Defaults to 2 minutes. */
    timeoutMs?: number;
    /** Defaults to 1 s. */
    pollIntervalMs?: number;
}

const CREATE_KEYS = ["template", "size", "allowInternetAccess", "envVars", "restoreFromSnapshotId", "network", "mounts", "workspaceId", "ingressPorts"];
const LIST_KEYS = ["state", "limit", "nextToken"];
const GET_METRICS_KEYS = ["start", "end", "step"];
const GET_PREVIEW_URL_KEYS = ["wait", "timeoutMs", "pollIntervalMs"];

export class Sandbox {
    /** The record as last returned by the API. Call {@link getInfo} to refresh it. */
    info: SandboxInfo;

    /** Start, list and stream the commands running in this sandbox. */
    readonly commands: Commands;

    /** Read, write, list and manage the files in this sandbox. */
    readonly files: Files;

    /** Run processes with their output streamed on the same request, optionally with stdin or a PTY. */
    readonly exec: ExecCallable;

    private readonly client: DigitalOceanClient;
    private readonly conn: Connection;

    private constructor(conn: Connection, info: SandboxInfo) {
        this.conn = conn;
        this.client = conn.client;
        this.info = info;
        this.commands = new Commands(conn, info.sandboxId);
        this.files = new Files(conn, info.sandboxId);
        this.exec = createExec(conn, info.sandboxId);
    }

    get sandboxId(): string {
        return this.info.sandboxId;
    }
    get state(): SandboxState {
        return this.info.state;
    }
    get template(): string {
        return this.info.template;
    }

    /** Creates a sandbox. Resolves once it is running. */
    static async create(opts: SandboxCreateOptions = {}): Promise<Sandbox> {
        rejectUnknownOptions(opts, CREATE_KEYS, "Sandbox.create");
        const restore = opts.restoreFromSnapshotId;
        if (restore !== undefined && !restore.trim()) {
            throw new SandboxError("Sandbox.create: `restoreFromSnapshotId` must not be empty");
        }
        if (restore !== undefined && opts.envVars && Object.keys(opts.envVars).length) {
            throw new SandboxError("Sandbox.create: `envVars` must be empty when restoring: the snapshot keeps its environment");
        }
        // The API still wants a template when restoring, and the size must match the snapshot's source sandbox.
        const template = opts.template ?? DEFAULT_TEMPLATE;
        if (!template.trim()) {
            throw new SandboxError("Sandbox.create: `template` must not be empty");
        }
        const net = opts.network;
        if (net && !net.allowHosts?.length && !net.allowIps?.length && !net.vpcUuid) {
            throw new SandboxError("Sandbox.create: `network` needs at least one of allowHosts, allowIps or vpcUuid");
        }
        if (net && opts.allowInternetAccess === false) {
            throw new SandboxError("Sandbox.create: `allowInternetAccess: false` cannot be combined with `network`");
        }
        const mounts = opts.mounts;
        if (mounts?.length) {
            if (restore !== undefined) throw new SandboxError("Sandbox.create: `mounts` cannot be combined with `restoreFromSnapshotId`");
            checkMounts(mounts);
        }
        const workspaceId = opts.workspaceId;
        if (workspaceId !== undefined) {
            if (!workspaceId.trim()) throw new SandboxError("Sandbox.create: `workspaceId` must not be empty");
            if (restore !== undefined) throw new SandboxError("Sandbox.create: `workspaceId` cannot be combined with `restoreFromSnapshotId`");
            if (mounts?.length) throw new SandboxError("Sandbox.create: `workspaceId` cannot be combined with `mounts`");
        }
        const ingressPorts = opts.ingressPorts !== undefined ? checkIngressPorts(opts.ingressPorts) : undefined;
        const conn = connect(opts);
        const res = await call(() =>
            conn.client.v2.sandboxes.post({
                template,
                sizeSlug: opts.size ?? DEFAULT_SIZE,
                allowInternetAccess: opts.allowInternetAccess,
                envVars: opts.envVars ? { additionalData: { ...opts.envVars } } : undefined,
                restoreFromSnapshotId: restore,
                mounts: mounts?.length ? mounts.map((m) => ({ ...m })) : undefined,
                network: net ? { ...net } : undefined,
                workspaceId,
                ingressPorts,
            }),
        );
        return new Sandbox(conn, toInfo(res?.sandbox));
    }

    /** Fetches a sandbox by id. */
    static async get(sandboxId: string, opts: ClientOptions = {}): Promise<Sandbox> {
        const conn = connect(opts);
        return new Sandbox(conn, await fetchInfo(conn.client, sandboxId));
    }

    /** Fetches a sandbox by id and resumes it if it is paused. */
    static async connect(sandboxId: string, opts: ClientOptions = {}): Promise<Sandbox> {
        const sandbox = await Sandbox.get(sandboxId, opts);
        if (sandbox.state === "SANDBOX_STATE_PAUSED") await sandbox.resume();
        return sandbox;
    }

    /**
     * Lists the team's sandboxes. Iterate it to walk every page, or call
     * `nextItems()` for one page at a time.
     */
    static list(opts: SandboxListOptions = {}): SandboxPaginator {
        rejectUnknownOptions(opts, LIST_KEYS, "Sandbox.list");
        return new SandboxPaginator(connect(opts), opts);
    }

    /** Deletes a sandbox by id. Resolves `false` when it does not exist. */
    static async kill(sandboxId: string, opts: ClientOptions = {}): Promise<boolean> {
        return deleteSandbox(connect(opts).client, sandboxId);
    }

    /** Pauses a sandbox by id. */
    static async pause(sandboxId: string, opts: ClientOptions = {}): Promise<SandboxInfo> {
        return pauseSandbox(connect(opts).client, sandboxId);
    }

    /**
     * Returns E2B-shaped host metrics for a sandbox id from Insights PromQL
     * without fetching the sandbox first (same dual shape as {@link Sandbox.kill}
     * / {@link Sandbox.pause}). The token needs `insights:read` or `monitoring:read`.
     */
    static async getMetrics(
        sandboxId: string,
        opts: GetMetricsOptions & ClientOptions,
    ): Promise<Metric[]> {
        rejectUnknownOptions(opts, GET_METRICS_KEYS, "Sandbox.getMetrics");
        const conn = connect(opts);
        return getMetrics(conn.client, requireId(sandboxId), opts);
    }

    /** Reads the sandbox again. */
    async getInfo(): Promise<SandboxInfo> {
        this.info = await fetchInfo(this.client, this.sandboxId);
        return this.info;
    }

    /**
     * Returns E2B-shaped host metrics from Insights PromQL.
     * The token needs `insights:read` or `monitoring:read`.
     */
    async getMetrics(opts: GetMetricsOptions): Promise<Metric[]> {
        return getMetrics(this.client, this.sandboxId, opts);
    }

    /**
     * Publishes (on the first call) and returns the HTTPS preview URL for `port`.
     * The port must be one of the sandbox's `ingressPorts` (or the defaults when create named none).
     * By default waits until the URL is ready. Also available as {@link Sandbox.getPreviewUrl} by id.
     */
    async getPreviewUrl(port: number, opts: GetPreviewUrlOptions = {}): Promise<PreviewURL> {
        rejectUnknownOptions(opts, GET_PREVIEW_URL_KEYS, "Sandbox.getPreviewUrl");
        const p = requirePort(port);
        if (opts.wait === false) return getPreviewUrlOnce(this.conn, this.sandboxId, p);
        return waitUntilPreviewReady(this.conn, this.sandboxId, p, opts);
    }

    /**
     * Publishes (on the first call) and returns the HTTPS preview URL for `port` of a sandbox id,
     * without fetching the sandbox first.
     */
    static async getPreviewUrl(
        sandboxId: string,
        port: number,
        opts: GetPreviewUrlOptions & ClientOptions = {},
    ): Promise<PreviewURL> {
        rejectUnknownOptions(opts, GET_PREVIEW_URL_KEYS, "Sandbox.getPreviewUrl");
        const conn = connect(opts);
        const p = requirePort(port);
        if (opts.wait === false) return getPreviewUrlOnce(conn, requireId(sandboxId), p);
        return waitUntilPreviewReady(conn, requireId(sandboxId), p, opts);
    }

    /** True when the sandbox is running right now. Reads the API. */
    async isRunning(): Promise<boolean> {
        return (await this.getInfo()).state === "SANDBOX_STATE_RUNNING";
    }

    /** Pauses the sandbox. Resume it to use it again. */
    async pause(): Promise<SandboxInfo> {
        this.info = await pauseSandbox(this.client, this.sandboxId);
        return this.info;
    }

    /**
     * Restores this sandbox to one of its own `COMPLETE` snapshots. It keeps its id and is running when this
     * resolves. Running commands end and in-flight file transfers are cancelled. A sandbox with a workspace
     * cannot be rolled back.
     */
    async rollback(snapshotId: string): Promise<SandboxInfo> {
        if (!snapshotId?.trim()) throw new SandboxError("Sandbox.rollback: `snapshotId` is required");
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).rollback.post({ snapshotId }));
        this.info = toInfo(res?.sandbox);
        return this.info;
    }

    /**
     * Starts `count` (1 to 4, default 1) new sandboxes from the current state of this one, which must be running or
     * paused. The results come back in order: check each `error`, because one fork can fail while the others
     * start. Every fork starts from one snapshot that you own: delete it when you no longer need it.
     * A retry creates new forks.
     */
    async fork(count = 1): Promise<ForkResult[]> {
        if (!Number.isInteger(count) || count < 1 || count > 4) {
            throw new SandboxError("Sandbox.fork: `count` must be a whole number from 1 to 4");
        }
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).fork.post({ count }));
        return (res?.forks ?? []).map((f): ForkResult => {
            const s = f.sandbox;
            if (s?.sandboxId) {
                const info: SandboxInfo = {
                    sandboxId: s.sandboxId,
                    template: this.info.template,
                    state: (s.state as SandboxState) ?? "SANDBOX_STATE_UNSPECIFIED",
                    sizeSlug: s.sizeSlug ?? undefined,
                    createdAt: s.createdAt ?? undefined,
                    restoredFromSnapshotId: s.snapshotId ?? undefined,
                };
                return { sandbox: new Sandbox(this.conn, info), snapshotId: s.snapshotId ?? undefined };
            }
            return { error: { id: f.errorEscaped?.id ?? "unknown", message: f.errorEscaped?.message ?? "the fork did not start" } };
        });
    }

    /** Resumes a paused sandbox. */
    async resume(): Promise<SandboxInfo> {
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).resume.post());
        this.info = toInfo(res?.sandbox);
        return this.info;
    }

    /**
     * Starts a snapshot of this sandbox, which must be running or paused.
     * Resolves in the `CREATING` state: call `snapshot.waitUntilReady()`.
     */
    async createSnapshot(opts: SnapshotCreateOptions = {}): Promise<Snapshot> {
        return createSnapshot(this.conn, this.sandboxId, opts, "sandbox.createSnapshot");
    }

    /** Deletes the sandbox. Resolves `false` when it is already gone. */
    async kill(): Promise<boolean> {
        return deleteSandbox(this.client, this.sandboxId);
    }

    /** Polls until the sandbox is running. Raises if it is paused or the wait runs out. */
    async waitUntilRunning(opts: WaitOptions = {}): Promise<this> {
        const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
        for (;;) {
            const { state } = this.info;
            if (state === "SANDBOX_STATE_RUNNING") return this;
            if (state !== "SANDBOX_STATE_CREATING") {
                throw new SandboxError(`sandbox ${this.sandboxId} will not become running: ${state}`);
            }
            if (Date.now() >= deadline) {
                throw new SandboxTimeoutError(`sandbox ${this.sandboxId} was not running in time (last state ${state})`);
            }
            await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 1_000));
            await this.getInfo();
        }
    }

    /**
     * Open an interactive shell in this sandbox on your terminal and return
     * its exit code. Needs a TTY; the terminal is restored when the shell ends.
     */
    async shell(opts: ShellOptions = {}): Promise<number> {
        return attachShell(this.exec, opts);
    }

    /** `await using sandbox = await Sandbox.create(...)` kills the sandbox at scope exit. */
    async [Symbol.asyncDispose](): Promise<void> {
        await this.kill();
    }
}

/** One page at a time via `nextItems()`, or every sandbox via `for await`. */
export class SandboxPaginator implements AsyncIterable<Sandbox> {
    private token: string | undefined;
    private started = false;

    /** @internal */
    constructor(
        private readonly conn: Connection,
        private readonly opts: SandboxListOptions,
    ) {
        this.token = opts.nextToken || undefined;
    }

    /** True until a page came back without a next-page token. */
    get hasNext(): boolean {
        return !this.started || this.token !== undefined;
    }

    /** The token that resumes after the last page read, if there is one. */
    get nextToken(): string | undefined {
        return this.token;
    }

    async nextItems(): Promise<Sandbox[]> {
        if (!this.hasNext) throw new SandboxError("no more sandboxes to list");
        const res = await call(() =>
            this.conn.client.v2.sandboxes.get({
                queryParameters: { pageSize: this.opts.limit, pageToken: this.token, state: this.opts.state },
            }),
        );
        this.started = true;
        this.token = res?.nextPageToken || undefined;
        return (res?.sandboxes ?? []).map((m) => new (Sandbox as unknown as SandboxConstructor)(this.conn, toInfo(m)));
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<Sandbox> {
        while (this.hasNext) yield* await this.nextItems();
    }
}

async function fetchInfo(client: DigitalOceanClient, sandboxId: string): Promise<SandboxInfo> {
    const res = await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).get());
    return toInfo(required(res, "the sandbox").sandbox);
}

async function pauseSandbox(client: DigitalOceanClient, sandboxId: string): Promise<SandboxInfo> {
    const res = await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).pause.post());
    return toInfo(res?.sandbox);
}

async function deleteSandbox(client: DigitalOceanClient, sandboxId: string): Promise<boolean> {
    try {
        await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).delete());
        return true;
    } catch (err) {
        if (err instanceof NotFoundError) return false;
        throw err;
    }
}

function requireId(sandboxId: string): string {
    if (!sandboxId?.trim()) throw new SandboxError("`sandboxId` is required");
    return sandboxId;
}

function checkMounts(mounts: SandboxMount[]): void {
    if (mounts.length > 8) throw new SandboxError("Sandbox.create: at most 8 `mounts`");
    mounts.forEach((m, i) => {
        const where = `Sandbox.create: mounts[${i}]`;
        if (!m.path?.startsWith("/workspace/") || m.path.includes("..")) {
            throw new SandboxError(`${where}: \`path\` must be a plain absolute path below /workspace`);
        }
        if (!m.bucket?.trim() || m.bucket.includes("/")) throw new SandboxError(`${where}: \`bucket\` must be a bucket name only`);
        if (!m.endpoint?.startsWith("https://")) throw new SandboxError(`${where}: \`endpoint\` must be an https:// URL`);
        if (!m.accessKey || !m.secretKey) throw new SandboxError(`${where}: \`accessKey\` and \`secretKey\` are required`);
    });
}
