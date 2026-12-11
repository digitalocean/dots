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

import { randomUUID } from "node:crypto";
import type { DigitalOceanClient } from "../digitalOceanClient.js";
import type { Manifest } from "../harnessRuntime/session.js";
import type { TriggerHandle } from "../harnessRuntime/triggers.js";
import { AgentSandbox } from "./agentSandbox.js";
import { Commands, type Command, type CommandStartOptions } from "./commands.js";
import { createExec, type ExecCallable, type ExecCallOptions, type ExecCommand, type ExecResult } from "./exec.js";
import {
    egressToInternetAccess,
    ExecStream,
    permissionsToManifest,
    refuseNotBuilt,
    resolveImage,
    secretsToEnv,
    type Egress,
    type Image,
    type Permissions,
    type Secret,
} from "./spec.js";
import { agentToModel, egressToCreate, manifestObject, secretsToAgent, splitManifest } from "./agentManifest.js";
import { Files } from "./files.js";
import { connect, idempotencyHeaders, rejectUnknownOptions, type ClientOptions, type Connection, type IdempotentCallOptions } from "./config.js";
import { call, fromHarnessError, SandboxError, SandboxTimeoutError, UnsupportedError } from "./errors.js";
import {
    checkTriggerRequest,
    createTrigger,
    type CronSchedule,
    type TriggerBase,
    type WebhookSchedule,
    type WebhookTriggerResult,
} from "./triggers.js";
import { checkIngressPorts, expose, type ExposeOptions, type PreviewUrl } from "./ingress.js";
import { getMetrics, type GetMetricsOptions, type Metric } from "./metrics.js";
import { attachShell, type ShellOptions } from "./shell.js";
import { createSnapshot, type Snapshot, type SnapshotCreateOptions } from "./snapshots.js";
import { deleteSandbox, fetchInfo, pauseSandbox, requireId, resumeSandbox } from "./sandboxApi.js";
import { toInfo, type SandboxInfo, type SandboxState } from "./types.js";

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
    /** What to boot from: an {@link Image} or a saved template name. The same as `template`, which this replaces. */
    image?: string | Image;
    /** A ready-made environment by name. Only `"coding"` exists. */
    environment?: string;
    /** `"none"`, `[]` or `"unrestricted"`. A bare sandbox has no host allowlist: that needs an agent. */
    egress?: Egress;
    /** Credentials as environment variables. The same as `envVars`, but a {@link Secret} bound to hosts is refused. */
    secrets?: Record<string, string | Secret>;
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
     * Makes a retried call safe: within 24 hours the same key and options return the first result, and the same
     * key with different options fails with an `InvalidRequestError` (422). Up to 255 printable ASCII characters.
     * Defaults to a new random UUID per call, sent again on every retry of that call.
     */
    idempotencyKey?: string;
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

/** What a `get` or `list` call returns. `"sandbox"` (the default) is a bare `Sandbox`, `"session"` an {@link AgentSandbox}. */
export type SandboxKind = "sandbox" | "session";

/** `Sandbox.get(id)`: a bare sandbox, through the sandbox API. */
export interface SandboxGetOptions extends ClientOptions {
    kind?: "sandbox";
}

/** `Sandbox.get(id, { kind: "session" })`: the sandbox as an {@link AgentSandbox}, through the sandbox API. */
export interface SessionGetOptions extends ClientOptions {
    kind: "session";
}

/** `Sandbox.list({ kind: "session" })`: the team's agent sessions, through the Harness API (the only list of agent sandboxes). */
export interface SessionListOptions extends ClientOptions {
    kind: "session";
    /** Return only sessions in this status, such as `SESSION_STATUS_READY`. */
    status?: string;
    /** Return only sessions whose name matches. */
    search?: string;
}

