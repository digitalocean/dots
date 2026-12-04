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
import { Commands } from "./commands.js";
import { createExec } from "./exec.js";
import { Files } from "./files.js";
import { connect, rejectUnknownOptions } from "./config.js";
import { call, NotFoundError, required, SandboxError, SandboxTimeoutError } from "./errors.js";
import { getMetrics } from "./metrics.js";
import { attachShell } from "./shell.js";
import { createSnapshot } from "./snapshots.js";
import { toInfo } from "./types.js";
/** Template used when `template` is omitted. */
export const DEFAULT_TEMPLATE = "coding-base";
/** `size_slug` used when `size` is omitted. The API requires one and it must be an enabled size. */
export const DEFAULT_SIZE = "mars-2vcpu-4gb";
const CREATE_KEYS = ["template", "size", "allowInternetAccess", "envVars", "restoreFromSnapshotId", "network", "mounts"];
const LIST_KEYS = ["state", "limit", "nextToken"];
export class Sandbox {
    constructor(conn, info) {
        this.conn = conn;
        this.client = conn.client;
        this.info = info;
        this.commands = new Commands(conn, info.sandboxId);
        this.files = new Files(conn, info.sandboxId);
        this.exec = createExec(conn, info.sandboxId);
    }
    get sandboxId() {
        return this.info.sandboxId;
    }
    get state() {
        return this.info.state;
    }
    get template() {
        return this.info.template;
    }
    /** Creates a sandbox. Resolves once it is running. */
    static async create(opts = {}) {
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
            if (restore !== undefined)
                throw new SandboxError("Sandbox.create: `mounts` cannot be combined with `restoreFromSnapshotId`");
            checkMounts(mounts);
        }
        const conn = connect(opts);
        const res = await call(() => conn.client.v2.sandboxes.post({
            template,
            sizeSlug: opts.size ?? DEFAULT_SIZE,
            allowInternetAccess: opts.allowInternetAccess,
            envVars: opts.envVars ? { additionalData: { ...opts.envVars } } : undefined,
            restoreFromSnapshotId: restore,
            mounts: mounts?.length ? mounts.map((m) => ({ ...m })) : undefined,
            network: net ? { ...net } : undefined,
        }));
        return new Sandbox(conn, toInfo(res?.sandbox));
    }
    /** Fetches a sandbox by id. */
    static async get(sandboxId, opts = {}) {
        const conn = connect(opts);
        return new Sandbox(conn, await fetchInfo(conn.client, sandboxId));
    }
    /** Fetches a sandbox by id and resumes it if it is paused. */
    static async connect(sandboxId, opts = {}) {
        const sandbox = await Sandbox.get(sandboxId, opts);
        if (sandbox.state === "SANDBOX_STATE_PAUSED")
            await sandbox.resume();
        return sandbox;
    }
    /**
     * Lists the team's sandboxes. Iterate it to walk every page, or call
     * `nextItems()` for one page at a time.
     */
    static list(opts = {}) {
        rejectUnknownOptions(opts, LIST_KEYS, "Sandbox.list");
        return new SandboxPaginator(connect(opts), opts);
    }
    /** Deletes a sandbox by id. Resolves `false` when it does not exist. */
    static async kill(sandboxId, opts = {}) {
        return deleteSandbox(connect(opts).client, sandboxId);
    }
    /** Pauses a sandbox by id. */
    static async pause(sandboxId, opts = {}) {
        return pauseSandbox(connect(opts).client, sandboxId);
    }
    /** Reads the sandbox again. */
    async getInfo() {
        this.info = await fetchInfo(this.client, this.sandboxId);
        return this.info;
    }
    /**
     * Returns E2B-shaped host metrics from Insights PromQL.
     * The token needs `insights:read` or `monitoring:read`.
     */
    async getMetrics(opts) {
        return getMetrics(this.client, this.sandboxId, opts);
    }
    /** True when the sandbox is running right now. Reads the API. */
    async isRunning() {
        return (await this.getInfo()).state === "SANDBOX_STATE_RUNNING";
    }
    /** Pauses the sandbox. Resume it to use it again. */
    async pause() {
        this.info = await pauseSandbox(this.client, this.sandboxId);
        return this.info;
    }
    /**
     * Restores this sandbox to one of its own `COMPLETE` snapshots. It keeps its id and is running when this
     * resolves. Running commands end and in-flight file transfers are cancelled. A sandbox with a workspace
     * cannot be rolled back.
     */
    async rollback(snapshotId) {
        if (!snapshotId?.trim())
            throw new SandboxError("Sandbox.rollback: `snapshotId` is required");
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
    async fork(count = 1) {
        if (!Number.isInteger(count) || count < 1 || count > 4) {
            throw new SandboxError("Sandbox.fork: `count` must be a whole number from 1 to 4");
        }
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).fork.post({ count }));
        return (res?.forks ?? []).map((f) => {
            const s = f.sandbox;
            if (s?.sandboxId) {
                const info = {
                    sandboxId: s.sandboxId,
                    template: this.info.template,
                    state: s.state ?? "SANDBOX_STATE_UNSPECIFIED",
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
    async resume() {
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).resume.post());
        this.info = toInfo(res?.sandbox);
        return this.info;
    }
    /**
     * Starts a snapshot of this sandbox, which must be running or paused.
     * Resolves in the `CREATING` state: call `snapshot.waitUntilReady()`.
     */
    async createSnapshot(opts = {}) {
        return createSnapshot(this.conn, this.sandboxId, opts, "sandbox.createSnapshot");
    }
    /** Deletes the sandbox. Resolves `false` when it is already gone. */
    async kill() {
        return deleteSandbox(this.client, this.sandboxId);
    }
    /** Polls until the sandbox is running. Raises if it is paused or the wait runs out. */
    async waitUntilRunning(opts = {}) {
        const deadline = Date.now() + (opts.timeoutMs ?? 120000);
        for (;;) {
            const { state } = this.info;
            if (state === "SANDBOX_STATE_RUNNING")
                return this;
            if (state !== "SANDBOX_STATE_CREATING") {
                throw new SandboxError(`sandbox ${this.sandboxId} will not become running: ${state}`);
            }
            if (Date.now() >= deadline) {
                throw new SandboxTimeoutError(`sandbox ${this.sandboxId} was not running in time (last state ${state})`);
            }
            await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 1000));
            await this.getInfo();
        }
    }
    /**
     * Open an interactive shell in this sandbox on your terminal and return
     * its exit code. Needs a TTY; the terminal is restored when the shell ends.
     */
    async shell(opts = {}) {
        return attachShell(this.exec, opts);
    }
    /** `await using sandbox = await Sandbox.create(...)` kills the sandbox at scope exit. */
    async [Symbol.asyncDispose]() {
        await this.kill();
    }
}
/** One page at a time via `nextItems()`, or every sandbox via `for await`. */
export class SandboxPaginator {
    /** @internal */
    constructor(conn, opts) {
        this.conn = conn;
        this.opts = opts;
        this.started = false;
        this.token = opts.nextToken || undefined;
    }
    /** True until a page came back without a next-page token. */
    get hasNext() {
        return !this.started || this.token !== undefined;
    }
    /** The token that resumes after the last page read, if there is one. */
    get nextToken() {
        return this.token;
    }
    async nextItems() {
        if (!this.hasNext)
            throw new SandboxError("no more sandboxes to list");
        const res = await call(() => this.conn.client.v2.sandboxes.get({
            queryParameters: { pageSize: this.opts.limit, pageToken: this.token, state: this.opts.state },
        }));
        this.started = true;
        this.token = res?.nextPageToken || undefined;
        return (res?.sandboxes ?? []).map((m) => new Sandbox(this.conn, toInfo(m)));
    }
    async *[Symbol.asyncIterator]() {
        while (this.hasNext)
            yield* await this.nextItems();
    }
}
async function fetchInfo(client, sandboxId) {
    const res = await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).get());
    return toInfo(required(res, "the sandbox").sandbox);
}
async function pauseSandbox(client, sandboxId) {
    const res = await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).pause.post());
    return toInfo(res?.sandbox);
}
async function deleteSandbox(client, sandboxId) {
    try {
        await call(() => client.v2.sandboxes.bySandbox_id(requireId(sandboxId)).delete());
        return true;
    }
    catch (err) {
        if (err instanceof NotFoundError)
            return false;
        throw err;
    }
}
function requireId(sandboxId) {
    if (!sandboxId?.trim())
        throw new SandboxError("`sandboxId` is required");
    return sandboxId;
}
function checkMounts(mounts) {
    if (mounts.length > 8)
        throw new SandboxError("Sandbox.create: at most 8 `mounts`");
    mounts.forEach((m, i) => {
        const where = `Sandbox.create: mounts[${i}]`;
        if (!m.path?.startsWith("/workspace/") || m.path.includes("..")) {
            throw new SandboxError(`${where}: \`path\` must be a plain absolute path below /workspace`);
        }
        if (!m.bucket?.trim() || m.bucket.includes("/"))
            throw new SandboxError(`${where}: \`bucket\` must be a bucket name only`);
        if (!m.endpoint?.startsWith("https://"))
            throw new SandboxError(`${where}: \`endpoint\` must be an https:// URL`);
        if (!m.accessKey || !m.secretKey)
            throw new SandboxError(`${where}: \`accessKey\` and \`secretKey\` are required`);
    });
}
