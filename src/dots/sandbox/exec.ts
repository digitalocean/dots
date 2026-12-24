/**
 * Exec in a sandbox: `/v2/sandboxes/{id}/exec`.
 *
 * One request starts the process and streams its output back, so unlike
 * `commands.run` there is no window in which a short command can exit before
 * its output is attached. Prefer `exec.run` for short commands.
 *
 * The start stream cannot go through the generated client: Kiota resolves a
 * response only when its body closes. It reuses the streaming helpers
 * (`prepareRequest`, `openStream`) so it sends the same authenticated request.
 * Stdin writes and resizes are plain JSON calls through the generated client.
 *
 * ```ts
 * const result = await sandbox.exec.run("echo hello; exit 3");
 * console.log(result.stdout, result.exitCode); // "hello\n" 3
 *
 * const session = await sandbox.exec.start(["cat"]);
 * await session.writeStdin("hi\n");
 * await session.closeStdin();
 * console.log((await session.wait()).stdout); // "hi\n"
 * ```
 */

import { HttpMethod, openStream, prepareRequest } from "../streaming/harnessStream.js";
import { ExecRequestBuilderUriTemplate } from "../v2/sandboxes/item/exec/index.js";
import { StreamRequestBuilderUriTemplate } from "../v2/sandboxes/item/exec/item/stream/index.js";
import type { Sandbox_exec_session } from "../models/index.js";
import { rejectUnknownOptions, type Connection } from "./config.js";
import { call, CommandError, errorForStatus, SandboxError, SandboxTimeoutError, toSandboxError } from "./errors.js";
import { readJsonObjects } from "./jsonStream.js";

/** What to run: a shell string (run as `bash -lc <command>`) or an argv array run as is. */
export type ExecCommand = string | string[];

/** The pseudo-terminal for {@link Exec.start}. */
export interface ExecPtyOptions {
    /** Terminal rows, 1 to 1000. */
    rows?: number;
    /** Terminal columns, 1 to 1000. */
    cols?: number;
    /** The `TERM` value, such as `xterm-256color`. */
    term?: string;
}

interface ExecBaseOptions {
    /** Working directory. */
    cwd?: string;
    /** Environment variables for the process. */
    envVars?: Record<string, string>;
    /** Kill the process after this many seconds. Omit or 0 for no timeout. */
    timeoutSeconds?: number;
    /** The first chunk of stdin, sent with the start request. A string is sent as UTF-8. */
    stdin?: string | Uint8Array;
    /** Disconnects the stream. The process may keep running. */
    signal?: AbortSignal;
}

/** Options for {@link Exec.run}. */
export interface ExecRunOptions extends ExecBaseOptions {
    /** Called with each chunk of stdout as it arrives. */
    onStdout?: (text: string) => void;
    /** Called with each chunk of stderr as it arrives. */
    onStderr?: (text: string) => void;
}

/** Options for {@link Exec.start}. */
export interface ExecStartOptions extends ExecBaseOptions {
    /** Keep stdin open for {@link ExecSession.writeStdin}. Defaults to true, except with `background`. */
    keepStdinOpen?: boolean;
    /**
     * Allocate a pseudo-terminal. `true` or `{}` uses the defaults. With a PTY,
     * an empty or omitted command starts the guest's default shell.
     */
    pty?: boolean | ExecPtyOptions;
    /**
     * With a PTY, detach when the stream closes instead of ending the PTY.
     * Reattach with {@link Exec.attach}; end with {@link Exec.kill}.
     */
    keepAlive?: boolean;
    /**
     * Leave the command running when the stream closes. Cannot be combined with
     * `pty`, `keepAlive`, `keepStdinOpen` or `stdin`. List with {@link Exec.list},
     * read with {@link Exec.get}, reattach with {@link Exec.attach}, end with
     * {@link Exec.kill}.
     */
    background?: boolean;
}

/** A background or keep-alive exec returned by {@link Exec.list} / {@link Exec.get}. */
export interface ExecInfo {
    execId: string;
    startedAt?: string;
    argv?: string[];
    workdir?: string;
    state?: "running" | "exited";
    endedAt?: string;
    exitCode?: number;
    timedOut?: boolean;
    pty?: boolean;
    background?: boolean;
}