export interface SandboxListOptions extends ClientOptions {
    /** `"sandbox"` is the default. Use `"session"` (see {@link SessionListOptions}) for agent sessions. */
    kind?: "sandbox";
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

/** The agent to run, as options instead of a manifest: `Sandbox.create({ agent: { harness: "opencode", model } })`. `new Agent(harness, options)` is the same thing as a value. */
export interface AgentOptions {
    /** The agent: `opencode`, `claude-code`, `codex`, and so on. `sandbox` and `none` run no agent and are refused. */
    harness: string;
    /** The model: a model id from the inference catalog. Empty uses the agent's default. */
    model?: string;
    /** Environment variables for the agent and its sandbox (`env_vars` of the create body). */
    env?: Record<string, string>;
    /** Secrets for the agent, such as a model key. Stored by the platform and never returned. */
    secrets?: Record<string, string>;
    /** Tool rules: a {@link Permissions}, or a manifest block such as `{ default: "allow", rules: [{ tool: "bash", action: "ask" }] }`. */
    permissions?: Permissions | Record<string, unknown>;
}

/**
 * The agent to run: `new Agent("opencode", { model })`. The same options as {@link AgentOptions}, with the harness
 * as the first argument. Pass it as `Sandbox.create({ agent })`.
 *
 * ```ts
 * const box = await Sandbox.create({ agent: new Agent("opencode", { model: "anthropic-claude-5.5-haiku" }) });
 * ```
 */
export class Agent {
    /** The agent: `opencode`, `claude-code`, `codex`, and so on. */
    readonly harness: string;
    /** The model, env, secrets and permissions, as in {@link AgentOptions}. */
    readonly options: Readonly<Omit<AgentOptions, "harness">>;

    constructor(harness: string, options: Omit<AgentOptions, "harness"> = {}) {
        this.harness = harness;
        this.options = { ...options };
    }
}

/** What `Sandbox.trigger` runs on each firing: an agent, or a full manifest. */
export type SandboxTriggerOptions = TriggerBase &
    ClientOptions &
    ({ agent: Agent | AgentOptions; manifest?: never } | { manifest: Manifest; agent?: never });

interface AgentCreateBase extends Omit<SandboxCreateOptions, "restoreFromSnapshotId" | "mounts"> {
    /** `false` returns as soon as the sandbox is created, without waiting for it to be running. */
    wait?: boolean;
    /** How long to wait for the sandbox to be running. Defaults to 10 minutes. */
    timeoutMs?: number;
    /** An agent sandbox cannot start from a snapshot (a snapshot of one is for rollback only) or have mounts. */
    restoreFromSnapshotId?: never;
    mounts?: never;
}

/**
 * `Sandbox.create({ agent })` or `Sandbox.create({ manifest })`: creates a sandbox with an agent
 * (`POST /v2/sandboxes` with `agent`) and returns an {@link AgentSandbox}. Pass the agent as `agent` options, or as
 * a full `manifest` (YAML text or an object), not both. Either way it must name an agent (`harness: claude-code`,
 * and so on). The template must carry the agent: it defaults to `coding-<harness>`.
 *
 * With `agent` the sandbox options (`size`, `template`, `envVars`, `network`, `workspaceId`, `ingressPorts`, `egress`,
 * `secrets`, `image`) work as on a bare sandbox. A `manifest` holds the whole spec: its keys are split into the
 * `agent` object and the create fields, and a key with no home in the create body throws {@link UnsupportedError}.
 */
export type AgentSandboxCreateOptions =
    | (AgentCreateBase & { agent: Agent | AgentOptions; manifest?: never })
    | ({ [K in keyof AgentCreateBase]?: K extends "wait" | "timeoutMs" | keyof ClientOptions ? AgentCreateBase[K] : never } & { manifest: Manifest; agent?: never });

const SANDBOX_ONLY_KEYS = ["template", "size", "allowInternetAccess", "envVars", "network", "workspaceId", "ingressPorts", "idempotencyKey", "image", "environment", "egress", "secrets"];
const CREATE_KEYS = [...SANDBOX_ONLY_KEYS, "restoreFromSnapshotId", "mounts"];
const AGENT_CREATE_KEYS = ["agent", "manifest", "wait", "timeoutMs", ...CREATE_KEYS];
const LIST_KEYS = ["kind", "state", "limit", "nextToken"];
const SESSION_LIST_KEYS = ["kind", "status", "search"];
const KINDS = new Set<string>(["sandbox", "session"]);

function checkKind(kind: unknown, where: string): void {
    if (kind !== undefined && !KINDS.has(String(kind))) {
        throw new SandboxError(`${where}: \`kind\` must be "sandbox" or "session"`);
    }
}
const GET_METRICS_KEYS = ["start", "end", "step"];

export class Sandbox {
    /** Tells this apart from an {@link AgentSandbox}, which has `kind: "session"`. */
    readonly kind = "sandbox" as const;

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

