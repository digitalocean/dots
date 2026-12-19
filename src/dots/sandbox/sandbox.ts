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
import { call, ConflictError, NotFoundError, required, SandboxError, SandboxTimeoutError } from "./errors.js";
import { checkIngressPorts, expose, type ExposeOptions, type PreviewUrl } from "./ingress.js";
import { getMetrics, type GetMetricsOptions, type Metric } from "./metrics.js";
import { attachShell, type ShellOptions } from "./shell.js";
import { createSnapshot, type Snapshot, type SnapshotCreateOptions } from "./snapshots.js";
import { nameAndLabels, toInfo, type SandboxInfo, type SandboxState } from "./types.js";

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
     * Guest ports the sandbox may publish as preview URLs, for `sandbox.expose(port)`. At most 5, each from 1024
     * to 65535, no duplicates. Leave it out for the defaults (8642, 8080, 9090, 8000, 9000); a list replaces
     * them. Fixed for the life of the sandbox. The `openhands` template publishes none.
     */
    ingressPorts?: number[];
    /**
     * A name for the sandbox, unique in your team among live (creating, running or paused) sandboxes, compared
     * case-insensitively. 1 to 64 letters, digits, `-`, `.` or `_`, starting and ending with a letter or digit, and
     * not in UUID form. A taken name throws a {@link ConflictError} whose `sandboxId` is the sandbox that holds it.
     */
    name?: string;
    /**
     * Key-value labels, at most 50. Keys are 1 to 63 letters, digits, `-`, `.` or `_`, starting and ending with a
     * letter or digit; values are at most 255 characters with no control characters. Filter on them with
     * `Sandbox.list({ labels })`.
     */
    labels?: Record<string, string>;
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
    // TODO(MSANDBOX-934): the ticket's examples filter on `state=running`; the API takes the enum value today.
    /** Return only sandboxes in this state. */
    state?: SandboxState;
    /** Return only the sandbox with this name (case-insensitive). */
    name?: string;
    /** Return only sandboxes that carry every one of these labels (exact, case-sensitive). */
    labels?: Record<string, string>;
    /** Return only sandboxes created from this template. */
    template?: string;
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

/**
 * How long `Sandbox.getOrCreate` waits for a sandbox that holds the name to leave `CREATING`, and how often it
 * checks. The timeout matches the default of {@link Sandbox.waitUntilRunning}.
 */
export const getOrCreateWait = { timeoutMs: 120_000, pollIntervalMs: 1_000 };

/** Create attempts `Sandbox.getOrCreate` makes when the sandbox that holds the name keeps disappearing. */
const GET_OR_CREATE_ATTEMPTS = 3;

const CREATE_KEYS = ["template", "size", "allowInternetAccess", "envVars", "restoreFromSnapshotId", "network", "mounts", "workspaceId", "ingressPorts", "name", "labels"];
const LIST_KEYS = ["state", "name", "labels", "template", "limit", "nextToken"];
const GET_METRICS_KEYS = ["start", "end", "step"];

export class Sandbox {
    /** The record as last returned by the API. Call {@link getInfo} to refresh it. */
    info: SandboxInfo;

    /** Start, list and stream the commands running in this sandbox. */
    readonly commands: Commands;

    /** Read, write, list and manage the files in this sandbox. */
    readonly files: Files;

    /** Run processes with their output streamed on the same request, optionally with stdin or a PTY. */
    readonly exec: ExecCallable;

