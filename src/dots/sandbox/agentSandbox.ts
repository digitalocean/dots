/**
 * A sandbox created with an agent: an ordinary sandbox that also runs a managed coding agent.
 *
 * The sandbox calls are the bare sandbox's (`/v2/sandboxes/{id}/...`): `exec`, `files`, `commands`, `processes`,
 * `execStream`, `spawn`, `pause`, `resume`, `createSnapshot`, `rollback`, `fork`, `getInfo`, `isRunning`, `expose`
 * and `kill`. The agent calls are `box.agent` (`/v2/sandboxes/{id}/agent/...`): `run`, `send`, `events`, `history`,
 * `cancel`, `approve`, `reject` and `defer`. The sandbox id is also the agent session id (`box.sessionId`).
 * `kind` tells the two apart from a bare `Sandbox`, which has no agent.
 *
 * Triggers, saved agent configs and hosted-agent templates stay on the Harness API. `Sandbox.get()`, `Sandbox.connect()` and `Sandbox.list()` return an `AgentSandbox` for a sandbox that has an agent, built from the record: no extra request. `info.agent` describes the agent (never its secrets).
 *
 * ```ts
 * await using box = await Sandbox.create({ agent: { harness: "claude-code" }, template: "coding-claude-code" });
 * await box.exec("pytest -x", { check: true });          // sandbox API
 * await box.agent.run("Fix the failing test");           // agent routes
 * ```
 */

import { Hitl_outcomeObject, Resolution_sourceObject, type Hitl_outcome } from "../models/index.js";
import { followRun, type ApprovalRequest, type CancelOutcome, type RunDriver, type RunOptions, type RunResult } from "../harnessRuntime/session.js";
import {
    collectSessionEvents,
    streamSessionEvents,
    type SessionEvent,
    type SessionEventReplay,
    type SessionEventStreamOptions,
} from "../streaming/sessionEvents.js";
import type { TriggerHandle } from "../harnessRuntime/triggers.js";
import type { Connection, IdempotentCallOptions } from "./config.js";
import type { Commands, Command, CommandStartOptions } from "./commands.js";
import type { ExecCallable, ExecCallOptions, ExecCommand, ExecResult } from "./exec.js";
import { call, ConflictError, required, toSandboxError, UnsupportedError, viaHarness } from "./errors.js";
import type { Files } from "./files.js";
import type { ExposeOptions, PreviewUrl } from "./ingress.js";
import type { ForkResult, Sandbox, WaitOptions } from "./sandbox.js";
import type { GetMetricsOptions, Metric } from "./metrics.js";
import type { Snapshot, SnapshotCreateOptions } from "./snapshots.js";
import type { ShellOptions } from "./shell.js";
import type { ExecStream } from "./spec.js";
import type { SandboxInfo, SandboxState } from "./types.js";
import {
    checkTriggerRequest,
    createTrigger,
    type CronSchedule,
    type TriggerBase,
    type WebhookSchedule,
    type WebhookTriggerResult,
} from "./triggers.js";

/** The options of {@link AgentHandle.events}: the session stream options, minus what the handle fixes. */
export type AgentEventsOptions = Omit<Partial<SessionEventStreamOptions>, "sessionId" | "replayOnly" | "sandboxAgent">;

/** Runs a stream and rethrows its failure as a sandbox error. */
async function* mapStreamErrors<T>(stream: AsyncGenerator<T>): AsyncGenerator<T> {
    try {
        yield* stream;
    } catch (err) {
        throw toSandboxError(err);
    }
}

/**
 * The agent of an agent sandbox: `box.agent()`. It talks to `/v2/sandboxes/{id}/agent/...` only. The sandbox calls
 * (`exec`, `files`) stay on the {@link AgentSandbox} and do not wait for a run.
 */
export class AgentHandle {
    private approvalHandler?: AgentRunOptions["onApproval"];

    /** @internal Use `box.agent`. */
    constructor(
        private readonly conn: Connection,
        private readonly sandboxId: string,
    ) {}

