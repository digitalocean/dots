/**
 * Persistent Python snippets over one keep-alive exec (MSANDBOX-775 MVP).
 *
 * Hand-written; `make generate` does not touch this file. State lasts only
 * while this client keeps the exec stream open.
 */

import type { ExecCallable, ExecEvent, ExecSession } from "./exec.js";
import { SandboxError } from "./errors.js";

const DONE = "__DO_SBX_CODE_DONE__";

const BOOTSTRAP = `
import sys, traceback
G = {}
DONE = "${DONE}"
while True:
    header = sys.stdin.readline()
    if not header:
        break
    header = header.strip()
    if not header:
        continue
    try:
        n = int(header)
    except ValueError:
        sys.stderr.write("invalid length header\\n")
        sys.stderr.flush()
        sys.stdout.write(DONE + "\\n")
        sys.stdout.flush()
        continue
    code = sys.stdin.read(n)
    try:
        exec(compile(code, "<sandbox>", "exec"), G, G)
    except SystemExit:
        raise
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        sys.stderr.flush()
    sys.stdout.write(DONE + "\\n")
    sys.stdout.flush()
`;

export interface CodeResult {
    stdout: string;
    stderr: string;
}

type QueueItem = ExecEvent | Error | null;

/** Runs Python snippets in one long-lived guest process so variables persist. */
export class CodeInterpreter {
    private session: ExecSession | undefined;
    private closed = false;
    private queue: QueueItem[] = [];
    private waiters: Array<() => void> = [];
    private serial = Promise.resolve();

    constructor(private readonly exec: ExecCallable) {}

    async close(): Promise<void> {
        this.closed = true;
        this.session?.close();
        this.session = undefined;
        this.notify();
    }

    async [Symbol.asyncDispose](): Promise<void> {
        await this.close();
    }

    private notify(): void {
        const waiters = this.waiters;
        this.waiters = [];
        for (const w of waiters) w();
    }

    private async next(timeoutMs: number): Promise<QueueItem> {
        const deadline = Date.now() + timeoutMs;
        while (!this.queue.length) {
            if (this.closed) return null;
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new SandboxError("timed out waiting for code interpreter event");
            await new Promise<void>((resolve) => {
                this.waiters.push(resolve);
                setTimeout(resolve, remaining);
            });
        }
        return this.queue.shift()!;
    }

    private async ensureStarted(): Promise<void> {
        if (this.session) return;
        const session = await this.exec.start(["python3", "-u", "-c", BOOTSTRAP], {
            keepStdinOpen: true,
        });
        this.session = session;

        void (async () => {
            try {
                for await (const event of session.events()) {
                    this.queue.push(event);
                    this.notify();
                    if (event.type === "exit") break;
                }
            } catch (err) {
                this.queue.push(err instanceof Error ? err : new Error(String(err)));
                this.notify();
            } finally {
                this.queue.push(null);
                this.notify();
            }
        })();

        for (;;) {
            const item = await this.next(60_000);
            if (item === null) throw new SandboxError("code interpreter exited before start");
            if (item instanceof Error) throw item;
            if (item.type === "started") return;
            if (item.type === "exit") throw new SandboxError("code interpreter exited before start");
        }
    }

    async run(code: string, timeoutMs = 120_000): Promise<CodeResult> {
        if (!code.trim()) throw new SandboxError("code must not be empty");
        const run = this.serial.then(async () => {
            if (this.closed) throw new SandboxError("code interpreter is closed");
            await this.ensureStarted();
            const session = this.session!;
            await session.writeStdin(`${code.length}\n${code}`);

            const stdoutParts: string[] = [];
            const stderrParts: string[] = [];
            const deadline = Date.now() + timeoutMs;
            for (;;) {
                const item = await this.next(Math.max(100, deadline - Date.now()));
                if (item === null) throw new SandboxError("code interpreter process exited");
                if (item instanceof Error) throw item;
                if (item.type === "stdout") {
                    stdoutParts.push(item.text);
                    const joined = stdoutParts.join("");
                    if (joined.includes(DONE)) {
                        return { stdout: joined.split(DONE)[0] ?? "", stderr: stderrParts.join("") };
                    }
                } else if (item.type === "stderr") {
                    stderrParts.push(item.text);
                } else if (item.type === "exit") {
                    throw new SandboxError("code interpreter process exited");
                }
            }
        });
        this.serial = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }
}
