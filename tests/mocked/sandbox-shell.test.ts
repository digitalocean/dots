import { EventEmitter } from "node:events";
import { attachShell, type ShellInput, type ShellOutput } from "../../src/dots/sandbox/shell.js";
import { SandboxError, type ExecCallable, type ExecEvent } from "../../src/dots/sandbox/index.js";

/** A stand-in for process.stdin that records raw mode changes. */
class FakeInput extends EventEmitter {
    isTTY = true;
    raw: boolean[] = [];
    paused = false;
    setRawMode(mode: boolean) {
        this.raw.push(mode);
    }
    resume() {
        this.paused = false;
    }
    pause() {
        this.paused = true;
    }
}

class FakeOutput extends EventEmitter {
    rows? = 30;
    columns? = 100;
    chunks: Uint8Array[] = [];
    write(data: Uint8Array | string) {
        this.chunks.push(typeof data === "string" ? Buffer.from(data) : data);
    }
    get text() {
        return Buffer.concat(this.chunks).toString();
    }
}

/** A fake exec session whose events the test pushes by hand. */
function fakeExec() {
    const queue: ExecEvent[] = [];
    let notify: (() => void) | undefined;
    let ended = false;
    const calls = { start: [] as unknown[][], stdin: [] as string[], resize: [] as number[][], eof: 0, closed: 0 };
    const push = (e: ExecEvent) => {
        queue.push(e);
        notify?.();
    };
    const session = {
        async *events() {
            for (;;) {
                while (queue.length) yield queue.shift()!;
                if (ended) return;
                await new Promise<void>((r) => (notify = r));
            }
        },
        async writeStdin(data: Uint8Array) {
            calls.stdin.push(Buffer.from(data).toString());
        },
        async closeStdin() {
            calls.eof++;
        },
        async resize(rows: number, cols: number) {
            calls.resize.push([rows, cols]);
        },
        close() {
            calls.closed++;
            ended = true;
            notify?.();
        },
    };
    const exec = { start: async (...args: unknown[]) => (calls.start.push(args), session) } as unknown as ExecCallable;
    const out = (s: string): ExecEvent => ({ type: "stdout", data: Buffer.from(s), text: s });
    const exit = (exitCode: number): ExecEvent => ({ type: "exit", exitCode, durationMs: 1 });
    return { exec, calls, push, out, exit, session };
}

const run = (exec: ExecCallable, input: FakeInput, output: FakeOutput, opts = {}) =>
    attachShell(exec, opts, input as unknown as ShellInput, output as unknown as ShellOutput);
const tick = () => new Promise((r) => setTimeout(r, 10));