    private get route() {
        return this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).agent;
    }

    /**
     * Sends a prompt and resolves when the turn ends. `onText` streams the answer, `onApproval` answers requests
     * (`req.approve()`, `req.reject(reason)` or `req.defer()`); without it the handler from {@link onApproval} is used.
     */
    run(text: string, options: AgentRunOptions = {}): Promise<RunResult> {
        const handler = options.onApproval ?? this.approvalHandler;
        const onApproval = handler && ((req: ApprovalRequest) => handler(Object.assign(req, { tool: req.toolName })));
        const driver: RunDriver = {
            id: this.sandboxId,
            events: (o) => this.events(o),
            send: (t) => this.send(t),
            resolveApproval: (id, outcome, reason) => this.resolveApproval(id, outcome, reason),
        };
        return viaHarness(() => followRun(driver, text, { ...options, onApproval }));
    }

    /** Sets the handler `run` uses for approvals when the call passes none. Resolves the handle, so calls chain. */
    onApproval(handler: AgentRunOptions["onApproval"]): this {
        this.approvalHandler = handler;
        return this;
    }

    /** Approves a request by its id, from any process that can read the sandbox. */
    approve(requestId: string, reason?: string): Promise<void> {
        return this.resolveApproval(requestId, "approve", reason);
    }

    /** Rejects a request by its id. */
    reject(requestId: string, reason?: string): Promise<void> {
        return this.resolveApproval(requestId, "reject", reason);
    }

    /** Leaves a request for a person: it stays pending. */
    defer(requestId: string, reason?: string): Promise<void> {
        return this.resolveApproval(requestId, "defer", reason);
    }

    /** Not built: the agent is fixed when the sandbox is created, so it cannot be detached. */
    detach(): never {
        throw new UnsupportedError("agent.detach is not supported: the agent is fixed when the sandbox is created");
    }

    /** Sends a prompt without waiting. Resolves the run id. */
    async send(text: string): Promise<string> {
        const res = await call(() => this.route.runs.post({ text }));
        return required(res?.runId, "the run id");
    }

    /**
     * The live event stream (`GET agent/events`). Reconnects on its own and resumes after the last event your loop
     * body finished. Delivery is at-least-once: an event id seen before is dropped. Leave the loop to disconnect.
     */
    events(options: AgentEventsOptions = {}): AsyncGenerator<SessionEvent> {
        return mapStreamErrors(streamSessionEvents({ ...this.conn.transport, ...options, sessionId: this.sandboxId, sandboxAgent: true }));
    }

    /** A finished replay of recent events, oldest first: `{ events, truncated }`. Pass `{ from }` to resume after an event id. */
    async history(options: { from?: string } = {}): Promise<SessionEventReplay> {
        return call(() => collectSessionEvents({ ...this.conn.transport, sessionId: this.sandboxId, sandboxAgent: true, replayFrom: options.from }));
    }

    /** Cancels the current turn, or the given run: `acked`, `no_turn` (nothing was running) or `unsupported` (this agent cannot be interrupted). */
    async cancel(runId?: string): Promise<CancelOutcome> {
        try {
            const res = await call(() => this.route.cancel.post({ runId }));
            return res?.outcome ?? "acked"; // a 200 means the cancel was delivered
        } catch (err) {
            if (err instanceof ConflictError) return "no_turn"; // nothing to cancel is not a failure
            throw err;
        }
    }

    /** Answers an approval request by its id, from any process that can read the sandbox. */
    async resolveApproval(id: string, outcome: "approve" | "reject" | "defer", reason?: string): Promise<void> {
        const outcomes: Record<typeof outcome, Hitl_outcome> = {
            approve: Hitl_outcomeObject.HITL_OUTCOME_APPROVE,
            reject: Hitl_outcomeObject.HITL_OUTCOME_REJECT,
            defer: Hitl_outcomeObject.HITL_OUTCOME_DEFER,
        };
        // The generated serializer always writes `source`, and the server keeps an explicit UNSPECIFIED as is.
        await call(() =>
            this.route.approvals.byRequest_id(id).post({
                outcome: outcomes[outcome],
                reason,
                source: Resolution_sourceObject.RESOLUTION_SOURCE_OUT_OF_BAND,
            }),
        );
    }
}

/** An approval request, with the tool the agent wants to use as `tool` as well as `toolName`. */
export type AgentApproval = ApprovalRequest & { tool?: string };

/** The options of {@link AgentHandle.run}: the session `run` options, with `onApproval` getting an {@link AgentApproval}. */
export type AgentRunOptions = Omit<RunOptions, "onApproval"> & {
    onApproval?: (request: AgentApproval) => void | Promise<void>;
};