/** Options for {@link ExecSession.wait}. */
export interface ExecWaitOptions {
    /** Called with each chunk of stdout as it arrives. */
    onStdout?: (text: string) => void;
    /** Called with each chunk of stderr as it arrives. */
    onStderr?: (text: string) => void;
}

/** The outcome of a process that exited. A non-zero `exitCode` is not an error. */
export interface ExecResult {
    exitCode: number;
    /** True when `exitCode` is 0. */
    ok: boolean;
    stdout: string;
    stderr: string;
    /** How long the process ran, in milliseconds. */
    durationMs: number;
    /** A short status for the exit, when the API sends one. */
    status?: string;
    /** Set when the process failed abnormally. */
    error?: string;
}

/**
 * One event of an exec stream. `text` is decoded with a streaming UTF-8
 * decoder, so a character split across chunks is not broken.
 */
export type ExecEvent =
    | { type: "started"; execId: string }
    | { type: "stdout"; data: Uint8Array; text: string }
    | { type: "stderr"; data: Uint8Array; text: string }
    | { type: "truncated"; droppedBytes: number }
    | { type: "exit"; exitCode: number; durationMs: number; status?: string; error?: string; timedOut?: boolean };

/**
 * @internal How long the server may stay silent after the command's timeout
 * before the call gives up. The backend does not always end the stream at the
 * command timeout, so without this the call would wait on the network's own
 * limit. Tests lower `ms`.
 */
export const EXEC_TIMEOUT_GRACE = { ms: 15_000 };

function stalledError(): SandboxTimeoutError {
    return new SandboxTimeoutError(
        "the sandbox sent nothing after the command's timeout, so the call gave up; the command may still be running",
    );
}

/** A deadline that is pushed back on each received chunk. Aborts the request when it fires. */
class Watchdog {
    stalled = false;
    private timer?: ReturnType<typeof setTimeout>;

    constructor(
        private readonly ms: number,
        private readonly controller: AbortController,
    ) {}

    /** Starts or restarts the countdown. */
    reset(): void {
        this.stop();
        this.timer = setTimeout(() => {
            this.stalled = true;
            this.controller.abort(stalledError());
        }, this.ms);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
    }
}

const BASE_KEYS = ["cwd", "envVars", "timeoutSeconds", "stdin", "signal"];
const RUN_KEYS = [...BASE_KEYS, "onStdout", "onStderr"];
const START_KEYS = [...BASE_KEYS, "keepStdinOpen", "pty", "keepAlive", "background"];
const PTY_KEYS = ["rows", "cols", "term"];

/** A duration: seconds, or a string such as `"90s"`, `"10m"` or `"2h"`. */
export type ExecDuration = number | string;

/** Options for calling `sandbox.exec(...)` directly. */
export interface ExecCallOptions extends ExecRunOptions {
    /** Environment variables for the process. The same as `envVars`. */
    env?: Record<string, string>;
    /** Kill the process after this long. The same as `timeoutSeconds`, with duration strings. */
    timeout?: ExecDuration;
    /** Throw a {@link CommandError} when the process exits non-zero. */
    check?: boolean;
}

/**
 * `sandbox.exec`: call it to run a command and wait (`await sandbox.exec("ls")`),
 * or use its methods for more control.
 */
export interface ExecCallable {
    (command: ExecCommand, opts?: ExecCallOptions): Promise<ExecResult>;
    run: Exec["run"];
    start: Exec["start"];
    list: Exec["list"];
    get: Exec["get"];
    attach: Exec["attach"];
    kill: Exec["kill"];
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600 };