    /**
     * A bare sandbox has no agent. Reading `sbx.agent` does not throw: every call on it, at any depth
     * (`sbx.agent.run(...)`, `sbx.agent.files.write(...)`, `sbx.agent("codex")`), returns a promise that rejects with
     * {@link UnsupportedError}, so `await` in a `try` or a `.catch` handles it. An unhandled rejection still ends a Node process.
     * Create the sandbox with `agent` or `manifest` (`Sandbox.create({ agent })`) to get an {@link AgentSandbox}.
     */
    get agent(): NoAgent {
        return noAgent();
    }

    /**
     * Creates a sandbox (`POST /v2/sandboxes`). Without `agent` or `manifest` it returns a bare `Sandbox`. With one
     * the body carries the `agent` object and it returns an {@link AgentSandbox}, once the sandbox is running.
     */
    static async create(opts?: SandboxCreateOptions): Promise<Sandbox>;
    static async create(opts: AgentSandboxCreateOptions): Promise<AgentSandbox>;
    static async create(opts: SandboxCreateOptions | AgentSandboxCreateOptions = {}): Promise<Sandbox | AgentSandbox> {
        const o = opts as { manifest?: unknown; agent?: unknown };
        if (o.manifest !== undefined || o.agent !== undefined) return createAgent(opts as AgentSandboxCreateOptions);
        return Sandbox.createBare(opts as SandboxCreateOptions);
    }

