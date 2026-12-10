/**
 * A sandbox created from an agent manifest: a Harness Runtime session with an agent in it.
 *
 * Everything runs through the harness API (`/v2/harness-runtime/sessions/{sessionId}/...`): the sandbox API does not
 * serve a session's sandbox. A bare `Sandbox` has no session operations. `kind` tells the two apart.
 * - `box.exec`, `box.pause` and `box.resume` are the same names as on a bare sandbox, mapped to `box.agent.exec`,
 *   `box.agent.pause` and `box.agent.resume`. `exec` takes a shell string or an argv array, and `cwd`, `timeout`,
 *   `check` and `user`. The harness exec runs as root, so `exec` runs the command as the agent user by default
 *   (`user: "root"` skips that), which keeps files it creates writable by the agent. `env`, `stdin`, callbacks, a PTY
 *   and `exec.start` are refused: use `box.agent.exec` or `box.agent.spawn`.
 * - `commands`, `processes`, `files`, `execStream`, `spawn`, `getInfo`, `isRunning` and `createSnapshot` are refused
 *   with an `UnsupportedError` that names the `box.agent` call to use, when there is one. No request is made.
 * - `kill` (and `delete`) destroys the session, which owns its sandbox.
 *
 * ```ts
 * await using box = await Sandbox.create({ agent });
 * await box.exec("pytest -x", { check: true });          // harness exec
 * await box.agent.run("Fix the failing test");           // harness API
 * await box.agent.checkpoint();                        // harness API
 * ```
 */

import type { ApprovalRequest, Session } from "../harnessRuntime/session.js";
import type { TriggerHandle } from "../harnessRuntime/triggers.js";
import type { Connection } from "./config.js";
import { rejectUnknownOptions } from "./config.js";
import { parseDuration, type ExecCallOptions, type ExecCommand, type ExecResult } from "./exec.js";
import { CommandError, NotFoundError, SandboxError, UnsupportedError, viaHarness } from "./errors.js";
import {
    checkTriggerRequest,
    createTrigger,
    type CronSchedule,
    type TriggerBase,
    type WebhookSchedule,
    type WebhookTriggerResult,
} from "./triggers.js";

/**
 * The agent in an agent session: `box.agent()`. Talks to the agent only, through the harness API. The sandbox
 * calls (`exec`, `files`) stay on the {@link AgentSandbox} and do not wait for a run.
 */
export class AgentHandle {
    private approvalHandler?: AgentRunOptions["onApproval"];

    /** @internal Use `box.agent`. */
    constructor(private readonly session: Session) {}

    /**
     * Sends a prompt and resolves when the turn ends. `onText` streams the answer, `onApproval` answers requests
     * (`req.approve()`, `req.reject(reason)` or `req.defer()`); without it the handler from {@link onApproval} is used.
     */
    run(text: string, options: AgentRunOptions = {}): ReturnType<Session["run"]> {
        const handler = options.onApproval ?? this.approvalHandler;
        const onApproval = handler && ((req: ApprovalRequest) => handler(Object.assign(req, { tool: req.toolName })));
        return viaHarness(() => this.session.run(text, { ...options, onApproval }));
    }

    /** Sets the handler `run` uses for approvals when the call passes none. Resolves the handle, so calls chain. */
    onApproval(handler: AgentRunOptions["onApproval"]): this {
        this.approvalHandler = handler;
        return this;
    }

    /** Approves a request by its id, from any process that can read the session. */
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

    /** Not built: the agent is fixed when the session is created, so it cannot be detached. */
    detach(): never {
        throw new UnsupportedError("agent.detach is not supported: the agent is fixed when the session is created");
    }

    /** Sends a prompt without waiting. Resolves the run id. */
    send(text: string): Promise<string> {
        return viaHarness(() => this.session.send(text));
    }

    /** The live event stream. Reconnects on its own. Leave the loop to disconnect. */
    events(options?: Parameters<Session["events"]>[0]): ReturnType<Session["events"]> {
        return this.session.events(options);
    }

    /** A finished replay of recent events, oldest first: `{ events, truncated }`. Pass `{ from }` to resume after an event id. */
    history(options?: Parameters<Session["history"]>[0]): ReturnType<Session["history"]> {
        return viaHarness(() => this.session.history(options));
    }

    /** Cancels the current turn, or the given run: `acked`, `no_turn` (nothing was running) or `unsupported` (this agent cannot be interrupted). */
    cancel(runId?: string): ReturnType<Session["cancel"]> {
        return viaHarness(() => this.session.cancel(runId));
    }

    /** Answers an approval request by its id, from any process that can read the session. */
    resolveApproval(id: string, outcome: "approve" | "reject" | "defer", reason?: string): Promise<void> {
        return viaHarness(() => this.session.resolveApproval(id, outcome, reason));
    }
}

/** An approval request, with the tool the agent wants to use as `tool` as well as `toolName`. */
export type AgentApproval = ApprovalRequest & { tool?: string };