describe("attachShell", () => {
    const oldTerm = process.env.TERM;
    afterEach(() => {
        if (oldTerm === undefined) delete process.env.TERM;
        else process.env.TERM = oldTerm;
    });

    it("rejects when stdin is not a TTY", async () => {
        const f = fakeExec();
        const input = new FakeInput();
        input.isTTY = false;
        const err = await run(f.exec, input, new FakeOutput()).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toBe("shell requires a local TTY (run from a terminal, not a pipe)");
        expect(f.calls.start).toHaveLength(0);
        expect(input.raw).toEqual([]);
    });

    it("starts a PTY with no command, the local size and TERM", async () => {
        process.env.TERM = "screen";
        const f = fakeExec();
        f.push(f.exit(0));
        await run(f.exec, new FakeInput(), new FakeOutput(), { cwd: "/workspace", envVars: { A: "1" }, timeoutSeconds: 60 });
        expect(f.calls.start[0]).toEqual([
            undefined,
            { cwd: "/workspace", envVars: { A: "1" }, timeoutSeconds: 60, pty: { rows: 30, cols: 100, term: "screen" } },
        ]);
    });

    it("falls back to 24x80 and xterm-256color, and honors overrides and argv", async () => {
        delete process.env.TERM;
        const f = fakeExec();
        f.push(f.exit(0));
        const output = new FakeOutput();
        output.rows = undefined;
        output.columns = undefined;
        await run(f.exec, new FakeInput(), output);
        expect((f.calls.start[0][1] as { pty: unknown }).pty).toEqual({ rows: 24, cols: 80, term: "xterm-256color" });

        const g = fakeExec();
        g.push(g.exit(0));
        await run(g.exec, new FakeInput(), new FakeOutput(), { argv: ["zsh"], rows: 5, cols: 7, term: "vt100" });
        expect(g.calls.start[0][0]).toEqual(["zsh"]);
        expect((g.calls.start[0][1] as { pty: unknown }).pty).toEqual({ rows: 5, cols: 7, term: "vt100" });
    });

    it("passes keystrokes and output through as raw bytes and returns the exit code", async () => {
        const f = fakeExec();
        const input = new FakeInput();
        const output = new FakeOutput();
        const done = run(f.exec, input, output);
        await tick();
        expect(input.raw).toEqual([true]);
        input.emit("data", Buffer.from("ls\r"));
        input.emit("data", Buffer.from([0x03]));
        await tick();
        expect(f.calls.stdin).toEqual(["ls\r", "\x03"]);
        f.push({ type: "stdout", data: Uint8Array.from([0xff, 0xfe, 0x41]), text: "" });
        f.push(f.out("bye"));
        f.push(f.exit(7));
        expect(await done).toBe(7);
        expect(Array.from(output.chunks[0])).toEqual([0xff, 0xfe, 0x41]);
        expect(output.text.endsWith("bye")).toBe(true);
    });

    it("forwards resizes", async () => {
        const f = fakeExec();
        const output = new FakeOutput();
        const done = run(f.exec, new FakeInput(), output);
        await tick();
        output.rows = 50;
        output.columns = 200;
        output.emit("resize");
        await tick();
        expect(f.calls.resize).toEqual([[50, 200]]);
        f.push(f.exit(0));
        await done;
        expect(output.listenerCount("resize")).toBe(0);
    });

    it("returns promptly after exit and cleans up without a keypress", async () => {
        const f = fakeExec();
        const input = new FakeInput();
        const done = run(f.exec, input, new FakeOutput());
        await tick();
        f.push(f.exit(0));
        const started = Date.now();
        expect(await done).toBe(0);
        expect(Date.now() - started).toBeLessThan(500);
        expect(input.raw).toEqual([true, false]);
        expect(input.paused).toBe(true);
        expect(input.listenerCount("data")).toBe(0);
        expect(f.calls.closed).toBe(1);
    });

    it("restores the terminal when the stream ends without an exit", async () => {
        const f = fakeExec();
        const input = new FakeInput();
        const done = run(f.exec, input, new FakeOutput());
        await tick();
        input.emit("end");
        await tick();
        expect(f.calls.eof).toBe(1);
        f.session.close();
        await expect(done).rejects.toThrow(SandboxError);
        expect(input.raw).toEqual([true, false]);
        expect(input.paused).toBe(true);
    });

    it("restores the terminal when a stdin write fails", async () => {
        const f = fakeExec();
        const input = new FakeInput();
        f.session.writeStdin = async () => {
            throw new SandboxError("write failed");
        };
        const done = run(f.exec, input, new FakeOutput());
        await tick();
        input.emit("data", Buffer.from("x"));
        await expect(done).rejects.toThrow("write failed");
        expect(input.raw).toEqual([true, false]);
        expect(f.calls.closed).toBe(1);
    });

    it("restores the terminal when the exec cannot start", async () => {
        const input = new FakeInput();
        const exec = { start: async () => Promise.reject(new SandboxError("boom")) } as unknown as ExecCallable;
        await expect(run(exec, input, new FakeOutput())).rejects.toThrow("boom");
        expect(input.raw).toEqual([]);
    });
});