/** Converts `90`, `"90"`, `"90s"`, `"10m"` or `"2h"` to whole seconds. */
export function parseDuration(value: ExecDuration, where: string): number {
    if (typeof value === "number") {
        if (!Number.isInteger(value) || value < 0) {
            throw new SandboxError(`${where}: \`timeout\` must be a non-negative whole number of seconds`);
        }
        return value;
    }
    const m = /^(\d+)\s*([smh]?)$/.exec(String(value).trim());
    if (!m) throw new SandboxError(`${where}: \`timeout\` must be seconds or a string such as "90s", "10m" or "2h"`);
    return Number(m[1]) * DURATION_UNITS[m[2] || "s"];
}

/** @internal Builds `sandbox.exec`: a function that also has the {@link Exec} methods. */
export function createExec(conn: Connection, sandboxId: string): ExecCallable {
    const exec = new Exec(conn, sandboxId);
    const invoke = async (command: ExecCommand, opts: ExecCallOptions = {}): Promise<ExecResult> => {
        rejectUnknownOptions(opts, [...RUN_KEYS, "env", "timeout", "check"], "exec");
        const { env, envVars, timeout, check, ...rest } = opts;
        const run: ExecRunOptions = { ...rest };
        if (env && envVars) throw new SandboxError("exec: pass `env` or `envVars`, not both");
        if (env ?? envVars) run.envVars = env ?? envVars;
        if (timeout !== undefined) {
            if (rest.timeoutSeconds !== undefined) throw new SandboxError("exec: pass `timeout` or `timeoutSeconds`, not both");
            run.timeoutSeconds = parseDuration(timeout, "exec");
        }
        const result = await exec.run(command, run);
        if (check && !result.ok) {
            throw new CommandError(`command exited with code ${result.exitCode}`, result);
        }
        return result;
    };
    return Object.assign(invoke, {
        run: exec.run.bind(exec) as Exec["run"],
        start: exec.start.bind(exec) as Exec["start"],
        list: exec.list.bind(exec) as Exec["list"],
        get: exec.get.bind(exec) as Exec["get"],
        attach: exec.attach.bind(exec) as Exec["attach"],
        kill: exec.kill.bind(exec) as Exec["kill"],
    });
}

/** Runs processes in one sandbox and streams their output. */
export class Exec {
    /** @internal */
    constructor(
        private readonly conn: Connection,
        private readonly sandboxId: string,
    ) {}

    /**
     * Runs a command and waits for it to exit. A string runs as
     * `bash -lc <command>`; an array is the argv. A non-zero exit code is
     * returned in the result, not thrown.
     */
    async run(command: ExecCommand, opts: ExecRunOptions = {}): Promise<ExecResult> {
        rejectUnknownOptions(opts, RUN_KEYS, "exec.run");
        const { onStdout, onStderr, ...start } = opts;
        const session = await this.open("exec.run", command, { ...start, keepStdinOpen: false });
        return session.wait({ onStdout, onStderr });
    }

    /**
     * Starts a process for interactive use and returns once its stream is open.
     * With stdin kept open (the default) or a PTY, it also waits for the
     * `started` event, so {@link ExecSession.execId} is set.
     */
    async start(command?: ExecCommand, opts: ExecStartOptions = {}): Promise<ExecSession> {
        rejectUnknownOptions(opts, START_KEYS, "exec.start");
        const keepStdinOpen = opts.background ? false : (opts.keepStdinOpen ?? true);
        return this.open("exec.start", command, { ...opts, keepStdinOpen });
    }