/** The options of {@link AgentHandle.run}: the harness `run` options, with `onApproval` getting an {@link AgentApproval}. */
export type AgentRunOptions = Omit<NonNullable<Parameters<Session["run"]>[1]>, "onApproval"> & {
    onApproval?: (request: AgentApproval) => void | Promise<void>;
};

/**
 * `box.agent`: the agent's calls (`box.agent.run(...)`, with errors mapped to sandbox errors), then every other
 * harness `Session` call as the harness SDK has it (`checkpoint`, `fork`, `exec`, `files`, `destroy`). Called with
 * no arguments it is the agent handle. Attaching an agent to a sandbox that has none (`box.agent("codex", {
 * model })`) is not built: the agent is chosen at create.
 */
export type AgentAccessor = AgentHandle &
    Omit<Session, keyof AgentHandle> & {
        (): AgentHandle;
        (harness: string, options?: object): never;
    };

function agentAccessor(handle: AgentHandle, session: Session): AgentAccessor {
    const call = (...args: unknown[]): AgentHandle => {
        if (args.length) {
            throw new UnsupportedError(
                "attaching an agent after create is not supported: the harness is fixed when the session is created. " +
                    "Pass `agent` to Sandbox.create instead.",
            );
        }
        return handle;
    };
    return new Proxy(call, {
        get(_t, prop) {
            const owner = Reflect.has(handle, prop) ? handle : session;
            const v = Reflect.get(owner, prop, owner) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(owner) : v;
        },
    }) as unknown as AgentAccessor;
}

/**
 * The user the agent runs as in the harness template (`opencode serve`). The harness exec runs as root, so
 * `box.exec` switches to this user by default. Change it here if a template names its agent user differently.
 */
export const AGENT_USER = "agent";

/** The options of `box.exec` on an agent sandbox: the sandbox exec options the harness can honor, and `user`. */
export type AgentExecOptions = ExecCallOptions & {
    /** Run as this user. Default `"agent"` (the user the agent runs as). `"root"` or `"0"` runs as the harness does, with no wrapper. */
    user?: string;
};

/** `box.exec` on an agent sandbox: the call, and `run` (the same call). */
export interface AgentExec {
    (command: ExecCommand, opts?: AgentExecOptions): Promise<ExecResult>;
    run(command: ExecCommand, opts?: AgentExecOptions): Promise<ExecResult>;
    start(): never;
}

function refused(name: string, instead?: string): UnsupportedError {
    const use = instead ? `use box.agent.${instead}` : "it is not supported on an agent sandbox";
    return new UnsupportedError(`an agent sandbox (kind "session") has no box.${name}: ${use}`);
}

export class AgentSandbox {
    /** Tells this apart from a bare {@link Sandbox}, which has `kind: "sandbox"`. */
    readonly kind = "session" as const;

    /**
     * The harness API: `box.agent.run("Fix the test", { onText })`, `events`, `approve(id)`, and every harness
     * `Session` call (`checkpoint`, `fork`, `pause`, `refresh`, `waitUntilReady`, `destroy`, `exec` with its harness
     * result, `spawn` with live stdin, `files`). Called with no arguments it returns the agent handle.
     */
    readonly agent: AgentAccessor;

    private readonly harnessSession: Session;

    private readonly conn: Connection;

    /** @internal Use `Sandbox.create({ agent })`, `Sandbox.create({ manifest })` or `Sandbox.getSession(id)`. */
    constructor(session: Session, conn: Connection) {
        this.conn = conn;
        this.harnessSession = session;
        this.agent = agentAccessor(new AgentHandle(session), session);
    }

    get sessionId(): string {
        return this.harnessSession.id;
    }

    /** The sandbox every `box.<call>` is made on. A rollback replaces it, so this reads the session each time. */
    get sandboxId(): string {
        const id = this.harnessSession.info.sandboxId;
        if (!id) {
            throw new SandboxError(`session ${this.harnessSession.id} has no sandbox yet: call box.agent.waitUntilReady() first`);
        }
        return id;
    }

    /** Why the session is paused, when it is: `manual`, `idle` and so on. `undefined` while it runs. The session's record, not an API call. */
    get pauseReason(): string | undefined {
        return this.harnessSession.pauseReason;
    }

    /** The raw session status, such as `SESSION_STATUS_READY`. The session's record, not an API call. */
    get status(): string | undefined {
        return this.harnessSession.status;
    }

    /**
     * Runs a command through the harness exec: `await box.exec("pytest -x", { check: true })`. A string runs as
     * `bash -lc <command>`, an array as is. Takes `cwd`, `timeout`, `check` and `user`; the result is the sandbox
     * `ExecResult`.
     *
     * The harness exec runs as root, but the agent runs as the `agent` user and cannot write root's files. So the
     * command runs as `agent` by default (`runuser -u agent -- ...`; live, HOME is then the agent home). Pass `user: "root"`
     * (or `"0"`) to run it as the harness does, or another user name. This assumes the template's agent user is named
     * `agent` ({@link AGENT_USER}).
     */
    get exec(): AgentExec {
        const invoke = (command: ExecCommand, opts: AgentExecOptions = {}) => this.runExec(command, opts);
        const start = (): never => {
            throw new UnsupportedError("an agent sandbox (kind \"session\") has no box.exec.start: use box.agent.spawn");
        };
        return Object.assign(invoke, { run: invoke, start });
    }