    /** @internal Creates the sandbox. With `agent` (the create body's agent, snake_case) it sets that and checks the agent rules. */
    static async createBare(opts: SandboxCreateOptions, agent?: Record<string, unknown>): Promise<Sandbox> {
        refuseNotBuilt(opts, "Sandbox.create", agent ? [] : ["mounts"]);
        if ((opts as { name?: unknown }).name !== undefined) {
            throw new UnsupportedError("Sandbox.create: `name` is not supported on a bare sandbox yet: the sandbox API has no name field");
        }
        rejectUnknownOptions(opts, CREATE_KEYS, "Sandbox.create");
        const image = resolveImage(opts.image, opts.environment, "Sandbox.create");
        if (image !== undefined && opts.template !== undefined) {
            throw new SandboxError("Sandbox.create: pass `image` or `template`, not both");
        }
        if (agent && (opts.restoreFromSnapshotId !== undefined || opts.mounts?.length)) {
            throw new SandboxError("Sandbox.create: an agent cannot be combined with `restoreFromSnapshotId` or `mounts`");
        }
        const template = image ?? opts.template ?? (agent ? `coding-${String(agent.harness)}` : DEFAULT_TEMPLATE);
        if (!template.trim()) {
            throw new SandboxError("Sandbox.create: `template` must not be empty");
        }
        if (opts.egress !== undefined && opts.allowInternetAccess !== undefined) {
            throw new SandboxError("Sandbox.create: pass `egress` or `allowInternetAccess`, not both");
        }
        const allowInternetAccess = opts.egress !== undefined ? egressToInternetAccess(opts.egress, "Sandbox.create") : opts.allowInternetAccess;
        const agentModel = agent ? agentToModel(agent) : undefined;
        let envVars = opts.envVars;
        if (opts.secrets !== undefined) {
            const fromSecrets = secretsToEnv(opts.secrets, "Sandbox.create");
            const dup = Object.keys(fromSecrets).filter((k) => opts.envVars && k in opts.envVars);
            if (dup.length) throw new SandboxError(`Sandbox.create: ${dup.join(", ")} is in both \`secrets\` and \`envVars\``);
            envVars = { ...opts.envVars, ...fromSecrets };
        }
        const restore = opts.restoreFromSnapshotId;
        if (restore !== undefined && !restore.trim()) {
            throw new SandboxError("Sandbox.create: `restoreFromSnapshotId` must not be empty");
        }
        if (restore !== undefined && envVars && Object.keys(envVars).length) {
            throw new SandboxError("Sandbox.create: `envVars` must be empty when restoring: the snapshot keeps its environment");
        }
        const net = opts.network;
        if (net && !net.allowHosts?.length && !net.allowIps?.length && !net.vpcUuid) {
            throw new SandboxError("Sandbox.create: `network` needs at least one of allowHosts, allowIps or vpcUuid");
        }
        if (net && allowInternetAccess === false) {
            throw new SandboxError("Sandbox.create: no internet access (`allowInternetAccess: false` or `egress: \"none\"`) cannot be combined with `network`");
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
        const conn = connect(opts);
        // One key per call, the same on every retry of it.
        const headers = idempotencyHeaders(opts.idempotencyKey ?? randomUUID());
        const res = await call(() =>
            conn.client.v2.sandboxes.post({
                template,
                sizeSlug: opts.size ?? DEFAULT_SIZE,
                allowInternetAccess,
                envVars: envVars ? { additionalData: { ...envVars } } : undefined,
                restoreFromSnapshotId: restore,
                mounts: mounts?.length ? mounts.map((m) => ({ ...m })) : undefined,
                network: net ? { ...net } : undefined,
                workspaceId,
                ingressPorts: ingressPorts?.length ? [...ingressPorts] : undefined,
                agent: agentModel as never,
            }, { headers }),
        );
        return new Sandbox(conn, toInfo(res?.sandbox));
    }

    /**
     * Fetches a sandbox by id through the sandbox API and returns a bare `Sandbox`. With `{ kind: "session" }` it
     * returns the same sandbox as an {@link AgentSandbox}, whose `agent` calls work when it was created with an agent
     * (the sandbox id is the session id). Without one, `box.agent` calls fail with a 404 `session not found`.
     */
    static async get(sandboxId: string, opts?: SandboxGetOptions): Promise<Sandbox>;
    static async get(sessionId: string, opts: SessionGetOptions): Promise<AgentSandbox>;
    static async get(id: string, opts: SandboxGetOptions | SessionGetOptions = {}): Promise<Sandbox | AgentSandbox> {
        checkKind(opts.kind, "Sandbox.get");
        if (opts.kind === "session") return Sandbox.getSession(id, opts);
        const conn = connect(opts);
        return new Sandbox(conn, await fetchInfo(conn.client, id));
    }

    /** Fetches the sandbox of an agent session by id (the session id is the sandbox id). Returns an {@link AgentSandbox}. */
    static async getSession(sessionId: string, opts: ClientOptions & { kind?: "session" } = {}): Promise<AgentSandbox> {
        if (!sessionId?.trim()) throw new SandboxError("`sessionId` is required");
        const conn = connect(opts);
        return new AgentSandbox(new (Sandbox as unknown as SandboxConstructor)(conn, await fetchInfo(conn.client, sessionId)), conn);
    }

    /**
     * Runs an agent on a schedule or from a webhook, in a fresh session for each run. Describe the agent with
     * `agent` (an {@link Agent} or options) or a full `manifest`. `cron` returns the trigger; `webhook` returns
     * `{ trigger, setup }`, where `setup` holds the URL and the signing secret, which is shown only once.
     *
     * A trigger's sessions get no managed inference key, so the agent must bring its own: put it in
     * `agent.secrets` (or the manifest's `secrets`). To run an existing session on a schedule instead, use
     * `box.trigger(...)`. The returned trigger is the harness `TriggerHandle`: its errors are harness errors.
     *
     * ```ts
     * const t = await Sandbox.trigger({
     *     name: "standup", prompt: "Write a status note", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata",
     *     agent: new Agent("opencode", { secrets: { OPENAI_API_KEY: key } }),
     * });
     * ```
     */
    static async trigger(opts: SandboxTriggerOptions & CronSchedule): Promise<TriggerHandle>;
    static async trigger(opts: SandboxTriggerOptions & WebhookSchedule): Promise<WebhookTriggerResult>;
    static async trigger(opts: SandboxTriggerOptions & (CronSchedule | WebhookSchedule)): Promise<TriggerHandle | WebhookTriggerResult> {
        checkTriggerRequest(opts, ["agent", "manifest", "token", "apiUrl"], "Sandbox.trigger");
        if (opts.manifest !== undefined && opts.agent !== undefined) {
            throw new SandboxError("Sandbox.trigger: pass `agent` or `manifest`, not both");
        }
        if (opts.manifest === undefined && opts.agent === undefined) {
            throw new SandboxError("Sandbox.trigger: pass `agent` or `manifest`, the agent each run starts. To use an existing session, call box.trigger()");
        }
        const manifest = opts.agent !== undefined ? manifestFromAgent(opts.agent) : (opts.manifest as Manifest);
        assertAgentManifest(manifest);
        const { agent: _agent, manifest: _manifest, token: _token, apiUrl: _apiUrl, ...request } = opts;
        return createTrigger(connect(opts), { manifest }, request as never);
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
    static list(opts?: SandboxListOptions): SandboxPaginator;
    /** With `{ kind: "session" }`, lists agent sessions through the Harness API (the only list of agent sandboxes). Iterate it with `for await`. */
    static list(opts: SessionListOptions): AsyncGenerator<AgentSandbox>;
    static list(opts: SandboxListOptions | SessionListOptions = {}): SandboxPaginator | AsyncGenerator<AgentSandbox> {
        checkKind(opts.kind, "Sandbox.list");
        if (opts.kind === "session") {
            rejectUnknownOptions(opts, SESSION_LIST_KEYS, "Sandbox.list");
            return listSessions(connect(opts), opts);
        }
        rejectUnknownOptions(opts, LIST_KEYS, "Sandbox.list");
        return new SandboxPaginator(connect(opts), opts as SandboxListOptions);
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
     * cannot be rolled back. Pass `idempotencyKey` to make a retry safe: the same key and snapshot return the
     * first result. No key is sent unless you pass one.
     */
    async rollback(snapshotId: string, opts: IdempotentCallOptions = {}): Promise<SandboxInfo> {
        if (!snapshotId?.trim()) throw new SandboxError("Sandbox.rollback: `snapshotId` is required");
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).rollback.post({ snapshotId }, { headers: idempotencyHeaders(opts.idempotencyKey) }));
        this.info = toInfo(res?.sandbox);
        return this.info;
    }

    /**
     * Starts `count` (1 to 4, default 1) new sandboxes from the current state of this one, which must be running or
     * paused. The results come back in order: check each `error`, because one fork can fail while the others
     * start. Every fork starts from one snapshot that you own: delete it when you no longer need it.
     * A retry creates new forks, unless you pass `idempotencyKey`: then a retry with the same key and count returns
     * the first forks. No key is sent unless you pass one.
     */
    async fork(count = 1, opts: IdempotentCallOptions = {}): Promise<ForkResult[]> {
        if (!Number.isInteger(count) || count < 1 || count > 4) {
            throw new SandboxError("Sandbox.fork: `count` must be a whole number from 1 to 4");
        }
        const res = await call(() => this.client.v2.sandboxes.bySandbox_id(this.sandboxId).fork.post({ count }, { headers: idempotencyHeaders(opts.idempotencyKey) }));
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
        this.info = await resumeSandbox(this.client, this.sandboxId);
        return this.info;
    }

    /**
     * Starts a snapshot of this sandbox, which must be running or paused.
     * Resolves in the `CREATING` state: call `snapshot.waitUntilReady()`.
     */
    async createSnapshot(opts: SnapshotCreateOptions = {}): Promise<Snapshot> {
        return createSnapshot(this.conn, this.sandboxId, opts, "sandbox.createSnapshot");
    }

    /**
     * Runs a command and streams its output as it arrives: `for await (const c of sbx.execStream("npm ci")) ...`.
     * After the loop `stream.result` is the same result `exec` returns.
     */
    execStream(command: ExecCommand, opts: Omit<ExecCallOptions, "onStdout" | "onStderr"> = {}): ExecStream<ExecResult> {
        return new ExecStream<ExecResult>((on) => this.exec(command, { ...opts, ...on }));
    }

    /** Starts a command in the background and returns while it runs: `proc.wait()` or `proc.kill()`. */
    spawn(command: string, opts: CommandStartOptions = {}): Promise<Command> {
        return this.commands.start(command, opts);
    }

    /** The background commands: `sbx.processes.list()`. */
    get processes(): Commands {
        return this.commands;
    }

    /**
     * Deletes the sandbox. The same as {@link kill}. `purgeHistory` is refused: a bare sandbox keeps no platform
     * records to purge.
     */
    async delete(opts: { purgeHistory?: boolean } = {}): Promise<boolean> {
        if (opts.purgeHistory) throw new UnsupportedError("sandbox.delete: `purgeHistory` is not supported: a bare sandbox has no platform records");
        return this.kill();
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

async function* listSessions(conn: Connection, opts: SessionListOptions): AsyncGenerator<AgentSandbox> {
    try {
        for await (const s of conn.harness().sessions.list({ status: opts.status, search: opts.search })) {
            // The session id is the sandbox id: the record the sandbox API would return, built from the session.
            const info: SandboxInfo = { sandboxId: s.id, template: "", state: "SANDBOX_STATE_UNSPECIFIED" };
            yield new AgentSandbox(new (Sandbox as unknown as SandboxConstructor)(conn, info), conn);
        }
    } catch (err) {
        throw fromHarnessError(err);
    }
}

/** Harness kinds that run no agent: those are a bare sandbox, so `Sandbox.create()` makes them. */
const NO_AGENT = new Set(["sandbox", "none"]);

/** Refuses a manifest that names no agent, before any request. Reads a top-level `harness:` the way the harness SDK does. */
function assertAgentManifest(manifest: Manifest): void {
    const text = typeof manifest === "string" ? manifest : undefined;
    if (text !== undefined && /^apiVersion:/m.test(text)) return; // the legacy envelope: the API reads the agent
    const harness = text !== undefined ? /^harness:\s*["']?([\w-]+)/m.exec(text)?.[1] : (manifest as { harness?: unknown }).harness;
    if (harness === undefined || NO_AGENT.has(String(harness))) {
        throw new SandboxError(
            "Sandbox.create({ manifest }) creates an agent session, so the manifest must name an agent, such as " +
                "`harness: opencode`. For a bare sandbox call Sandbox.create() with no manifest.",
        );
    }
}

const AGENT_KEYS = ["harness", "model", "env", "secrets", "permissions"];

/** Builds the manifest for `Sandbox.create({ agent })` and `Sandbox.trigger`. Nothing is sent for a bad `agent`. */
function manifestFromAgent(input: Agent | AgentOptions): Record<string, unknown> {
    const agent: AgentOptions = input instanceof Agent ? { ...input.options, harness: input.harness } : input;
    if (agent === null || typeof agent !== "object") throw new SandboxError("Sandbox.create: `agent` must be an object");
    const bad = Object.keys(agent).filter((k) => !AGENT_KEYS.includes(k) && (agent as unknown as Record<string, unknown>)[k] !== undefined);
    if (bad.length) throw new SandboxError(`Sandbox.create: unsupported agent option${bad.length > 1 ? "s" : ""} ${bad.join(", ")}`);
    if (typeof agent.harness !== "string" || !agent.harness.trim()) {
        throw new SandboxError("Sandbox.create: `agent.harness` is required, such as `opencode`");
    }
    const env = { ...agent.env };
    if (agent.model !== undefined) {
        if (!agent.model.trim()) throw new SandboxError("Sandbox.create: `agent.model` must not be empty");
        if ("HARNESS_INFERENCE_MODEL" in env) {
            throw new SandboxError("Sandbox.create: pass `agent.model` or `agent.env.HARNESS_INFERENCE_MODEL`, not both");
        }
        env.HARNESS_INFERENCE_MODEL = agent.model;
    }
    const manifest: Record<string, unknown> = { harness: agent.harness };
    if (Object.keys(env).length) manifest.env = env;
    if (agent.secrets && Object.keys(agent.secrets).length) manifest.secrets = { ...agent.secrets };
    if (agent.permissions) manifest.permissions = permissionsToManifest(agent.permissions);
    return manifest;
}

/** Splits `Sandbox.create({ agent | manifest })` into the create options and the create body's `agent`, then creates the sandbox. */
async function createAgent(opts: AgentSandboxCreateOptions): Promise<AgentSandbox> {
    const o = opts as AgentCreateBase & { agent?: Agent | AgentOptions; manifest?: Manifest; name?: unknown; manageModelAccessKey?: unknown };
    if (o.name !== undefined) throw new UnsupportedError("Sandbox.create: `name` is not supported: the sandbox API has no name field");
    if (o.manageModelAccessKey !== undefined) {
        throw new UnsupportedError("Sandbox.create: `manageModelAccessKey` is not supported: the sandbox API has no managed inference key option");
    }
    refuseNotBuilt(opts, "Sandbox.create");
    rejectUnknownOptions(opts, AGENT_CREATE_KEYS, "Sandbox.create");
    if (o.manifest !== undefined && o.agent !== undefined) {
        throw new SandboxError("Sandbox.create: pass `agent` or `manifest`, not both");
    }
    if (o.restoreFromSnapshotId !== undefined || o.mounts !== undefined) {
        throw new SandboxError("Sandbox.create: an agent cannot be combined with `restoreFromSnapshotId` or `mounts`");
    }
    const sandboxOnly = SANDBOX_ONLY_KEYS.filter((k) => (o as Record<string, unknown>)[k] !== undefined);
    if (o.manifest !== undefined && sandboxOnly.length) {
        throw new SandboxError(`Sandbox.create: a \`manifest\` holds the whole spec, so put ${sandboxOnly.join(", ")} in it, or use \`agent\``);
    }
    const manifest = o.agent !== undefined ? manifestFromAgent(o.agent) : manifestObject(o.manifest as Manifest);
    assertAgentManifest(manifest);
    const { agent, create } = splitManifest(manifest);
    const { token, apiUrl, wait, timeoutMs, secrets, agent: _agent, manifest: _manifest, ...rest } = o as Record<string, unknown> & { secrets?: Record<string, string | Secret> };
    const createOpts: SandboxCreateOptions = { ...rest, ...create } as SandboxCreateOptions;
    if (o.agent !== undefined) {
        if (create.envVars && o.envVars) {
            const dup = Object.keys(create.envVars).filter((k) => k in o.envVars!);
            if (dup.length) throw new SandboxError(`Sandbox.create: ${dup.join(", ")} is in both \`envVars\` and \`agent.env\``);
        }
        createOpts.envVars = { ...create.envVars, ...o.envVars };
        if (!Object.keys(createOpts.envVars).length) delete createOpts.envVars;
    }
    if (o.egress !== undefined) {
        if (o.network !== undefined || o.allowInternetAccess !== undefined) {
            throw new SandboxError("Sandbox.create: pass `egress`, or `network` and `allowInternetAccess`, not both");
        }
        delete createOpts.egress;
        Object.assign(createOpts, egressToCreate(o.egress, "Sandbox.create"));
    }
    if (secrets !== undefined) {
        const extra = secretsToAgent(secrets, "Sandbox.create");
        const existing = (agent.secrets ?? {}) as Record<string, unknown>;
        const dup = Object.keys(extra).filter((k) => k in existing);
        if (dup.length) throw new SandboxError(`Sandbox.create: ${dup.join(", ")} is in both \`secrets\` and \`agent.secrets\``);
        agent.secrets = { ...existing, ...extra };
    }
    if (agent.secrets) {
        // A secret given as text in the manifest is `{ value }` in the create body.
        agent.secrets = Object.fromEntries(Object.entries(agent.secrets as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? { value: v } : v]));
    }
    Object.assign(createOpts, { token, apiUrl });
    const conn = connect(o);
    const sandbox = await Sandbox.createBare(createOpts, agent);
    const box = new AgentSandbox(sandbox, conn);
    if (wait !== false) {
        try {
            await box.waitUntilRunning({ timeoutMs: (timeoutMs as number | undefined) ?? 10 * 60_000 });
        } catch (err) {
            await box.kill().catch(() => undefined); // the caller never gets the sandbox
            throw err;
        }
    }
    return box;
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


/** The type of `sbx.agent` on a bare sandbox: any call, at any depth, returns a rejected promise. */
export type NoAgent = ((...args: unknown[]) => Promise<never>) & { readonly [key: string]: NoAgent };

function noAgent(): NoAgent {
    const fail = (): Promise<never> =>
        Promise.reject(
            new UnsupportedError(
                'a bare sandbox (kind "sandbox") has no agent. Create one with ' +
                    "Sandbox.create({ agent }) or Sandbox.create({ manifest }) to use `sbx.agent`.",
            ),
        );
    const make = (): NoAgent =>
        new Proxy(fail, {
            get: (_t, prop) => (typeof prop === "symbol" || prop === "then" ? undefined : make()), // not thenable, no surprises in logs
        }) as unknown as NoAgent;
    return make();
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