    /** Lists background execs and running keep-alive PTY execs. */
    async list(): Promise<ExecInfo[]> {
        const res = await call(() =>
            this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).exec.get(),
        );
        return (res?.execs ?? []).map(toExecInfo);
    }

    /** Returns one background or keep-alive exec by ID. */
    async get(execId: string): Promise<ExecInfo> {
        if (!execId?.trim()) throw new SandboxError("exec.get: `execId` is required");
        const res = await call(() =>
            this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).exec.byExec_id(execId).get(),
        );
        if (!res?.execId) throw new SandboxError("the API response did not include the exec id");
        return toExecInfo(res);
    }

    /**
     * Attaches to a background or keep-alive exec and streams its events.
     * For a background exec, retained output is replayed first.
     */
    async attach(execId: string, opts: { signal?: AbortSignal } = {}): Promise<ExecSession> {
        if (!execId?.trim()) throw new SandboxError("exec.attach: `execId` is required");
        const controller = new AbortController();
        const outer = opts.signal;
        const onAbort = () => controller.abort(outer?.reason);
        if (outer?.aborted) controller.abort(outer.reason);
        else outer?.addEventListener("abort", onAbort, { once: true });
        const transport = { ...this.conn.transport, signal: controller.signal };
        let stream: ReadableStream<Uint8Array>;
        try {
            const request = await prepareRequest(
                HttpMethod.GET,
                StreamRequestBuilderUriTemplate,
                { sandbox_id: this.sandboxId, exec_id: execId },
                {},
                transport,
                { Accept: "application/json" },
            );
            const response = await openStream(request, { method: "GET" }, transport);
            stream = response.body!;
        } catch (err) {
            outer?.removeEventListener("abort", onAbort);
            throw toSandboxError(err);
        }
        const session = new ExecSession(
            this.conn,
            this.sandboxId,
            stream,
            controller,
            () => {
                outer?.removeEventListener("abort", onAbort);
            },
        );
        session.execId = execId;
        return session;
    }

    /** Sends SIGKILL to a background or keep-alive exec. */
    async kill(execId: string): Promise<void> {
        if (!execId?.trim()) throw new SandboxError("exec.kill: `execId` is required");
        await call(() =>
            this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).exec.byExec_id(execId).kill.post(),
        );
    }

    private async open(where: string, command: ExecCommand | undefined, opts: ExecStartOptions): Promise<ExecSession> {
        const body = buildStartBody(where, command, opts);
        const waitStarted =
            body.keep_stdin_open === true ||
            body.pty !== undefined ||
            body.background === true ||
            body.keep_alive === true;

        const controller = new AbortController();
        const outer = opts.signal;
        const onAbort = () => controller.abort(outer?.reason);
        if (outer?.aborted) controller.abort(outer.reason);
        else outer?.addEventListener("abort", onAbort, { once: true });
        const transport = { ...this.conn.transport, signal: controller.signal };
        // With a command timeout, allow it plus a grace for the server to answer, and for each later gap.
        const timeoutSeconds = opts.timeoutSeconds;
        const watchdog = timeoutSeconds
            ? new Watchdog(timeoutSeconds * 1000 + EXEC_TIMEOUT_GRACE.ms, controller)
            : undefined;
        watchdog?.reset();

        let stream: ReadableStream<Uint8Array>;
        try {
            const request = await prepareRequest(
                HttpMethod.POST,
                ExecRequestBuilderUriTemplate,
                { sandbox_id: this.sandboxId },
                {},
                transport,
                { Accept: "application/json", "Content-Type": "application/json" },
            );
            const response = await openStream(request, { method: "POST", body: JSON.stringify(body) }, transport);
            const type = (response.headers.get("content-type") ?? "").toLowerCase();
            if (type && !type.includes("json")) {
                const text = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
                throw errorForStatus(
                    response.status,
                    `unexpected ${type.split(";")[0]} response (HTTP ${response.status}) from POST ${request.url}${text ? `: ${text}` : ""}`,
                    undefined,
                    response.headers.get("x-request-id") ?? undefined,
                );
            }
            stream = response.body!;
        } catch (err) {
            outer?.removeEventListener("abort", onAbort);
            watchdog?.stop();
            throw watchdog?.stalled ? stalledError() : toSandboxError(err);
        }

        const session = new ExecSession(
            this.conn,
            this.sandboxId,
            stream,
            controller,
            () => {
                outer?.removeEventListener("abort", onAbort);
                watchdog?.stop();
            },
            watchdog,
        );
        if (waitStarted) await session.readUntilStarted();
        return session;
    }
}

