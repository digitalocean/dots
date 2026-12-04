import nock from "nock";
import { JsonObjectReader } from "../../src/dots/sandbox/commands.js";
import { gatewayRetry } from "../../src/dots/sandbox/config.js";
import { NotFoundError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const ID = "sb-1";
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const line = (result: unknown) => JSON.stringify({ result }) + "\n";
const raw = {
    sandbox_id: ID,
    template: "coding-base",
    state: "SANDBOX_STATE_RUNNING",
    size_slug: "mars-2vcpu-4gb",
    created_at: "2026-11-20T12:00:00Z",
};

async function sandbox(): Promise<Sandbox> {
    api().get(`/v2/sandboxes/${ID}`).reply(200, { sandbox: raw });
    return Sandbox.get(ID, OPTS);
}

describe("Sandbox commands", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());
    const savedRetry = { ...gatewayRetry };
    beforeEach(() => (gatewayRetry.baseDelayMs = 0));
    afterEach(() => Object.assign(gatewayRetry, savedRetry));

    it("start sends the executable and returns a handle on the pid", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/commands`, {
                cmd: "sleep",
                args: ["60"],
                cwd: "/workspace",
                env_vars: { A: "1" },
                stdin: true,
                timeout_seconds: "30",
            })
            .reply(200, { pid: 42 });
        const cmd = await sb.commands.start("sleep", {
            args: ["60"],
            cwd: "/workspace",
            envVars: { A: "1" },
            stdin: true,
            timeoutSeconds: 30,
        });
        expect(cmd.pid).toBe(42);
        expect(nock.isDone()).toBe(true);
    });

    it("start rejects an empty command before sending", async () => {
        const sb = await sandbox();
        await expect(sb.commands.start(" ")).rejects.toThrow(/cmd/);
    });

    it("start and run reject an unknown option before sending", async () => {
        const sb = await sandbox();
        const typo = { cwdir: "/workspace" } as unknown as Parameters<typeof sb.commands.start>[1];
        await expect(sb.commands.start("ls", typo)).rejects.toThrow(/commands.start: unsupported option cwdir/);
        const runTypo = { onStdOut: () => undefined } as unknown as Parameters<typeof sb.commands.run>[1];
        await expect(sb.commands.run("ls", runTypo)).rejects.toThrow(/commands.run: unsupported option onStdOut/);
        expect(nock.pendingMocks()).toEqual([]);
    });

    it("list returns the running commands", async () => {
        const sb = await sandbox();
        api()
            .get(`/v2/sandboxes/${ID}/commands`)
            .reply(200, { commands: [{ pid: 42, cmd: "bash", cwd: "/workspace" }, { pid: 43, cmd: "sleep" }] });
        expect(await sb.commands.list()).toEqual([
            { pid: 42, cmd: "bash", cwd: "/workspace" },
            { pid: 43, cmd: "sleep", cwd: undefined },
        ]);
    });

    it("run without callbacks sends one wait=true request and decodes base64 output", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/commands?wait=true`, {
                cmd: "bash",
                args: ["-lc", "echo hi"],
                timeout_seconds: "30",
            })
            .reply(200, { pid: 7, stdout: b64("hi\n"), stderr: b64("w\u00e9"), exit_code: 2 });
        const r = await sb.commands.run("echo hi", { timeoutSeconds: 30 });
        expect(r).toEqual({
            pid: 7,
            exitCode: 2,
            stdout: "hi\n",
            stderr: "w\u00e9",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
        });
        expect(nock.isDone()).toBe(true);
    });

    it("run wait=true reports timed_out and truncation flags; empty output and zero exit are defaults", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/commands?wait=true`)
            .reply(200, { pid: 8, exit_code: 137, timed_out: true, stdout_truncated: true, stderr_truncated: true });
        expect(await sb.commands.run("sleep 99")).toMatchObject({
            exitCode: 137,
            stdout: "",
            timedOut: true,
            stdoutTruncated: true,
            stderrTruncated: true,
        });
        api().post(`/v2/sandboxes/${ID}/commands?wait=true`).reply(200, { pid: 9 });
        expect(await sb.commands.run("true")).toMatchObject({ exitCode: 0, timedOut: false });
    });

    it("run falls back to start + attach when wait=true is unavailable, and skips the probe afterwards", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/commands?wait=true`)
            .reply(400, { id: "bad_request", message: "wait=true is unavailable for this sandbox; upgrade the guest image" });
        const stream = line({ started: { pid: 5 } }) + line({ stdout: b64("hi\n") }) + line({ exit: { exit_code: 0 } });
        api().post(`/v2/sandboxes/${ID}/commands`, { cmd: "bash", args: ["-lc", "echo hi"] }).reply(200, { pid: 5 });
        api().get(`/v2/sandboxes/${ID}/commands/5/stream`).reply(200, stream);
        expect(await sb.commands.run("echo hi")).toMatchObject({ pid: 5, exitCode: 0, stdout: "hi\n" });
        api().post(`/v2/sandboxes/${ID}/commands`).reply(200, { pid: 5 });
        api().get(`/v2/sandboxes/${ID}/commands/5/stream`).reply(200, stream);
        expect(await sb.commands.run("echo hi")).toMatchObject({ stdout: "hi\n" });
        expect(nock.isDone()).toBe(true);
    });

    it("run does not fall back on other 400s", async () => {
        const sb = await sandbox();
        api().post(`/v2/sandboxes/${ID}/commands?wait=true`).reply(400, { id: "bad_request", message: "cmd is invalid" });
        await expect(sb.commands.run("x")).rejects.toThrow(/cmd is invalid/);
    });

    it("run rejects a timeout above 900s before sending", async () => {
        const sb = await sandbox();
        await expect(sb.commands.run("x", { timeoutSeconds: 901 })).rejects.toThrow(/900/);
        await expect(sb.commands.run("x", { timeoutSeconds: -1 })).rejects.toThrow(SandboxError);
        await expect(sb.commands.run(" ")).rejects.toThrow(/command/);
    });

    it("run with callbacks falls back to start + attach and collects stdout, stderr and the exit code", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/commands`, { cmd: "bash", args: ["-lc", 'echo "Hello"'], cwd: "/w" })
            .reply(200, { pid: 42 });
        api()
            .get(`/v2/sandboxes/${ID}/commands/42/stream`)
            .reply(
                200,
                line({ started: { pid: 42 } }) +
                    line({ stdout: b64("Hel") }) +
                    line({ keepalive: {} }) +
                    line({ stdout: b64("lo\n") }) +
                    line({ stderr: b64("warn\n") }) +
                    line({ exit: { exit_code: 3, status: "exited" } }),
            );
        const out: string[] = [];
        const err: string[] = [];
        const result = await sb.commands.run('echo "Hello"', {
            cwd: "/w",
            onStdout: (t) => out.push(t),
            onStderr: (t) => err.push(t),
        });
        expect(result).toMatchObject({ pid: 42, exitCode: 3, stdout: "Hello\n", stderr: "warn\n", status: "exited" });
        expect(out).toEqual(["Hel", "lo\n"]);
        expect(err).toEqual(["warn\n"]);
        expect(nock.isDone()).toBe(true);
    });

    it("decodes multi-byte text that is split across chunks", async () => {
        const sb = await sandbox();
        const bytes = Buffer.from("héllo", "utf8"); // é is two bytes
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(
            200,
            line({ stdout: bytes.subarray(0, 2).toString("base64") }) +
                line({ stdout: bytes.subarray(2).toString("base64") }) +
                line({ exit: { exit_code: 0 } }),
        );
        const result = await sb.commands.connect(42).wait();
        expect(result.stdout).toBe("héllo");
    });

    it("stream yields typed events and drops keepalives", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(
            200,
            line({ started: { pid: 42 } }) + line({ keepalive: {} }) + line({ stdout: b64("a") }) + line({ exit: { exit_code: 0 } }),
        );
        const types: string[] = [];
        for await (const e of sb.commands.connect(42).stream()) types.push(e.type);
        expect(types).toEqual(["started", "stdout", "exit"]);
    });

    it("a stream that ends before the exit event is an error, not a guess", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(200, line({ stdout: b64("partial") }));
        await expect(sb.commands.connect(42).wait()).rejects.toThrow(/ended before the command exited/);
    });

    it("an exit with an error is returned in the result", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(
            200,
            line({ exit: { exit_code: 137, status: "killed", error: "out of memory" } }),
        );
        expect(await sb.commands.connect(42).wait()).toMatchObject({ exitCode: 137, error: "out of memory" });
    });

    it("an unknown or exited pid is a NotFoundError that says why", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/99/stream`).reply(404, { id: "not_found", message: "not found", request_id: "r" });
        const err = await sb.commands.connect(99).wait().catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.status).toBe(404);
        expect(err.requestId).toBe("r");
        expect(err.message).toMatch(/already exited/);
    });

    it("a stream error envelope is raised", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(
            200,
            line({ started: { pid: 42 } }) + JSON.stringify({ error: { http_code: 500, message: "gateway failed" } }) + "\n",
        );
        const err = await sb.commands.connect(42).wait().catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toBe("gateway failed");
        expect(err.status).toBe(500);
    });

    it("a stream error envelope is typed by its http_code", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/commands/42/stream`).reply(200, JSON.stringify({ error: { http_code: 404, message: "gone" } }) + "\n");
        const err = await sb.commands.connect(42).wait().catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.status).toBe(404);
    });

    it("stream text keeps a character split across chunks", async () => {
        const sb = await sandbox();
        const snowman = Buffer.from("☃"); // 3 bytes in UTF-8
        const raw = (b: Buffer) => b.toString("base64");
        api()
            .get(`/v2/sandboxes/${ID}/commands/42/stream`)
            .reply(
                200,
                line({ stdout: raw(Buffer.concat([Buffer.from("a"), snowman.subarray(0, 1)])) }) +
                    line({ stdout: raw(Buffer.concat([snowman.subarray(1), Buffer.from("b")])) }) +
                    line({ exit: {} }),
            );
        let text = "";
        for await (const e of sb.commands.connect(42).stream()) if (e.type === "stdout") text += e.text;
        expect(text).toBe("a☃b");
    });

    it("writeStdin sends base64 data and eof; closeStdin sends only eof", async () => {
        const sb = await sandbox();
        const cmd = sb.commands.connect(42);
        api().post(`/v2/sandboxes/${ID}/commands/42/stdin`, { data: b64("hello\n"), eof: true }).reply(200, {});
        await cmd.writeStdin("hello\n", { eof: true });
        api().post(`/v2/sandboxes/${ID}/commands/42/stdin`, { data: b64("raw"), eof: false }).reply(200, {});
        await cmd.writeStdin(new Uint8Array([114, 97, 119]), { eof: false });
        api().post(`/v2/sandboxes/${ID}/commands/42/stdin`, { eof: true }).reply(200, {});
        await cmd.closeStdin();
        expect(nock.isDone()).toBe(true);
    });

    it("kill sends SIGTERM by default and SIGKILL on request", async () => {
        const sb = await sandbox();
        const cmd = sb.commands.connect(42);
        api().post(`/v2/sandboxes/${ID}/commands/42/signal`, { signal: "SANDBOX_COMMAND_SIGNAL_SIGTERM" }).reply(200, {});
        await cmd.kill();
        api().post(`/v2/sandboxes/${ID}/commands/42/signal`, { signal: "SANDBOX_COMMAND_SIGNAL_SIGKILL" }).reply(200, {});
        await cmd.kill("SIGKILL");
        await expect(cmd.kill("SIGHUP" as unknown as Parameters<typeof cmd.kill>[0])).rejects.toThrow(/unsupported signal/);
        expect(nock.isDone()).toBe(true);
    });

    it("an HTML reply (a gateway 404 page) is a typed error with the status, not a parser failure", async () => {
        const sb = await sandbox();
        const html = "<html><body><h1>404 page not found</h1></body></html>";
        api().post(`/v2/sandboxes/${ID}/commands?wait=true`).reply(404, html, { "content-type": "text/html" });
        const err = await sb.commands.run("echo hi").catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.status).toBe(404);
        expect(err.message).toMatch(/unexpected text\/html response \(HTTP 404\) from POST .*\/commands(\?wait=true)?: .*404 page not found/);
        expect(err.message).not.toMatch(/factory registered/);

        api().get(`/v2/sandboxes/${ID}/commands`).reply(200, "<html>login</html>", { "content-type": "text/html; charset=utf-8" });
        await expect(sb.commands.list()).rejects.toThrow(/unexpected text\/html response \(HTTP 200\)/);
        api().get(`/v2/sandboxes/${ID}/commands`).times(gatewayRetry.attempts).reply(502, "bad gateway", { "content-type": "text/plain" });
        await expect(sb.commands.list()).rejects.toMatchObject({ status: 502, name: "ServiceError" });
    });

    it("API errors on start, list and signal are typed", async () => {
        const sb = await sandbox();
        api().post(`/v2/sandboxes/${ID}/commands`).reply(404, { id: "not_found", message: "Sandbox not found for your team." });
        await expect(sb.commands.start("ls")).rejects.toBeInstanceOf(NotFoundError);
        api().get(`/v2/sandboxes/${ID}/commands`).reply(403, { id: "forbidden", message: "no" });
        await expect(sb.commands.list()).rejects.toMatchObject({ status: 403 });
    });
});

describe("JsonObjectReader", () => {
    it("splits newline-delimited and back-to-back objects", () => {
        const r = new JsonObjectReader();
        expect(r.push('{"a":1}\n{"b":2}{"c":3}\n')).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    });

    it("keeps a partial object for the next chunk", () => {
        const r = new JsonObjectReader();
        expect(r.push('{"a":{"x":')).toEqual([]);
        expect(r.push('1}}\n{"b"')).toEqual([{ a: { x: 1 } }]);
        expect(r.push(":2}")).toEqual([{ b: 2 }]);
    });

    it("ignores braces and escaped quotes inside strings", () => {
        const r = new JsonObjectReader();
        expect(r.push('{"s":"} { \\" }"}{"t":"x"}')).toEqual([{ s: '} { " }' }, { t: "x" }]);
    });
});
