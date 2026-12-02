/**
 * Interactive shell: wires the local terminal to a PTY in the sandbox.
 *
 * Hand-written; `make generate` does not touch this file.
 */

import type { ExecCallable } from "./exec.js";
import { SandboxError } from "./errors.js";

/** Options for {@link Sandbox.shell}. */
export interface ShellOptions {
    /** Command to run. Omit or leave empty for the guest's default shell. */
    argv?: string[];
    /** Working directory. */
    cwd?: string;
    /** Environment variables for the shell. */
    envVars?: Record<string, string>;
    /** Kill the shell after this many seconds. Omit or 0 for no timeout. */
    timeoutSeconds?: number;
    /** Initial terminal rows. Defaults to the local terminal, else 24. */
    rows?: number;
    /** Initial terminal columns. Defaults to the local terminal, else 80. */
    cols?: number;
    /** The `TERM` value. Defaults to `$TERM`, else `xterm-256color`. */
    term?: string;
}

/** @internal The slice of `process.stdin` the bridge uses. Tests pass fakes. */
export interface ShellInput {
    isTTY?: boolean;
    setRawMode?(mode: boolean): unknown;
    resume(): unknown;
    pause(): unknown;
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    on(event: "end", listener: () => void): unknown;
    off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    off(event: "end", listener: () => void): unknown;
}

/** @internal The slice of `process.stdout` the bridge uses. */
export interface ShellOutput {
    rows?: number;
    columns?: number;
    write(data: Uint8Array | string): unknown;
    on(event: "resize", listener: () => void): unknown;
    off(event: "resize", listener: () => void): unknown;
}

/**
 * Attach the local terminal to a PTY in the sandbox until the process exits,
 * and return its exit code. Needs a TTY on stdin.
 */
export async function attachShell(
    exec: ExecCallable,
    opts: ShellOptions = {},
    input: ShellInput = process.stdin,
    output: ShellOutput = process.stdout,
): Promise<number> {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
        throw new SandboxError("shell requires a local TTY (run from a terminal, not a pipe)");
    }

    const size = () => ({ rows: output.rows || 24, cols: output.columns || 80 });
    const term = opts.term ?? (process.env.TERM || "xterm-256color");
    const session = await exec.start(opts.argv?.length ? opts.argv : undefined, {
        cwd: opts.cwd,
        envVars: opts.envVars,
        timeoutSeconds: opts.timeoutSeconds,
        pty: { rows: opts.rows ?? size().rows, cols: opts.cols ?? size().cols, term },
    });

    let done = false;
    let inputError: unknown;
    let wake: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    // Input writes go out one at a time, in order.
    let writes: Promise<unknown> = Promise.resolve();
    const send = (job: () => Promise<void>) => {
        writes = writes.then(job).catch((err) => {
            if (done) return;
            inputError ??= err;
            wake();
        });
    };

    const onData = (chunk: Buffer | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
        if (bytes.length) send(() => session.writeStdin(bytes));
    };
    const onEnd = () => send(() => session.closeStdin());
    const onResize = () => {
        const { rows, cols } = size();
        void session.resize(rows, cols).catch(() => undefined);
    };

    let exitCode = 0;
    const pump = (async () => {
        for await (const event of session.events()) {
            if (event.type === "stdout" || event.type === "stderr") {
                output.write(event.data);
            } else if (event.type === "exit") {
                exitCode = event.exitCode;
                return;
            }
        }
        throw new SandboxError("the shell stream ended before the process exited");
    })().finally(() => {
        done = true;
        wake();
    });
    // The pump can fail after an input error already ended the call.
    pump.catch(() => undefined);

    try {
        input.setRawMode(true);
        input.on("data", onData);
        input.on("end", onEnd);
        input.resume();
        output.on("resize", onResize);
        await woken;
        if (inputError !== undefined) throw inputError;
        await pump;
        return exitCode;
    } finally {
        done = true;
        output.off("resize", onResize);
        input.off("data", onData);
        input.off("end", onEnd);
        try {
            input.setRawMode(false);
        } finally {
            input.pause();
            session.close();
        }
    }
}