function toExecInfo(raw: Sandbox_exec_session): ExecInfo {
    const exitCode = raw.exitCode;
    return {
        execId: String(raw.execId ?? ""),
        startedAt: raw.startedAt?.toISOString?.() ?? (raw.startedAt as unknown as string | undefined),
        argv: raw.argv ?? undefined,
        workdir: raw.workdir ?? undefined,
        state: (raw.state as ExecInfo["state"]) ?? undefined,
        endedAt: raw.endedAt?.toISOString?.() ?? (raw.endedAt as unknown as string | undefined),
        exitCode: exitCode === null || exitCode === undefined ? undefined : Number(exitCode),
        timedOut: raw.timedOut ?? undefined,
        pty: raw.pty ?? undefined,
        background: raw.background ?? undefined,
    };
}

/**
 * A process started by {@link Exec.start}: read its events, write its stdin,
 * resize its terminal. The stream has a single consumer: use either
 * {@link events} or {@link wait}, once.
 */
export class ExecSession implements AsyncIterable<ExecEvent> {
    /** Set once the `started` event arrives: with stdin kept open or a PTY. */
    execId?: string;

    private readonly source: AsyncGenerator<ExecEvent>;
    private readonly early: ExecEvent[] = [];
    private consumed = false;
    private startedRead?: Promise<void>;
    private offset = 0;
    private writes: Promise<unknown> = Promise.resolve();

    /** @internal */
    constructor(
        private readonly conn: Connection,
        private readonly sandboxId: string,
        body: ReadableStream<Uint8Array>,
        private readonly controller: AbortController,
        private readonly cleanup: () => void,
        private readonly watchdog?: Watchdog,
    ) {
        this.source = toEvents(readJsonObjects(body, controller.signal, () => watchdog?.reset()));
    }

    /**
     * @internal Reads events until `started`, keeping them all for the consumer.
     * Idempotent: later and concurrent calls share the first call's result.
     */
    readUntilStarted(): Promise<void> {
        this.startedRead ??= this.readEarly();
        return this.startedRead;
    }

    private async readEarly(): Promise<void> {
        try {
            for (;;) {
                const next = await this.source.next();
                if (next.done) {
                    if (this.watchdog?.stalled) throw stalledError();
                    return;
                }
                this.early.push(next.value);
                if (next.value.type === "started") {
                    this.execId = next.value.execId;
                    return;
                }
                if (next.value.type === "exit") return;
            }
        } catch (err) {
            this.close();
            throw toSandboxError(err);
        }
    }

    /**
     * The process's events as they happen: `started` (when stdin is kept open
     * or a PTY is used), `stdout`, `stderr` and a final `exit`. Keepalives are
     * dropped. Leave the loop or call {@link close} to disconnect.
     */
    async *events(): AsyncGenerator<ExecEvent> {
        if (this.consumed) throw new SandboxError("exec: the session's events can only be read once");
        this.consumed = true;
        let exited = false;
        try {
            while (this.early.length) {
                const event = this.early.shift()!;
                yield event;
                if (event.type === "exit") exited = true;
            }
            if (!exited) {
                for await (const event of this.source) {
                    yield event;
                    if (event.type === "exit") {
                        exited = true;
                        break;
                    }
                }
            }
            if (!exited && this.watchdog?.stalled) throw stalledError();
            if (!exited && !this.controller.signal.aborted) {
                throw new SandboxError("the exec stream ended before the process exited; its outcome is unknown");
            }
        } catch (err) {
            throw toSandboxError(err);
        } finally {
            this.cleanup();
            if (!exited) this.controller.abort();
        }
    }

    [Symbol.asyncIterator](): AsyncGenerator<ExecEvent> {
        return this.events();
    }

    /** Waits for the process to exit and returns its output and exit code. */
    async wait(opts: ExecWaitOptions = {}): Promise<ExecResult> {
        let stdout = "";
        let stderr = "";
        for await (const event of this.events()) {
            if (event.type === "stdout") {
                stdout += event.text;
                if (event.text) opts.onStdout?.(event.text);
            } else if (event.type === "stderr") {
                stderr += event.text;
                if (event.text) opts.onStderr?.(event.text);
            } else if (event.type === "exit") {
                return {
                    exitCode: event.exitCode,
                    ok: event.exitCode === 0,
                    stdout,
                    stderr,
                    durationMs: event.durationMs,
                    status: event.status,
                    error: event.error,
                };
            }
        }
        throw new SandboxError("stopped waiting for the exec before the process exited");
    }

