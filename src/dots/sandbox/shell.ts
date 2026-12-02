/**
 * Interactive shell helper: wire a local TTY to a guest PTY (MSANDBOX-777).
 *
 * Hand-written; `make generate` does not touch this file.
 */

import { stdin as input, stdout as output } from "node:process";

import type { ExecCallable } from "./exec.js";
import { SandboxError } from "./errors.js";

export interface ShellOptions {
    rows?: number;
    cols?: number;
    term?: string;
    argv?: string[];
    cwd?: string;
    envVars?: Record<string, string>;
    timeoutSeconds?: number;
}

/**
 * Attach the local terminal to a PTY in the sandbox until the process exits.
 * Requires a real TTY on stdin. An empty argv starts the guest's default shell.
 */
export async function attachShell(exec: ExecCallable, opts: ShellOptions = {}): Promise<void> {
    if (!input.isTTY) {
        throw new SandboxError("shell requires a local TTY (run from a terminal, not a pipe)");
    }

    const rows = opts.rows ?? output.rows ?? 24;
    const cols = opts.cols ?? output.columns ?? 80;
    const term = opts.term ?? process.env.TERM ?? "xterm-256color";

    const session = await exec.start(opts.argv, {
        cwd: opts.cwd,
        envVars: opts.envVars,
        timeoutSeconds: opts.timeoutSeconds,
        pty: { rows, cols, term },
    });

    let stopped = false;
    const pump = (async () => {
        try {
            for await (const event of session.events()) {
                if (stopped) break;
                if (event.type === "stdout" || event.type === "stderr") {
                    output.write(event.data.length ? event.data : event.text);
                } else if (event.type === "exit") {
                    break;
                }
            }
        } finally {
            stopped = true;
        }
    })();

    input.setRawMode(true);
    input.resume();

    const onResize = () => {
        void session.resize(output.rows ?? 24, output.columns ?? 80).catch(() => undefined);
    };
    output.on("resize", onResize);

    try {
        await new Promise<void>((resolve, reject) => {
            const onData = (chunk: Buffer | string) => {
                const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                void (async () => {
                    try {
                        if (!data.byteLength) {
                            await session.closeStdin();
                            stopped = true;
                            resolve();
                            return;
                        }
                        await session.writeStdin(new Uint8Array(data));
                    } catch (err) {
                        reject(err);
                    }
                })();
            };
            const onEnd = () => {
                void session
                    .closeStdin()
                    .then(() => resolve())
                    .catch(reject);
            };
            input.on("data", onData);
            input.on("end", onEnd);
            void pump.then(resolve).catch(reject);
        });
    } finally {
        stopped = true;
        output.off("resize", onResize);
        if (input.isTTY) input.setRawMode(false);
        input.pause();
        session.close();
        await pump.catch(() => undefined);
    }
}
