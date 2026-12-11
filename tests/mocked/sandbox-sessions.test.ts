/**
 * The unified Sandbox: `create()` is a bare sandbox, `create({ agent })` or `create({ manifest })` is an agent
 * sandbox: the same `POST /v2/sandboxes` with an `agent` object, bare sandbox calls for the sandbox, and the
 * `/agent/*` routes for the agent. The Harness API stays for triggers and the list of agent sessions.
 */
import nock from "nock";
import {
    Agent,
    AgentHandle,
    AgentSandbox,
    ConflictError,
    NotFoundError,
    Sandbox,
    SandboxClient,
    SandboxError,
    UnsupportedError,
} from "../../src/dots/sandbox/index.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const MEM1 = "https://api-mem1.digitalocean.com";
const trig = () => nock(MEM1, { reqheaders: { authorization: "Bearer test-token" } });
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });
const AGENT = { harness: "opencode" };

const AGENT_REC = {
    harness: "claude-code",
    model: "anthropic-claude-sonnet-4",
    permissions: { default: "ask", rules: [{ tool: "bash", action: "allow", enforcement: "strict" }] },
    system_prompt: "Be brief.",
    skills: [{ name: "review", description: "d", instructions: "i" }],
    tools: [{ name: "do.actions" }],
};
const sandboxInfo = (id = "sb-1", agent?: Record<string, unknown>) => ({
    sandbox_id: id,
    template: "coding-base",
    state: "SANDBOX_STATE_RUNNING",
    size_slug: "mars-2vcpu-4gb",
    created_at: "2026-11-20T12:00:00Z",
    ...(agent ? { agent } : {}),
});
const sse = (...frames: string[]) => frames.join("");
const frame = (id: string, type: string, data: unknown, runId = "") =>
    `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ event_id: id, run_id: runId, type, data })}\n\n`;
const SSE = { "Content-Type": "text/event-stream" };
const AGENT_ROUTE = "/v2/sandboxes/sb-1/agent";