    /**
     * Writes to the process's stdin. Pass `eof: true` to close stdin after
     * writing. Concurrent writes are sent one at a time, in call order.
     */
    async writeStdin(data: string | Uint8Array, opts: { eof?: boolean } = {}): Promise<void> {
        rejectUnknownOptions(opts, ["eof"], "exec.writeStdin");
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        await this.send(bytes, opts.eof);
    }

    /** Closes the process's stdin. */
    async closeStdin(): Promise<void> {
        await this.send(undefined, true);
    }

    /** Resizes the PTY. `rows` and `cols` are 1 to 1000. */
    async resize(rows: number, cols: number): Promise<void> {
        checkSize("exec.resize: `rows`", rows);
        checkSize("exec.resize: `cols`", cols);
        const execId = this.requireExecId("resize");
        await call(() => this.item(execId).resize.post({ rows, cols }));
    }

    /** Disconnects the stream. The process may keep running. */
    close(): void {
        this.cleanup();
        this.controller.abort();
    }

    private item(execId: string) {
        return this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).exec.byExec_id(execId);
    }

    private requireExecId(what: string): string {
        if (!this.execId) {
            throw new SandboxError(
                `exec.${what}: the session has no exec id; start it with keepStdinOpen or pty`,
            );
        }
        return this.execId;
    }

    private send(bytes: Uint8Array | undefined, eof: boolean | undefined): Promise<void> {
        const execId = this.requireExecId(eof && !bytes ? "closeStdin" : "writeStdin");
        const run = async () => {
            const data =
                bytes && bytes.byteLength
                    ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
                    : undefined;
            const res = await call(() =>
                this.item(execId).stdin.post({ data, offset: String(this.offset), eof: eof || undefined }),
            );
            const accepted = Number(res?.offset ?? this.offset + (bytes?.byteLength ?? 0));
            if (Number.isFinite(accepted)) this.offset = accepted;
        };
        const next = this.writes.then(run, run);
        this.writes = next.catch(() => undefined);
        return next;
    }
}

function checkSize(what: string, n: unknown): void {
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 1000) {
        throw new SandboxError(`${what} must be an integer from 1 to 1000`);
    }
}

function toBase64(data: string | Uint8Array): string {
    return Buffer.from(typeof data === "string" ? new TextEncoder().encode(data) : data).toString("base64");
}