/**
 * `box.agent`: the agent's calls (`box.agent.run(...)`, with errors mapped to sandbox errors). Called with no
 * arguments it is the agent handle. Attaching an agent to a sandbox that has none (`box.agent("codex", { model })`)
 * is not built: the agent is chosen at create.
 */
export type AgentAccessor = AgentHandle & {
    (): AgentHandle;
    (harness: string, options?: object): never;
};

function agentAccessor(handle: AgentHandle): AgentAccessor {
    const call = (...args: unknown[]): AgentHandle => {
        if (args.length) {
            throw new UnsupportedError(
                "attaching an agent after create is not supported: the agent is fixed when the sandbox is created. " +
                    "Pass `agent` to Sandbox.create instead.",
            );
        }
        return handle;
    };
    return new Proxy(call, {
        get(_t, prop) {
            const v = Reflect.get(handle, prop, handle) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(handle) : v;
        },
    }) as unknown as AgentAccessor;
}

/** The outcome of one fork of an agent sandbox: the new agent sandbox, or why it did not start. */
export interface AgentForkResult extends Omit<ForkResult, "sandbox"> {
    sandbox?: AgentSandbox;
}

export class AgentSandbox {
    /** Tells this apart from a bare {@link Sandbox}, which has `kind: "sandbox"`. */
    readonly kind = "session" as const;

    /**
     * The agent: `box.agent.run("Fix the test", { onText })`, `events`, `history`, `approve(id)`, `cancel`. Called
     * with no arguments it returns the agent handle.
     */
    readonly agent: AgentAccessor;

    private readonly conn: Connection;

    /** @internal Use `Sandbox.create({ agent })`, `Sandbox.create({ manifest })` or `Sandbox.get(id)`. */
    constructor(
        private readonly sandbox: Sandbox,
        conn: Connection,
    ) {
        this.conn = conn;
        this.agent = agentAccessor(new AgentHandle(conn, sandbox.sandboxId));
    }

    /** The agent session id. It is the sandbox id. */
    get sessionId(): string {
        return this.sandbox.sandboxId;
    }

    get sandboxId(): string {
        return this.sandbox.sandboxId;
    }

    /** The record as last returned by the API. Call {@link getInfo} to refresh it. */
    get info(): SandboxInfo {
        return this.sandbox.info;
    }

    get state(): SandboxState {
        return this.sandbox.state;
    }

    get template(): string {
        return this.sandbox.template;
    }

    /** The sandbox state, such as `SANDBOX_STATE_RUNNING`. The record as last read, not an API call. */
    get status(): SandboxState {
        return this.sandbox.state;
    }

    /** Runs a command in the sandbox, as a bare sandbox does: `await box.exec("pytest -x", { check: true })`. */
    get exec(): ExecCallable {
        return this.sandbox.exec;
    }

    /** Read, write, list and manage the files in the sandbox. */
    get files(): Files {
        return this.sandbox.files;
    }

    /** Start, list and stream the commands running in the sandbox. */
    get commands(): Commands {
        return this.sandbox.commands;
    }

    /** The background commands: `box.processes.list()`. */
    get processes(): Commands {
        return this.sandbox.processes;
    }

    /** Runs a command and streams its output as it arrives: `for await (const c of box.execStream("npm ci")) ...`. */
    execStream(command: ExecCommand, opts: Omit<ExecCallOptions, "onStdout" | "onStderr"> = {}): ExecStream<ExecResult> {
        return this.sandbox.execStream(command, opts);
    }

    /** Starts a command in the background and returns while it runs: `proc.wait()` or `proc.kill()`. */
    spawn(command: string, opts: CommandStartOptions = {}): Promise<Command> {
        return this.sandbox.spawn(command, opts);
    }

    /** Reads the sandbox again. */
    getInfo(): Promise<SandboxInfo> {
        return this.sandbox.getInfo();
    }

    /** True when the sandbox is running right now. Reads the API. */
    isRunning(): Promise<boolean> {
        return this.sandbox.isRunning();
    }

    /** Polls until the sandbox is running. Raises if it is paused or the wait runs out. */
    async waitUntilRunning(opts: WaitOptions = {}): Promise<this> {
        await this.sandbox.waitUntilRunning(opts);
        return this;
    }

    /** Starts a snapshot of the sandbox. A snapshot of an agent sandbox is for {@link rollback}: it cannot be restored into a new sandbox. */
    createSnapshot(opts: SnapshotCreateOptions = {}): Promise<Snapshot> {
        return this.sandbox.createSnapshot(opts);
    }