    private async runExec(command: ExecCommand, opts: AgentExecOptions): Promise<ExecResult> {
        rejectUnknownOptions(opts, ["cwd", "timeout", "check", "user", "env", "stdin", "onStdout", "onStderr", "keepStdinOpen", "pty"], "exec");
        for (const name of ["env", "stdin", "onStdout", "onStderr", "pty", "keepStdinOpen"] as const) {
            if ((opts as Record<string, unknown>)[name] !== undefined) throw new UnsupportedError(`box.exec: \`${name}\` is not supported on an agent sandbox: use box.agent.exec or box.agent.spawn`);
        }
        const timeoutMs = opts.timeout === undefined ? undefined : parseDuration(opts.timeout, "exec") * 1000;
        const user = opts.user ?? AGENT_USER;
        if (typeof user !== "string" || !user || /\s/.test(user)) throw new SandboxError("box.exec: `user` must be a non-empty name with no spaces");
        const inner = typeof command === "string" ? ["bash", "-lc", command] : command;
        const asRoot = user === "root" || user === "0";
        const argv = asRoot ? inner : ["runuser", "-u", user, "--", ...inner];
        const started = Date.now();
        const r = await viaHarness(() => this.harnessSession.exec(argv, { cwd: opts.cwd, timeoutMs }));
        const result: ExecResult = {
            exitCode: r.exitCode,
            ok: r.exitCode === 0,
            stdout: r.stdout,
            stderr: r.stderr,
            durationMs: r.durationMs ?? Date.now() - started,
        };
        if (opts.check && !result.ok) throw new CommandError(`command exited with code ${result.exitCode}`, result);
        return result;
    }

    /** Refused: use `box.agent.files`. */
    get files(): never {
        throw refused("files", "files");
    }

    /** Refused: not supported on an agent sandbox. */
    get commands(): never {
        throw refused("commands");
    }

    /** Refused: not supported on an agent sandbox. */
    get processes(): never {
        throw refused("processes");
    }

    /** Refused: not supported on an agent sandbox. */
    execStream(..._args: unknown[]): never {
        throw refused("execStream");
    }

    /** Refused: use `box.agent.spawn`. */
    spawn(..._args: unknown[]): never {
        throw refused("spawn", "spawn");
    }

    /** Refused: use `box.agent.refresh()`. */
    getInfo(): never {
        throw refused("getInfo", "refresh()");
    }

    /** Refused: use `box.agent.refresh()` or `box.status`. */
    isRunning(): never {
        throw refused("isRunning", "refresh() or box.status");
    }

    /** Refused: not supported on an agent sandbox. */
    createSnapshot(..._args: unknown[]): never {
        throw refused("createSnapshot");
    }

    /**
     * Runs this session's agent on a schedule or from a webhook. The trigger is bound to this session: each run
     * resumes it, so the agent keeps its files and history. A bound session must be paused when a run fires and
     * is best treated as dedicated to the trigger, because messaging it or any call that resumes it wakes it.
     * Pass `pause: true` to pause the session first (`box.agent.pause()`). Without `pause`, a session that is still awake is for the API to
     * accept or reject. `cron` returns the trigger; `webhook` returns `{ trigger, setup }`, where `setup` holds the
     * URL and the signing secret, which is shown only once. The harness API: the sandbox API has no triggers.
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
        if (pause) await viaHarness(() => this.harnessSession.pause()); // the trigger needs the session paused, not just its sandbox
        return createTrigger(this.conn, { session: this.sessionId }, request);
    }

    /** The trigger bound to this session, or `undefined` when it has none. Same as `Trigger.forSandbox(box)`. */
    async getTrigger(): Promise<TriggerHandle | undefined> {
        return viaHarness(() => this.conn.harness().triggers.forSession(this.sessionId));
    }

    /** Pauses the session: `box.agent.pause()`. */
    async pause(): Promise<void> {
        await viaHarness(() => this.harnessSession.pause());
    }

    /** Resumes the session: `box.agent.resume()`. */
    async resume(): Promise<void> {
        await viaHarness(() => this.harnessSession.resume());
    }

    /**
     * Deletes the agent sandbox for good. It destroys the session, which deletes its sandbox and the config saved
     * for its manifest, and revokes the managed key. Deleting only the sandbox would leave the session and the key behind. Resolves `false` when the
     * session is already gone.
     */
    async kill(): Promise<boolean> {
        try {
            await viaHarness(() => this.harnessSession.destroy());
            return true;
        } catch (err) {
            if (!(err instanceof NotFoundError)) throw err;
            // Already gone. Still remove the saved config, so the managed key is revoked.
            await viaHarness(() => this.harnessSession[Symbol.asyncDispose]());
            return false;
        }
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