/** Validates the options and builds the snake_case start body. */
function buildStartBody(where: string, command: ExecCommand | undefined, opts: ExecStartOptions): Record<string, unknown> {
    const pty = opts.pty === true ? {} : opts.pty === false ? undefined : opts.pty;
    let argv: string[] | undefined;
    if (typeof command === "string") {
        if (command.trim()) argv = ["bash", "-lc", command];
    } else if (Array.isArray(command)) {
        if (command.some((a) => typeof a !== "string")) throw new SandboxError(`${where}: argv must be strings`);
        if (command.length) argv = [...command];
    } else if (command !== undefined && command !== null) {
        throw new SandboxError(`${where}: \`command\` must be a string or an argv array`);
    }
    if (argv && !argv[0]?.trim()) throw new SandboxError(`${where}: argv[0] must not be empty`);
    if (!argv && !pty) throw new SandboxError(`${where}: \`command\` is required`);

    if (opts.envVars) {
        for (const key of Object.keys(opts.envVars)) {
            if (!key.trim()) throw new SandboxError(`${where}: environment variable names must not be empty`);
        }
    }
    const t = opts.timeoutSeconds;
    if (t !== undefined && (!Number.isInteger(t) || t < 0)) {
        throw new SandboxError(`${where}: \`timeoutSeconds\` must be a non-negative integer`);
    }
    if (opts.background) {
        if (pty || opts.keepAlive || opts.keepStdinOpen || (opts.stdin !== undefined && opts.stdin !== null)) {
            throw new SandboxError(
                `${where}: background cannot be combined with pty, keepAlive, keepStdinOpen or stdin`,
            );
        }
    }
    if (opts.keepAlive && !pty) {
        throw new SandboxError(`${where}: keepAlive requires a PTY`);
    }
    if (pty) {
        if (typeof pty !== "object") throw new SandboxError(`${where}: \`pty\` must be true or an object`);
        rejectUnknownOptions(pty, PTY_KEYS, `${where}: pty`);
        if (pty.rows !== undefined) checkSize(`${where}: \`pty.rows\``, pty.rows);
        if (pty.cols !== undefined) checkSize(`${where}: \`pty.cols\``, pty.cols);
    }

    const body: Record<string, unknown> = {};
    if (argv) body.argv = argv;
    if (opts.cwd) body.workdir = opts.cwd;
    if (opts.envVars && Object.keys(opts.envVars).length) body.env_vars = { ...opts.envVars };
    if (t !== undefined) body.timeout_seconds = String(t);
    if (opts.keepStdinOpen) body.keep_stdin_open = true;
    if (opts.keepAlive) body.keep_alive = true;
    if (opts.background) body.background = true;
    if (pty) {
        const p: Record<string, unknown> = {};
        if (pty.rows !== undefined) p.rows = pty.rows;
        if (pty.cols !== undefined) p.cols = pty.cols;
        if (pty.term) p.term = pty.term;
        body.pty = p;
    }
    if (opts.stdin !== undefined && opts.stdin !== null) {
        if (typeof opts.stdin !== "string" && !(opts.stdin instanceof Uint8Array)) {
            throw new SandboxError(`${where}: \`stdin\` must be a string or a Uint8Array`);
        }
        body.stdin = toBase64(opts.stdin);
    }
    return body;
}

/** The wire shape of one stream envelope. Protobuf JSON omits zero values. */
interface RawEnvelope {
    error?: { http_code?: number | string; message?: string };
    result?: {
        started?: { exec_id?: string };
        stdout?: string;
        stderr?: string;
        truncated?: { dropped_bytes?: string | number };
        exit?: {
            exit_code?: number;
            duration_ms?: string | number;
            status?: string;
            error?: string;
            timed_out?: boolean;
        };
    };
}

/** Decodes `{result}` / `{error}` envelopes into events. Keepalives and unknown events are dropped. */
async function* toEvents(objects: AsyncGenerator<unknown>): AsyncGenerator<ExecEvent> {
    const out = new TextDecoder();
    const err = new TextDecoder();
    for await (const raw of objects as AsyncGenerator<RawEnvelope | undefined>) {
        if (raw?.error) {
            const e = raw.error;
            throw new SandboxError(e.message ?? "the exec stream failed", Number(e.http_code ?? 0));
        }
        const r = raw?.result;
        if (!r) continue;
        if (r.started) {
            yield { type: "started", execId: String(r.started.exec_id ?? "") };
        } else if (typeof r.stdout === "string" && r.stdout !== "") {
            const data = new Uint8Array(Buffer.from(r.stdout, "base64"));
            yield { type: "stdout", data, text: out.decode(data, { stream: true }) };
        } else if (typeof r.stderr === "string" && r.stderr !== "") {
            const data = new Uint8Array(Buffer.from(r.stderr, "base64"));
            yield { type: "stderr", data, text: err.decode(data, { stream: true }) };
        } else if (r.truncated) {
            yield { type: "truncated", droppedBytes: Number(r.truncated.dropped_bytes ?? 0) };
        } else if (r.exit) {
            const tailOut = out.decode();
            const tailErr = err.decode();
            if (tailOut) yield { type: "stdout", data: new Uint8Array(), text: tailOut };
            if (tailErr) yield { type: "stderr", data: new Uint8Array(), text: tailErr };
            yield {
                type: "exit",
                exitCode: Number(r.exit.exit_code ?? 0),
                durationMs: Number(r.exit.duration_ms ?? 0),
                status: r.exit.status || undefined,
                error: r.exit.error || undefined,
                timedOut: r.exit.timed_out || undefined,
            };
        }
    }
}