    /** Restores the sandbox to one of its own `COMPLETE` snapshots. It keeps its id. See `Sandbox.rollback`. */
    rollback(snapshotId: string, opts: IdempotentCallOptions = {}): Promise<SandboxInfo> {
        return this.sandbox.rollback(snapshotId, opts);
    }

    /** Starts `count` new sandboxes from the current state of this one. See `Sandbox.fork`. */
    async fork(count = 1, opts: IdempotentCallOptions = {}): Promise<AgentForkResult[]> {
        const forks = await this.sandbox.fork(count, opts);
        return forks.map((f) => ({ ...f, sandbox: f.sandbox && new AgentSandbox(f.sandbox, this.conn) }));
    }

    /** The HTTPS preview URL of one of the sandbox's ingress ports. See `Sandbox.expose`. */
    expose(port: number, opts: ExposeOptions = {}): Promise<PreviewUrl> {
        return this.sandbox.expose(port, opts);
    }

    /** Host metrics for the sandbox. See `Sandbox.getMetrics`. */
    getMetrics(opts: GetMetricsOptions): Promise<Metric[]> {
        return this.sandbox.getMetrics(opts);
    }

    /** Opens an interactive shell in the sandbox on your terminal and returns its exit code. */
    shell(opts: ShellOptions = {}): Promise<number> {
        return this.sandbox.shell(opts);
    }

    /**
     * Runs this sandbox's agent on a schedule or from a webhook. The trigger is bound to this sandbox's session
     * (the same id): each run resumes it, so the agent keeps its files and history. A bound session must be paused when a run fires and
     * is best treated as dedicated to the trigger, because messaging it or any call that resumes it wakes it.
     * Pass `pause: true` to pause the sandbox first. Without `pause`, a sandbox that is still awake is for the API to
     * accept or reject. `cron` returns the trigger; `webhook` returns `{ trigger, setup }`, where `setup` holds the
     * URL and the signing secret, which is shown only once. The Harness API, in region mem1 (`https://api-mem1.digitalocean.com`) unless a custom API URL is set: the sandbox API has no triggers.
     *
     * ```ts
     * const t = await box.trigger({ name: "docs-sync", prompt: "Sync the docs", cron: "0 * * * *", pause: true });
     * ```
     */
    async trigger(opts: TriggerBase & CronSchedule & { pause?: boolean }): Promise<TriggerHandle>;
    async trigger(opts: TriggerBase & WebhookSchedule & { pause?: boolean }): Promise<WebhookTriggerResult>;
    async trigger(opts: (TriggerBase & (CronSchedule | WebhookSchedule)) & { pause?: boolean }): Promise<TriggerHandle | WebhookTriggerResult> {
        checkTriggerRequest(opts, ["pause"], "box.trigger");
        const { pause, ...request } = opts;
        if (pause) await this.pause();
        return createTrigger(this.conn, { session: this.sessionId }, request);
    }

    /** The trigger bound to this session, or `undefined` when it has none. Same as `Trigger.forSandbox(box)`. */
    async getTrigger(): Promise<TriggerHandle | undefined> {
        return viaHarness(() => this.conn.harness().triggers.forSession(this.sessionId));
    }

    /** Pauses the sandbox. Resume it to use it again. */
    async pause(): Promise<SandboxInfo> {
        return this.sandbox.pause();
    }

    /** Resumes a paused sandbox. */
    async resume(): Promise<SandboxInfo> {
        return this.sandbox.resume();
    }

    /** Updates mutable settings on a running or paused durable sandbox. */
    async update(opts: { maxTimeoutSeconds?: number }): Promise<SandboxInfo> {
        return this.sandbox.update(opts);
    }

    /** Deletes the agent sandbox for good. Resolves `false` when it is already gone. */
    async kill(): Promise<boolean> {
        return this.sandbox.kill();
    }

    /**
     * The same as {@link kill}. `purgeHistory` is refused: no API purges a session's records yet.
     */
    async delete(opts: { purgeHistory?: boolean } = {}): Promise<boolean> {
        if (opts.purgeHistory) throw new UnsupportedError("box.delete: `purgeHistory` is not supported: no API purges a session's records yet");
        return this.kill();
    }

    /** `await using box = await Sandbox.create({ agent })` calls {@link kill} at the end of the scope. */
    async [Symbol.asyncDispose](): Promise<void> {
        await this.kill();
    }
}