describe("unified Sandbox", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());

    describe("create", () => {
        it("without a manifest calls the sandbox API and returns a bare Sandbox", async () => {
            api().post("/v2/sandboxes").reply(200, { sandbox: sandboxInfo() });
            const sbx = await Sandbox.create(OPTS);
            expect(sbx.kind).toBe("sandbox");
            expect(sbx.sandboxId).toBe("sb-1");
            expect(nock.isDone()).toBe(true);
        });

        it("with a manifest calls POST /v2/sandboxes with the agent and returns an AgentSandbox", async () => {
            let body: unknown;
            api()
                .post("/v2/sandboxes", (b) => ((body = b), true))
                .reply(201, { sandbox: sandboxInfo() });
            const box = await Sandbox.create({ ...OPTS, manifest: AGENT });
            expect(box).toBeInstanceOf(AgentSandbox);
            expect(box.kind).toBe("session");
            expect(box.sessionId).toBe("sb-1");
            expect(box.sandboxId).toBe("sb-1");
            expect(body).toEqual({ template: "coding-opencode", size_slug: "mars-2vcpu-4gb", agent: { harness: "opencode" } });
        });

        it("accepts a manifest written as YAML text, and splits it into the agent and the create fields", async () => {
            await expect(
                Sandbox.create({ ...OPTS, manifest: "harness: claude-code\nmodel: m\nenv:\n  HARNESS_INFERENCE_MODEL: x\n" }),
            ).rejects.toThrow(/pass one/); // refused before any request
            let body: unknown;
            api()
                .post("/v2/sandboxes", (b) => ((body = b), true))
                .reply(201, { sandbox: sandboxInfo() });
            await Sandbox.create({
                ...OPTS,
                manifest: "harness: claude-code\ntemplate: coding-claude-code\nsize_slug: mars-4vcpu-8gb\nenv:\n  A: '1'\n  HARNESS_INFERENCE_MODEL: m\negress: none\nworkspace_id: w1\ningress_ports: [8080]\nsecrets:\n  K: v\n",
            });
            expect(body).toEqual({
                template: "coding-claude-code",
                size_slug: "mars-4vcpu-8gb",
                env_vars: { A: "1" },
                allow_internet_access: false,
                workspace_id: "w1",
                ingress_ports: [8080],
                agent: { harness: "claude-code", model: "m", secrets: { K: { value: "v" } } },
            });
        });

        it("refuses a manifest key that has no home in the create body, naming it, before any request", async () => {
            await expect(Sandbox.create({ ...OPTS, manifest: { harness: "opencode", resources: { cpu: 2 } } })).rejects.toThrow(/manifest key `resources`/);
            await expect(Sandbox.create({ ...OPTS, manifest: "apiVersion: v1\nharness: opencode\n" })).rejects.toThrow(/manifest key `apiVersion`/);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it.each([
            ["harness: sandbox", { harness: "sandbox" }],
            ["harness: none", "harness: none\n"],
            ["no harness", { model: "x" }],
        ])("refuses a manifest that names no agent (%s), before any request", async (_label, manifest) => {
            await expect(Sandbox.create({ ...OPTS, manifest })).rejects.toThrow(/must name an agent/);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("with `agent` builds the agent object and the create fields, and waits until the sandbox runs", async () => {
            let body: unknown;
            api()
                .post("/v2/sandboxes", (b) => ((body = b), true))
                .reply(201, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_CREATING" } })
                .get("/v2/sandboxes/sb-1")
                .reply(200, { sandbox: sandboxInfo() });
            const box = await Sandbox.create({
                ...OPTS,
                agent: {
                    harness: "claude-code",
                    model: "anthropic-claude-5.5-haiku",
                    env: { LOG_LEVEL: "debug" },
                    secrets: { GITHUB_TOKEN: "t" },
                    permissions: { default: "allow", rules: [{ tool: "bash", match: { command: "git *" }, action: "ask", enforcement: "hard" }] },
                },
                size: "mars-4vcpu-8gb",
                envVars: { EXTRA: "1" },
                ingressPorts: [8080],
            });
            expect(box.kind).toBe("session");
            expect(box.state).toBe("SANDBOX_STATE_RUNNING");
            expect(body).toEqual({
                template: "coding-claude-code",
                size_slug: "mars-4vcpu-8gb",
                env_vars: { LOG_LEVEL: "debug", EXTRA: "1" },
                ingress_ports: [8080],
                agent: {
                    harness: "claude-code",
                    model: "anthropic-claude-5.5-haiku",
                    secrets: { GITHUB_TOKEN: { value: "t" } },
                    permissions: { default: "allow", rules: [{ tool: "bash", match: { command: "git *" }, action: "ask", enforcement: "hard" }] },
                },
            });
        });

        it("wait: false returns at once, and an explicit template wins over the default", async () => {
            let body: Record<string, unknown> = {};
            api()
                .post("/v2/sandboxes", (b) => ((body = b), true))
                .reply(201, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_CREATING" } });
            const box = await Sandbox.create({ ...OPTS, agent: { harness: "claude-code" }, template: "my-agent", wait: false });
            expect(box.state).toBe("SANDBOX_STATE_CREATING");
            expect(body.template).toBe("my-agent");
        });

        it("deletes the sandbox when it never becomes running", async () => {
            api()
                .post("/v2/sandboxes")
                .reply(201, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_CREATING" } })
                .get("/v2/sandboxes/sb-1")
                .reply(200, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_FAILED" } })
                .delete("/v2/sandboxes/sb-1")
                .reply(204);
            await expect(Sandbox.create({ ...OPTS, agent: AGENT } as never)).rejects.toThrow(/will not become running/);
            expect(nock.isDone()).toBe(true);
        });

        it("with `new Agent(harness, options)` sends the same body as the object form", async () => {
            const bodies: unknown[] = [];
            for (let i = 0; i < 2; i++) api().post("/v2/sandboxes", (b) => (bodies.push(b), true)).reply(201, { sandbox: sandboxInfo() });
            const options = { model: "m1", env: { A: "1" }, permissions: { default: "allow" } };
            await Sandbox.create({ ...OPTS, agent: new Agent("opencode", options) });
            await Sandbox.create({ ...OPTS, agent: { harness: "opencode", ...options } });
            expect(bodies[0]).toEqual(bodies[1]);
            expect(bodies[0]).toMatchObject({ env_vars: { A: "1" }, agent: { harness: "opencode", model: "m1", permissions: { default: "allow" } } });
        });

        it("refuses an Agent that names no agent, or has a bad option, before any request", async () => {
            await expect(Sandbox.create({ ...OPTS, agent: new Agent("sandbox") })).rejects.toThrow(/must name an agent/);
            await expect(Sandbox.create({ ...OPTS, agent: new Agent("") })).rejects.toThrow(/`agent.harness` is required/);
            await expect(Sandbox.create({ ...OPTS, agent: new Agent("opencode", { temperature: 1 } as never) })).rejects.toThrow(/unsupported agent option temperature/);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it.each([
            ["harness: sandbox", { harness: "sandbox" }, /must name an agent/],
            ["no harness", {}, /`agent.harness` is required/],
            ["an unknown agent option", { harness: "opencode", temperature: 1 }, /unsupported agent option temperature/],
            ["model and env.HARNESS_INFERENCE_MODEL", { harness: "opencode", model: "a", env: { HARNESS_INFERENCE_MODEL: "b" } }, /not both/],
            ["an empty model", { harness: "opencode", model: " " }, /must not be empty/],
        ])("refuses `agent` with %s, before any request", async (_label, agent, message) => {
            await expect(Sandbox.create({ ...OPTS, agent } as never)).rejects.toThrow(message);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("refuses `agent` together with `manifest`, or with bare-sandbox options", async () => {
            await expect(Sandbox.create({ ...OPTS, agent: { harness: "opencode" }, manifest: AGENT } as never)).rejects.toThrow(/`agent` or `manifest`, not both/);
            await expect(Sandbox.create({ ...OPTS, agent: { harness: "opencode" }, restoreFromSnapshotId: "s" } as never)).rejects.toThrow(/cannot be combined with `restoreFromSnapshotId`/);
            await expect(Sandbox.create({ ...OPTS, agent: { harness: "opencode" }, mounts: [] } as never)).rejects.toThrow(/`mounts`/);
        });

        it("refuses a manifest combined with sandbox options", async () => {
            await expect(Sandbox.create({ ...OPTS, manifest: AGENT, template: "x" } as never)).rejects.toThrow(/holds the whole spec, so put template in it/);
        });

        it("refuses an option the manifest form does not take", async () => {
            await expect(Sandbox.create({ ...OPTS, manifest: AGENT, nope: 1 } as never)).rejects.toThrow(/unsupported option nope/);
        });

        it("maps API errors to the sandbox error classes", async () => {
            api().post("/v2/sandboxes").reply(409, { message: "conflict" });
            const err = await Sandbox.create({ ...OPTS, manifest: AGENT }).catch((e) => e);
            expect(err).toBeInstanceOf(ConflictError);
            expect(err).toBeInstanceOf(SandboxError);
        });

        it("goes through SandboxClient with the bound token", async () => {
            const client = new SandboxClient(OPTS);
            api().post("/v2/sandboxes").reply(200, { sandbox: sandboxInfo() });
            expect((await client.Sandbox.create()).kind).toBe("sandbox");
            api().post("/v2/sandboxes").reply(201, { sandbox: sandboxInfo() });
            expect((await client.Sandbox.create({ manifest: AGENT })).kind).toBe("session");
        });
    });

    describe("get", () => {
        it("get without an agent returns a bare Sandbox", async () => {
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: sandboxInfo() });
            const sbx = await Sandbox.get("sb-1", OPTS);
            expect(sbx.kind).toBe("sandbox");
            expect(sbx).not.toBeInstanceOf(AgentSandbox);
            expect(sbx.info.agent).toBeUndefined();
        });

        it("get with an agent returns an AgentSandbox, and its agent works with no extra request", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await Sandbox.get("s1", OPTS);
            expect(box).toBeInstanceOf(AgentSandbox);
            expect(box.kind).toBe("session");
            expect(nock.pendingMocks()).toEqual([]);
            expect(box.info.agent).toMatchObject({
                harness: "claude-code",
                model: "anthropic-claude-sonnet-4",
                systemPrompt: "Be brief.",
                permissions: { default: "ask", rules: [{ tool: "bash", action: "allow", enforcement: "strict" }] },
                skills: [{ name: "review" }],
                tools: [{ name: "do.actions" }],
            });
            expect(box.info.agent).not.toHaveProperty("secrets");
            expect(box.info.agent).not.toHaveProperty("runtimeConfig");
            // The agent calls go to the agent route: the one request after the get.
            api().get("/v2/sandboxes/s1/agent/events").query(true).reply(200, "", SSE);
            api().post("/v2/sandboxes/s1/agent/runs").reply(200, { run_id: "r1" });
            expect(await box.agent.send("hi")).toBe("r1");
            expect(nock.pendingMocks().filter((m) => !m.includes("agent/events"))).toEqual([]);
            nock.cleanAll();
        });

        it("get with an agent makes exactly one request: no harness or probe call", async () => {
            const seen: string[] = [];
            nock(API)
                .get(/.*/)
                .times(5)
                .reply(function () {
                    seen.push(this.req.path);
                    return [200, { sandbox: sandboxInfo("s1", AGENT_REC) }];
                });
            nock(MEM1).get(/.*/).times(5).reply(500);
            await Sandbox.get("s1", OPTS);
            await Sandbox.connect("s1", OPTS);
            expect(seen).toEqual(["/v2/sandboxes/s1", "/v2/sandboxes/s1"]);
        });

        it("getSession raises the sandbox NotFoundError", async () => {
            api().get("/v2/sandboxes/nope").reply(404, { message: "no sandbox" });
            await expect((Sandbox.get("nope", OPTS) as Promise<AgentSandbox>)).rejects.toBeInstanceOf(NotFoundError);
        });
    });

    describe("connect", () => {
        it("returns an AgentSandbox when the record has an agent", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await Sandbox.connect("s1", OPTS);
            expect(box).toBeInstanceOf(AgentSandbox);
        });

        it("returns a bare Sandbox without an agent", async () => {
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: sandboxInfo() });
            expect((await Sandbox.connect("sb-1", OPTS)).kind).toBe("sandbox");
        });

        it("resumes a paused agent sandbox", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: { ...sandboxInfo("s1", AGENT_REC), state: "SANDBOX_STATE_PAUSED" } });
            api().post("/v2/sandboxes/s1/resume").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await Sandbox.connect("s1", OPTS);
            expect(box.kind).toBe("session");
            expect(nock.pendingMocks()).toEqual([]);
        });
    });

    describe("list", () => {
        it("returns bare sandboxes and agent sandboxes from one request", async () => {
            api().get("/v2/sandboxes").reply(200, { sandboxes: [sandboxInfo("a"), sandboxInfo("b", AGENT_REC), sandboxInfo("c")] });
            const seen: [string, string][] = [];
            for await (const s of Sandbox.list(OPTS)) seen.push([s.sandboxId, s.kind]);
            expect(seen).toEqual([
                ["a", "sandbox"],
                ["b", "session"],
                ["c", "sandbox"],
            ]);
            expect(nock.isDone()).toBe(true);
        });

        it("nextItems wraps each page item and paginates", async () => {
            api().get("/v2/sandboxes").query({ page_size: "1" }).reply(200, { sandboxes: [sandboxInfo("a", AGENT_REC)], next_page_token: "t2" });
            api().get("/v2/sandboxes").query({ page_size: "1", page_token: "t2" }).reply(200, { sandboxes: [sandboxInfo("b")] });
            const pages = Sandbox.list({ ...OPTS, limit: 1 });
            const first = await pages.nextItems();
            expect(first[0]).toBeInstanceOf(AgentSandbox);
            expect(pages.hasNext).toBe(true);
            expect((await pages.nextItems())[0].kind).toBe("sandbox");
            expect(pages.hasNext).toBe(false);
        });

        it.each([{ status: "SESSION_STATUS_READY" }, { search: "x" }])(
            "refuses %j with a message that says list() returns AgentSandbox objects, before any request",
            (extra) => {
                expect(() => Sandbox.list({ ...OPTS, ...extra } as never)).toThrow(UnsupportedError);
                expect(() => Sandbox.list({ ...OPTS, ...extra } as never)).toThrow(/returns an AgentSandbox/);
                expect(nock.pendingMocks()).toEqual([]);
            },
        );

        it("refuses unknown options", () => {
            expect(() => Sandbox.list({ ...OPTS, nope: 1 } as never)).toThrow(/unsupported option nope/);
        });
    });

    describe("a bare sandbox blocks session operations", () => {
        async function bare() {
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: sandboxInfo() });
            return Sandbox.get("sb-1", OPTS);
        }

        it("`agent` does not throw: its calls reject with UnsupportedError before any request", async () => {
            const sbx = await bare();
            expect(() => sbx.agent).not.toThrow();
            await expect(sbx.agent.run("hi")).rejects.toThrow(UnsupportedError);
            await expect(sbx.agent.files.write("a", "b")).rejects.toThrow(/Sandbox\.create\(\{ manifest \}\)/);
            await expect(sbx.agent("codex")).rejects.toThrow(UnsupportedError);
            await expect(sbx.agent.exec("ls")).rejects.toThrow(/has no agent/);
            await expect(sbx.agent.pause()).rejects.toThrow(/has no agent/);
            await expect(sbx.agent.spawn("ls")).rejects.toThrow(/has no agent/);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("`agent.send` on a bare sandbox rejects with UnsupportedError", async () => {
            const sbx = await bare();
            await expect(sbx.agent.send("hi")).rejects.toThrow(UnsupportedError);
        });

        it("exec stays on the sandbox API", async () => {
            const sbx = await bare();
            api()
                .post("/v2/sandboxes/sb-1/exec")
                .reply(200, JSON.stringify({ result: { stdout: Buffer.from("hi\n").toString("base64") } }) + "\n" + JSON.stringify({ result: { exit: { duration_ms: "1" } } }) + "\n", {
                    "Content-Type": "application/json",
                });
            expect((await sbx.exec("echo hi")).stdout).toBe("hi\n");
        });
    });

    describe("triggers", () => {
        const CRON = { trigger: { trigger_id: "t1", kind: "cron", name: "n", cron: { cron_expr: "0 * * * *", timezone: "UTC" } } };
        const capture = () => {
            const seen: { body?: Record<string, unknown> } = {};
            return { seen, body: (b: Record<string, unknown>) => ((seen.body = b), true) };
        };

        it("Sandbox.trigger with `agent` starts a fresh session per run, from the built manifest", async () => {
            const c = capture();
            trig().post("/v2/harness-runtime/triggers", c.body).reply(201, CRON);
            const t = await Sandbox.trigger({
                ...OPTS,
                name: "docs-sync",
                prompt: "Sync the docs",
                cron: "0 * * * *",
                agent: new Agent("opencode", { model: "m", secrets: { OPENAI_API_KEY: "k" } }),
                output: { email: "me@example.com" },
            });
            expect(t.id).toBe("t1");
            expect(c.seen.body).toMatchObject({
                kind: "cron",
                name: "docs-sync",
                session_mode: "fresh",
                prompt_template: "Sync the docs",
                cron: { cron_expr: "0 * * * *", timezone: "UTC" }, // timezone defaults to UTC
                output: { mode: "email", email: "me@example.com" },
            });
            expect(JSON.parse(String(c.seen.body?.session_template))).toEqual({
                harness: "opencode",
                env: { HARNESS_INFERENCE_MODEL: "m" },
                secrets: { OPENAI_API_KEY: "k" },
            });
        });

        it("Sandbox.trigger with a manifest and a webhook returns the handle and the one-time setup", async () => {
            const c = capture();
            trig()
                .post("/v2/harness-runtime/triggers", c.body)
                .reply(201, {
                    trigger: { trigger_id: "t2", kind: "webhook", webhook: { provider: "github", webhook_url: "https://hook" } },
                    webhook_secret: "s3cret",
                })
                .get("/v2/harness-runtime/webhook-providers")
                .reply(200, { providers: [{ key: "github", display_name: "GitHub" }] });
            const { trigger, setup } = await Sandbox.trigger({ ...OPTS, name: "pr", prompt: "Review {{payload}}", webhook: "github", manifest: AGENT });
            expect(trigger.id).toBe("t2");
            expect(setup.secret).toBe("s3cret");
            expect(setup.url).toBe("https://hook");
            expect(c.seen.body).toMatchObject({ kind: "webhook", session_mode: "fresh", webhook: { provider: "github" } });
        });

        it.each([
            ["neither cron nor webhook", { name: "n", prompt: "p", agent: AGENT }, /`cron` \(a schedule\) or `webhook`/],
            ["both cron and webhook", { name: "n", prompt: "p", cron: "* * * * *", webhook: "custom", agent: AGENT }, /not both or neither/],
            ["no agent or manifest", { name: "n", prompt: "p", cron: "* * * * *" }, /pass `agent` or `manifest`/],
            ["both agent and manifest", { name: "n", prompt: "p", cron: "* * * * *", agent: AGENT, manifest: AGENT }, /`agent` or `manifest`, not both/],
            ["an agent that runs no agent", { name: "n", prompt: "p", cron: "* * * * *", agent: { harness: "sandbox" } }, /must name an agent/],
            ["a missing name", { prompt: "p", cron: "* * * * *", agent: AGENT }, /`name` is required/],
            ["a bad webhook provider", { name: "n", prompt: "p", webhook: "svn", agent: AGENT }, /must be "github", "gitlab" or "custom"/],
            ["an unknown option", { name: "n", prompt: "p", cron: "* * * * *", agent: AGENT, schedule: "x" }, /unsupported option schedule/],
        ])("Sandbox.trigger refuses %s, before any request", async (_label, opts, message) => {
            await expect(Sandbox.trigger({ ...OPTS, ...opts } as never)).rejects.toThrow(message);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("Sandbox.trigger maps a harness failure to a sandbox error", async () => {
            trig().post("/v2/harness-runtime/triggers").reply(409, { message: "name taken" });
            const err = await Sandbox.trigger({ ...OPTS, name: "n", prompt: "p", cron: "* * * * *", agent: AGENT }).catch((e) => e);
            expect(err).toBeInstanceOf(ConflictError);
        });

        it("box.trigger binds the trigger to the session (reuse mode)", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await (Sandbox.get("s1", OPTS) as Promise<AgentSandbox>);
            const c = capture();
            trig().post("/v2/harness-runtime/triggers", c.body).reply(201, CRON);
            const t = await box.trigger({ name: "n", prompt: "p", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" });
            expect(t.id).toBe("t1");
            expect(c.seen.body).toMatchObject({
                kind: "cron",
                session_mode: "reuse",
                bound_session_id: "s1",
                cron: { cron_expr: "0 9 * * 1-5", timezone: "Asia/Kolkata" },
            });
            expect(c.seen.body).not.toHaveProperty("session_template");
        });

        it("box.trigger with pause: true pauses the sandbox first", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await (Sandbox.get("s1", OPTS) as Promise<AgentSandbox>);
            const order: string[] = [];
            api()
                .post("/v2/sandboxes/s1/pause")
                .reply(200, () => (order.push("pause"), { sandbox: sandboxInfo("s1") }));
            trig()
                .post("/v2/harness-runtime/triggers")
                .reply(201, () => (order.push("trigger"), CRON));
            await box.trigger({ name: "n", prompt: "p", cron: "* * * * *", pause: true });
            expect(order).toEqual(["pause", "trigger"]);
        });

        it("box.trigger without pause does not pause", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await (Sandbox.get("s1", OPTS) as Promise<AgentSandbox>);
            trig().post("/v2/harness-runtime/triggers").reply(201, CRON);
            await box.trigger({ name: "n", prompt: "p", cron: "* * * * *" });
            expect(nock.isDone()).toBe(true); // no pause interceptor was set, so none was sent
        });

        it("box.trigger refuses a bad request before pausing or sending anything", async () => {
            api().get("/v2/sandboxes/s1").reply(200, { sandbox: sandboxInfo("s1", AGENT_REC) });
            const box = await (Sandbox.get("s1", OPTS) as Promise<AgentSandbox>);
            await expect(box.trigger({ name: "n", prompt: "p", pause: true } as never)).rejects.toThrow(/`cron` \(a schedule\) or `webhook`/);
            await expect(box.trigger({ name: "n", prompt: "p", cron: "* * * * *", manifest: AGENT } as never)).rejects.toThrow(/unsupported option manifest/);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("a bare sandbox has no trigger", async () => {
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: sandboxInfo() });
            const bare = await Sandbox.get("sb-1", OPTS);
            expect((bare as unknown as { trigger?: unknown }).trigger).toBeUndefined();
        });
    });

    describe("an agent sandbox", () => {
        async function agent() {
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: sandboxInfo("sb-1", AGENT_REC) });
            return (Sandbox.get("sb-1", OPTS) as Promise<AgentSandbox>);
        }
        const toBase64 = (t: string) => Buffer.from(t).toString("base64");

        it("box.exec is the bare sandbox exec: env and stdin are allowed", async () => {
            const box = await agent();
            let body: Record<string, unknown> = {};
            api()
                .post("/v2/sandboxes/sb-1/exec", (b) => ((body = b), true))
                .reply(200, JSON.stringify({ result: { stdout: toBase64("hi\n") } }) + "\n" + JSON.stringify({ result: { exit: { duration_ms: "1" } } }) + "\n", {
                    "Content-Type": "application/json",
                });
            const r = await box.exec("echo hi", { env: { CI: "1" }, stdin: "in" });
            expect(r.stdout).toBe("hi\n");
            expect(JSON.stringify(body)).toContain("CI");
            expect(nock.isDone()).toBe(true);
        });

        it("the bare members are the sandbox's own, not refused", async () => {
            const box = await agent();
            expect(box.processes).toBe(box.commands);
            expect(typeof box.files.upload).toBe("function");
            expect(typeof box.spawn).toBe("function");
            expect(typeof box.execStream).toBe("function");
            api().get("/v2/sandboxes/sb-1").times(2).reply(200, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_PAUSED" } });
            expect(await box.isRunning()).toBe(false);
            expect((await box.getInfo()).state).toBe("SANDBOX_STATE_PAUSED");
            expect(box.status).toBe("SANDBOX_STATE_PAUSED");
        });

        it("createSnapshot, rollback and files.list use the bare sandbox routes", async () => {
            const box = await agent();
            api()
                .post("/v2/sandboxes/sb-1/snapshots")
                .reply(202, { snapshot: { snapshot_id: "snap-1", sandbox_id: "sb-1", state: "SNAPSHOT_STATE_CREATING" } })
                .post("/v2/sandboxes/sb-1/rollback", (b) => (b as { snapshot_id?: string }).snapshot_id === "snap-1")
                .reply(200, { sandbox: sandboxInfo() })
                .get("/v2/sandboxes/sb-1/files/list")
                .query(true)
                .reply(200, { entries: [] });
            expect((await box.createSnapshot()).snapshotId).toBe("snap-1");
            await box.rollback("snap-1");
            expect(await box.files.list("/workspace")).toEqual([]);
            expect(nock.isDone()).toBe(true);
        });

        it("fork gives agent sandboxes", async () => {
            const box = await agent();
            api()
                .post("/v2/sandboxes/sb-1/fork")
                .reply(200, { forks: [{ sandbox: { sandbox_id: "sb-2", state: "SANDBOX_STATE_RUNNING", snapshot_id: "sn" } }] });
            const [f] = await box.fork();
            expect(f!.sandbox).toBeInstanceOf(AgentSandbox);
            expect(f!.sandbox!.sessionId).toBe("sb-2");
            expect(f!.snapshotId).toBe("sn");
        });

        it("agent.send posts the text to agent/runs and resolves the run id, with no idempotency key", async () => {
            const box = await agent();
            let body: unknown;
            let key: unknown = "unset";
            api()
                .post(`${AGENT_ROUTE}/runs`, (b) => ((body = b), true))
                .reply(function () {
                    key = this.req.headers["idempotency-key"];
                    return [200, { run_id: "r1" }];
                });
            expect(await box.agent.send("hi")).toBe("r1");
            expect(body).toEqual({ text: "hi" });
            expect(key).toBeUndefined();
        });

        it("agent.run attaches to agent/events, posts the prompt, and follows that run to its end", async () => {
            const box = await agent();
            const seen: string[] = [];
            api()
                .get(`${AGENT_ROUTE}/events`)
                .query(true)
                .reply(
                    200,
                    sse(
                        frame("", "stream.state", { state: "live" }).replace("id: \n", ""),
                        ": keepalive\n\n",
                        frame("01A", "run.token_delta", { text: "he" }, "other"),
                        frame("01B", "run.token_delta", { text: "he" }, "r1"),
                        frame("01B", "run.token_delta", { text: "he" }, "r1"), // an at-least-once repeat is dropped
                        frame("01C", "run.token_delta", { text: "llo" }, "r1"),
                        frame("01D", "run.completed", { total_tokens_in: 1, total_tokens_out: 2, run_cost_micros: 3 }, "r1"),
                    ),
                    SSE,
                )
                .post(`${AGENT_ROUTE}/runs`)
                .reply(200, { run_id: "r1" });
            const r = await box.agent.run("go", { onText: (t) => seen.push(t) });
            expect(r).toMatchObject({ runId: "r1", status: "completed", text: "hello", usage: { tokensIn: 1, tokensOut: 2, costMicros: 3 } });
            expect(seen).toEqual(["he", "llo"]);
        });

        it("agent.run answers an approval through agent/approvals", async () => {
            const box = await agent();
            let approved: unknown;
            api()
                .get(`${AGENT_ROUTE}/events`)
                .query(true)
                .reply(
                    200,
                    sse(
                        frame("01A", "stream.state", { state: "live" }),
                        frame("01B", "run.human_input_requested", { hitl_id: "h1", payload: { category: "permission", tool_name: "bash" } }, "r1"),
                        frame("01C", "run.completed", {}, "r1"),
                    ),
                    SSE,
                )
                .post(`${AGENT_ROUTE}/runs`)
                .reply(200, { run_id: "r1" })
                .post(`${AGENT_ROUTE}/approvals/h1`, (b) => ((approved = b), true))
                .reply(204);
            let tool: string | undefined;
            await box.agent.run("go", { onApproval: (req) => ((tool = req.tool), req.approve("ok")) });
            expect(tool).toBe("bash");
            expect(approved).toMatchObject({ outcome: "HITL_OUTCOME_APPROVE", reason: "ok", source: "RESOLUTION_SOURCE_OUT_OF_BAND" });
        });

        it("agent.history reads agent/events with replay_only and the cursor, and drops the stream.state frame", async () => {
            const box = await agent();
            let query: Record<string, unknown> = {};
            api()
                .get(`${AGENT_ROUTE}/events`)
                .query((q) => ((query = q), true))
                .reply(200, sse(frame("", "stream.state", { state: "catching_up", truncated: true }), frame("01A", "run.log", {}, "r1")), SSE);
            const h = await box.agent.history({ from: "01Z" });
            expect(query).toMatchObject({ replay_only: "true", replay_from: "01Z" });
            expect(h.truncated).toBe(true);
            expect(h.events.map((e) => e.eventId)).toEqual(["01A"]);
        });

        it("agent.events maps a stream error to a sandbox error (404 on a box without an agent)", async () => {
            const box = await agent();
            api().get(`${AGENT_ROUTE}/events`).query(true).reply(404, { id: "not_found", message: "session not found" });
            const err = await box.agent.events().next().catch((e) => e);
            expect(err).toBeInstanceOf(NotFoundError);
            expect(err.message).toMatch(/session not found/);
        });

        it("agent.cancel posts to agent/cancel and maps the outcome", async () => {
            const box = await agent();
            const handle = box.agent();
            expect(handle).toBeInstanceOf(AgentHandle);
            let body: unknown;
            api().post(`${AGENT_ROUTE}/cancel`, (b) => ((body = b), true)).reply(200, { outcome: "acked" });
            expect(await box.agent.cancel("r1")).toBe("acked");
            expect(body).toEqual({ run_id: "r1" });
            api().post(`${AGENT_ROUTE}/cancel`).reply(200, { outcome: "no_turn" });
            expect(await handle.cancel()).toBe("no_turn");
            api().post(`${AGENT_ROUTE}/cancel`).reply(409, { message: "paused" });
            expect(await handle.cancel()).toBe("no_turn");
        });

        it("agent has the agent calls and no sandbox calls, and the box has no run, send or events", async () => {
            const box = await agent();
            const handle = box.agent() as unknown as Record<string, unknown>;
            for (const name of ["run", "send", "events", "history", "cancel", "resolveApproval"]) expect(typeof handle[name]).toBe("function");
            for (const name of ["exec", "files", "pause", "kill"]) expect(name in handle).toBe(false);
            for (const name of ["run", "send", "events", "waitUntilReady"]) expect((box as unknown as Record<string, unknown>)[name]).toBeUndefined();
        });

        it("box.pause and box.resume are the sandbox routes", async () => {
            const box = await agent();
            api()
                .post("/v2/sandboxes/sb-1/pause")
                .reply(200, { sandbox: { ...sandboxInfo(), state: "SANDBOX_STATE_PAUSED" } })
                .post("/v2/sandboxes/sb-1/resume")
                .reply(200, { sandbox: sandboxInfo() });
            expect((await box.pause()).state).toBe("SANDBOX_STATE_PAUSED");
            expect((await box.resume()).state).toBe("SANDBOX_STATE_RUNNING");
        });

        it("kill deletes the sandbox only, and is false when it is gone", async () => {
            const box = await agent();
            api().delete("/v2/sandboxes/sb-1").reply(204);
            expect(await box.kill()).toBe(true);
            api().delete("/v2/sandboxes/sb-1").reply(404, { id: "not_found", message: "gone" });
            expect(await box.kill()).toBe(false);
            expect(nock.pendingMocks()).toEqual([]); // no harness session or config call is mocked, so none was made
        });

        it("delete is kill, and refuses purgeHistory before any request", async () => {
            const box = await agent();
            await expect(box.delete({ purgeHistory: true })).rejects.toBeInstanceOf(UnsupportedError);
            api().delete("/v2/sandboxes/sb-1").reply(204);
            expect(await box.delete()).toBe(true);
        });

        it("`await using` deletes the sandbox at scope exit", async () => {
            api().post("/v2/sandboxes").reply(201, { sandbox: sandboxInfo() });
            const scope = api().delete("/v2/sandboxes/sb-1").reply(204);
            {
                await using box = await Sandbox.create({ ...OPTS, manifest: AGENT });
                expect(box.sessionId).toBe("sb-1");
            }
            expect(scope.isDone()).toBe(true);
        });
    });
});