    /**
     * Set by {@link Sandbox.getOrCreate} only: `true` when that call created the sandbox, `false` when it returned
     * the one that already held the name.
     */
    created?: boolean;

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
    get name(): string | undefined {
        return this.info.name;
    }
    get labels(): Record<string, string> {
        return this.info.labels;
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
        const ingressPorts = opts.ingressPorts;
        if (ingressPorts?.length) checkIngressPorts(ingressPorts);
        const name = opts.name;
        if (name !== undefined) checkName(name, "Sandbox.create");
        const labels = opts.labels;
        if (labels !== undefined) checkLabels(labels);
        // The generated request model has no `name` or `labels` yet: Kiota writes `additionalData` as-is.
        const extra: Record<string, unknown> = {};
        if (name !== undefined) extra.name = name;
        if (labels && Object.keys(labels).length) extra.labels = { ...labels };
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
                ingressPorts: ingressPorts?.length ? [...ingressPorts] : undefined,
                additionalData: Object.keys(extra).length ? extra : undefined,
            }),
        );
        return new Sandbox(conn, toInfo(res?.sandbox));
    }

    /**
     * Returns the live sandbox with this `name`, creating it if none holds the name. Takes the same options as
     * {@link Sandbox.create}, and `name` is required. The name wins over the other options: a sandbox that already
     * holds it is returned even if its template, size or labels differ. Check `created` to tell the two apart.
     *
     * When another caller is still creating the sandbox, this waits until it is running or paused (never returning
     * one that is still `CREATING`). If that sandbox fails or is deleted first, the create is tried again, at most
     * three times in all.
     */
    static async getOrCreate(opts: SandboxCreateOptions): Promise<Sandbox> {
        rejectUnknownOptions(opts, CREATE_KEYS, "Sandbox.getOrCreate");
        if (opts.name === undefined) throw new SandboxError("Sandbox.getOrCreate: `name` is required");
        checkName(opts.name, "Sandbox.getOrCreate");
        let conflict: ConflictError | undefined;
        for (let attempt = 1; attempt <= GET_OR_CREATE_ATTEMPTS; attempt++) {
            let holder: string;
            try {
                const sandbox = await Sandbox.create(opts);
                sandbox.created = true;
                return sandbox;
            } catch (err) {
                if (!(err instanceof ConflictError) || !err.sandboxId) throw err;
                conflict = err;
                holder = err.sandboxId;
            }
            const existing = await waitForHolder(connect(opts), holder);
            if (existing) {
                existing.created = false;
                return existing;
            }
        }
        const err = new ConflictError(
            `Sandbox.getOrCreate: the sandbox named ${opts.name} disappeared before it was running, ${GET_OR_CREATE_ATTEMPTS} times`,
            conflict?.status,
            conflict?.code,
            conflict?.requestId,
        );
        err.sandboxId = conflict?.sandboxId;
        throw err;
    }

    /**
     * Fetches a sandbox by id or by name. A UUID is read as an id; anything else is looked up as a name
     * (case-insensitive) and throws {@link NotFoundError} when no sandbox has it.
     */
    static async get(nameOrId: string, opts: ClientOptions = {}): Promise<Sandbox> {
        const conn = connect(opts);
        if (UUID.test(nameOrId ?? "")) return new Sandbox(conn, await fetchInfo(conn.client, nameOrId));
        if (!nameOrId?.trim()) throw new SandboxError("`nameOrId` is required");
        const found = await new SandboxPaginator(conn, { name: nameOrId }).nextItems();
        if (found.length === 1) return found[0];
        if (!found.length) throw new NotFoundError(`no sandbox is named ${nameOrId}`, 404, "not_found");
        throw new SandboxError(
            `more than one sandbox is named ${nameOrId}: ${found.map((s) => s.sandboxId).join(", ")}; get one by id`,
        );
    }

    /** Fetches a sandbox by id and resumes it if it is paused. */
    static async connect(sandboxId: string, opts: ClientOptions = {}): Promise<Sandbox> {
        const conn = connect(opts);
        const sandbox = new Sandbox(conn, await fetchInfo(conn.client, sandboxId));
        if (sandbox.state === "SANDBOX_STATE_PAUSED") await sandbox.resume();
        return sandbox;
    }

    /**
     * Lists the team's sandboxes. Iterate it to walk every page, or call
     * `nextItems()` for one page at a time.
     */
    static list(opts: SandboxListOptions = {}): SandboxPaginator {
        rejectUnknownOptions(opts, LIST_KEYS, "Sandbox.list");
        for (const key of Object.keys(opts.labels ?? {})) {
            if (!key || key.includes(":")) throw new SandboxError(`Sandbox.list: label key ${JSON.stringify(key)} must be non-empty and have no ":"`);
        }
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

    /**
     * Returns the HTTPS preview URL of one of the sandbox's ingress ports, publishing it on the first call, and by
     * default waits until it serves requests. The port must be one the sandbox published (see `ingressPorts`).
     * Your service must listen on `0.0.0.0`. Requests to the URL carry a DigitalOcean token as a Bearer header.
     * Pausing the sandbox suspends the URL.
     */
    async expose(port: number, opts: ExposeOptions = {}): Promise<PreviewUrl> {
        return expose(this.client, this.sandboxId, port, opts);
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
                    ...nameAndLabels(s),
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
        // The page token does not carry the filters, so every page sends them again. The generated URL template
        // has no `name`, `label` or `template` yet, so the query is built here and sent through the generated client.
        const query = new URLSearchParams();
        if (this.opts.limit !== undefined) query.set("page_size", String(this.opts.limit));
        if (this.token) query.set("page_token", this.token);
        if (this.opts.state) query.set("state", this.opts.state);
        if (this.opts.name) query.set("name", this.opts.name);
        if (this.opts.template) query.set("template", this.opts.template);
        for (const [k, v] of Object.entries(this.opts.labels ?? {})) query.append("label", `${k}:${v}`);
        const qs = query.toString();
        const url = `${this.conn.transport.baseUrl}/v2/sandboxes${qs ? `?${qs}` : ""}`;
        const res = await call(() => this.conn.client.v2.sandboxes.withUrl(url).get());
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

/**
 * Polls the sandbox that holds a name until it is running or paused. Resolves `undefined` when it is deleted or
 * leaves `CREATING` for any other state, so the caller can try the create again.
 */
async function waitForHolder(conn: Connection, sandboxId: string): Promise<Sandbox | undefined> {
    const deadline = Date.now() + getOrCreateWait.timeoutMs;
    for (;;) {
        let info: SandboxInfo;
        try {
            info = await fetchInfo(conn.client, sandboxId);
        } catch (err) {
            if (err instanceof NotFoundError) return undefined;
            throw err;
        }
        if (info.state === "SANDBOX_STATE_RUNNING" || info.state === "SANDBOX_STATE_PAUSED") {
            return new (Sandbox as unknown as SandboxConstructor)(conn, info);
        }
        if (info.state !== "SANDBOX_STATE_CREATING") return undefined;
        if (Date.now() >= deadline) {
            throw new SandboxTimeoutError(`sandbox ${sandboxId}, which holds the name, was not running in time (last state ${info.state})`);
        }
        await new Promise((r) => setTimeout(r, getOrCreateWait.pollIntervalMs));
    }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const LABEL_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function checkName(name: string, where: string): void {
    if (!NAME.test(name) || UUID.test(name)) {
        throw new SandboxError(
            `${where}: \`name\` must be 1 to 64 letters, digits, "-", "." or "_", start and end with a letter or digit, and not be a UUID`,
        );
    }
}

// TODO(MSANDBOX-934): the reserved key prefix is `do.` in the plan and `do:` in the ticket. The server rejects
// it; check it here once it is settled.
function checkLabels(labels: Record<string, string>): void {
    const entries = Object.entries(labels);
    if (entries.length > 50) throw new SandboxError("Sandbox.create: at most 50 `labels`");
    for (const [k, v] of entries) {
        if (!LABEL_KEY.test(k)) {
            throw new SandboxError(
                `Sandbox.create: label key ${JSON.stringify(k)} must be 1 to 63 letters, digits, "-", "." or "_", starting and ending with a letter or digit`,
            );
        }
        if (typeof v !== "string" || [...v].length > 255 || CONTROL.test(v)) {
            throw new SandboxError(`Sandbox.create: the value of label ${k} must be a string of at most 255 characters with no control characters`);
        }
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
