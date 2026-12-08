import nock from "nock";
import {
    AuthenticationError,
    ConflictError,
    InvalidRequestError,
    NotFoundError,
    Sandbox,
    SandboxClient,
    SandboxError,
} from "../../src/dots/sandbox/index.js";
import { gatewayRetry } from "../../src/dots/sandbox/config.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const raw = (id: string, state = "SANDBOX_STATE_RUNNING") => ({
    sandbox_id: id,
    template: "coding-base",
    state,
    size_slug: "mars-2vcpu-4gb",
    created_at: "2026-11-20T12:00:00Z",
});
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });

describe("Sandbox", () => {
    const env = process.env;
    beforeEach(() => {
        process.env = { ...env };
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => {
        process.env = env;
        nock.cleanAll();
    });

    it("create sends template, size_slug and options, and returns a Sandbox", async () => {
        api()
            .post("/v2/sandboxes", {
                template: "coding-base",
                size_slug: "s-1vcpu-2gb",
                allow_internet_access: false,
                env_vars: { A: "1" },
            })
            .reply(201, { sandbox: raw("sb-1") });
        const sb = await Sandbox.create({
            ...OPTS,
            template: "coding-base",
            size: "s-1vcpu-2gb",
            allowInternetAccess: false,
            envVars: { A: "1" },
        });
        expect(sb.sandboxId).toBe("sb-1");
        expect(sb.state).toBe("SANDBOX_STATE_RUNNING");
        expect(sb.info.createdAt).toBeInstanceOf(Date);
        expect(nock.isDone()).toBe(true);
    });

    it("create defaults the size", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb" }).reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create({ ...OPTS, template: "coding-base" });
        expect(nock.isDone()).toBe(true);
    });

    it("create defaults the template", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb" }).reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create(OPTS);
        expect(nock.isDone()).toBe(true);
    });

    it("create sends the restore id and network with the default template and size", async () => {
        api()
            .post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb", restore_from_snapshot_id: "snap-1", network: { allow_hosts: ["api.github.com"], allow_ips: ["203.0.113.10"] } })
            .reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create({ ...OPTS, restoreFromSnapshotId: "snap-1", network: { allowHosts: ["api.github.com"], allowIps: ["203.0.113.10"] } });
        expect(nock.isDone()).toBe(true);
    });

    it("create sends an explicit size when restoring", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", restore_from_snapshot_id: "snap-1", size_slug: "mars-4vcpu-8gb" }).reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create({ ...OPTS, restoreFromSnapshotId: "snap-1", size: "mars-4vcpu-8gb" });
        expect(nock.isDone()).toBe(true);
    });

    it("rejects bad restore and network combinations before sending", async () => {
        await expect(Sandbox.create({ ...OPTS, restoreFromSnapshotId: " " })).rejects.toThrow(/restoreFromSnapshotId/);
        await expect(Sandbox.create({ ...OPTS, restoreFromSnapshotId: "s", envVars: { A: "1" } })).rejects.toThrow(/envVars/);
        await expect(Sandbox.create({ ...OPTS, network: {} })).rejects.toThrow(/allowHosts, allowIps or vpcUuid/);
        await expect(Sandbox.create({ ...OPTS, network: { allowHosts: ["a.com"] }, allowInternetAccess: false })).rejects.toThrow(/allowInternetAccess/);
    });

    it("create sends mounts and checks them before sending", async () => {
        const mount = { path: "/workspace/data", bucket: "my-bucket", prefix: "data/2026", endpoint: "https://nyc3.digitaloceanspaces.com", readOnly: true, accessKey: "AK", secretKey: "SK" };
        api()
            .post("/v2/sandboxes", {
                template: "coding-base",
                size_slug: "mars-2vcpu-4gb",
                mounts: [{ path: "/workspace/data", bucket: "my-bucket", prefix: "data/2026", endpoint: "https://nyc3.digitaloceanspaces.com", read_only: true, access_key: "AK", secret_key: "SK" }],
            })
            .reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create({ ...OPTS, mounts: [mount] });
        expect(nock.isDone()).toBe(true);

        const ok = { ...mount, readOnly: undefined };
        const bad: Record<string, Parameters<typeof Sandbox.create>[0]> = {
            "outside workspace": { mounts: [{ ...ok, path: "/data" }] },
            "workspace itself": { mounts: [{ ...ok, path: "/workspace" }] },
            "bucket path": { mounts: [{ ...ok, bucket: "b/p" }] },
            "http endpoint": { mounts: [{ ...ok, endpoint: "http://x" }] },
            "no keys": { mounts: [{ ...ok, accessKey: "" }] },
            "with restore": { restoreFromSnapshotId: "s", mounts: [ok] },
            "too many": { mounts: Array(9).fill(ok) },
        };
        for (const [name, o] of Object.entries(bad)) {
            await expect(Sandbox.create({ ...OPTS, ...o })).rejects.toBeInstanceOf(SandboxError);
            expect(name).toBeTruthy();
        }
    });

    it("rollback sends the snapshot id and updates info", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb" }).reply(201, { sandbox: raw("sb-1") });
        const sb = await Sandbox.create(OPTS);
        api().post("/v2/sandboxes/sb-1/rollback", { snapshot_id: "snap-1" }).reply(200, { sandbox: { ...raw("sb-1"), restored_from_snapshot_id: "snap-1" } });
        const info = await sb.rollback("snap-1");
        expect(info.restoredFromSnapshotId).toBe("snap-1");
        expect(sb.info.restoredFromSnapshotId).toBe("snap-1");
        await expect(sb.rollback(" ")).rejects.toBeInstanceOf(SandboxError);
    });

    it("fork returns each result in order", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb" }).reply(201, { sandbox: raw("sb-1") });
        const sb = await Sandbox.create(OPTS);
        api()
            .post("/v2/sandboxes/sb-1/fork", { count: 2 })
            .reply(201, {
                forks: [
                    { sandbox: { sandbox_id: "sb-2", state: "SANDBOX_STATE_RUNNING", size_slug: "mars-2vcpu-4gb", created_at: "2026-11-20T12:00:00Z", snapshot_id: "snap-9" } },
                    { error: { id: "too_many_requests", message: "The team is at its sandbox limit." } },
                ],
            });
        const forks = await sb.fork(2);
        expect(forks).toHaveLength(2);
        expect(forks[0].sandbox?.sandboxId).toBe("sb-2");
        expect(forks[0].sandbox?.template).toBe("coding-base");
        expect(forks[0].snapshotId).toBe("snap-9");
        expect(forks[1].sandbox).toBeUndefined();
        expect(forks[1].error).toEqual({ id: "too_many_requests", message: "The team is at its sandbox limit." });
        for (const n of [0, 5, 1.5]) await expect(sb.fork(n)).rejects.toBeInstanceOf(SandboxError);
    });

    it("fork defaults to one copy", async () => {
        api().post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb" }).reply(201, { sandbox: raw("sb-1") });
        const sb = await Sandbox.create(OPTS);
        api()
            .post("/v2/sandboxes/sb-1/fork", { count: 1 })
            .reply(201, { forks: [{ sandbox: { sandbox_id: "sb-2", state: "SANDBOX_STATE_RUNNING", snapshot_id: "snap-9" } }] });
        expect(await sb.fork()).toHaveLength(1);
        expect(nock.isDone()).toBe(true);
    });

    it("rejects an empty template and unsupported options before sending", async () => {
        await expect(Sandbox.create({ ...OPTS, template: " " })).rejects.toThrow(/template/);
        await expect(Sandbox.create({ ...OPTS, template: "b", timeoutMs: 5 } as Parameters<typeof Sandbox.create>[0])).rejects.toThrow(/unsupported option timeoutMs/);
        await expect(Sandbox.create({ template: "b" })).rejects.toBeInstanceOf(AuthenticationError);
    });

    it("reads the token from DIGITALOCEAN_ACCESS_TOKEN", async () => {
        process.env.DIGITALOCEAN_ACCESS_TOKEN = "test-token";
        api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1") });
        await Sandbox.get("sb-1");
        expect(nock.isDone()).toBe(true);
    });

    it("pause, resume and kill", async () => {
        api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1") });
        const sb = await Sandbox.get("sb-1", OPTS);
        api().post("/v2/sandboxes/sb-1/pause").reply(200, { sandbox: raw("sb-1", "SANDBOX_STATE_PAUSED") });
        expect((await sb.pause()).state).toBe("SANDBOX_STATE_PAUSED");
        api().post("/v2/sandboxes/sb-1/resume").reply(200, { sandbox: raw("sb-1") });
        await sb.resume();
        expect(sb.state).toBe("SANDBOX_STATE_RUNNING");
        api().delete("/v2/sandboxes/sb-1").reply(200, {});
        expect(await sb.kill()).toBe(true);
        expect(nock.isDone()).toBe(true);
    });

    it("kill resolves false when the sandbox is gone", async () => {
        api().delete("/v2/sandboxes/gone").reply(404, { id: "not_found", message: "Sandbox not found for your team." });
        expect(await Sandbox.kill("gone", OPTS)).toBe(false);
    });

    describe("gateway pages", () => {
        const PAGE = "<html>503 Service Unavailable</html>";
        const HTML = { "Content-Type": "text/html" };
        const saved = { ...gatewayRetry };
        beforeEach(() => {
            gatewayRetry.baseDelayMs = 0;
        });
        afterEach(() => {
            Object.assign(gatewayRetry, saved);
        });

        it("kill retries a gateway HTML 503", async () => {
            api().delete("/v2/sandboxes/sb-1").reply(503, PAGE, HTML);
            api().delete("/v2/sandboxes/sb-1").reply(204);
            expect(await Sandbox.kill("sb-1", OPTS)).toBe(true);
            expect(nock.isDone()).toBe(true);
        });

        it("get retries a gateway HTML 502", async () => {
            api().get("/v2/sandboxes/sb-1").reply(502, PAGE, HTML);
            api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1") });
            expect((await Sandbox.get("sb-1", OPTS)).sandboxId).toBe("sb-1");
            expect(nock.isDone()).toBe(true);
        });

        it("kill gives up after the last retry with the typed error", async () => {
            api().delete("/v2/sandboxes/sb-1").times(gatewayRetry.attempts).reply(503, PAGE, HTML);
            const err = await Sandbox.kill("sb-1", OPTS).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(SandboxError);
            expect((err as SandboxError).status).toBe(503);
            expect(nock.isDone()).toBe(true);
        });

        it("create does not retry a gateway HTML 503", async () => {
            // A retried create can start a second, untracked sandbox.
            const scope = api().post("/v2/sandboxes").reply(503, PAGE, HTML);
            const err = await Sandbox.create(OPTS).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(SandboxError);
            expect((err as SandboxError).status).toBe(503);
            expect(scope.isDone()).toBe(true);
            expect(nock.pendingMocks()).toEqual([]);
        });

        it("kill does not retry a gateway HTML 403", async () => {
            api().delete("/v2/sandboxes/sb-1").reply(403, PAGE, HTML);
            const err = await Sandbox.kill("sb-1", OPTS).catch((e: unknown) => e);
            expect((err as SandboxError).status).toBe(403);
        });
    });

    it("connect resumes a paused sandbox", async () => {
        api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1", "SANDBOX_STATE_PAUSED") });
        api().post("/v2/sandboxes/sb-1/resume").reply(200, { sandbox: raw("sb-1") });
        const sb = await Sandbox.connect("sb-1", OPTS);
        expect(await sb.state).toBe("SANDBOX_STATE_RUNNING");
        expect(nock.isDone()).toBe(true);
    });

    it("list walks every page and passes filters", async () => {
        api()
            .get("/v2/sandboxes")
            .query({ page_size: "1", state: "SANDBOX_STATE_RUNNING" })
            .reply(200, { sandboxes: [raw("a")], next_page_token: "t2" });
        api()
            .get("/v2/sandboxes")
            .query({ page_size: "1", page_token: "t2", state: "SANDBOX_STATE_RUNNING" })
            .reply(200, { sandboxes: [raw("b")] });
        const ids: string[] = [];
        for await (const sb of Sandbox.list({ ...OPTS, limit: 1, state: "SANDBOX_STATE_RUNNING" })) ids.push(sb.sandboxId);
        expect(ids).toEqual(["a", "b"]);
    });

    it("list exposes one page at a time", async () => {
        api().get("/v2/sandboxes").reply(200, { sandboxes: [raw("a")], next_page_token: "t2" });
        const pages = Sandbox.list(OPTS);
        expect(pages.hasNext).toBe(true);
        expect((await pages.nextItems()).map((s) => s.sandboxId)).toEqual(["a"]);
        expect(pages.nextToken).toBe("t2");
    });

    it("maps API errors to typed errors", async () => {
        const body = { id: "not_found", message: "Template not found.", request_id: "req-1" };
        api().post("/v2/sandboxes").reply(404, body);
        const err = await Sandbox.create({ ...OPTS, template: "nope" }).catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.status).toBe(404);
        expect(err.requestId).toBe("req-1");
        expect(err.message).toMatch(/Template not found/);

        api().post("/v2/sandboxes/sb-1/pause").reply(400, { id: "bad_request", message: "cannot be paused" });
        await expect(Sandbox.pause("sb-1", OPTS)).rejects.toBeInstanceOf(InvalidRequestError);
        api().post("/v2/sandboxes").reply(409, { id: "conflict", message: "x" });
        await expect(Sandbox.create({ ...OPTS, template: "b" })).rejects.toBeInstanceOf(ConflictError);
        api().get("/v2/sandboxes/x").reply(401, { id: "unauthorized", message: "no" });
        await expect(Sandbox.get("x", OPTS)).rejects.toBeInstanceOf(AuthenticationError);
        expect(new NotFoundError("m")).toBeInstanceOf(SandboxError);
    });

    it("SandboxClient binds options", async () => {
        api().post("/v2/sandboxes").reply(201, { sandbox: raw("sb-1") });
        const sb = await new SandboxClient(OPTS).Sandbox.create({ template: "coding-base" });
        expect(sb.sandboxId).toBe("sb-1");
    });

    it("waitUntilRunning polls a creating sandbox", async () => {
        api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1", "SANDBOX_STATE_CREATING") });
        const sb = await Sandbox.get("sb-1", OPTS);
        api().get("/v2/sandboxes/sb-1").reply(200, { sandbox: raw("sb-1") });
        await sb.waitUntilRunning({ pollIntervalMs: 1 });
        expect(sb.state).toBe("SANDBOX_STATE_RUNNING");
    });

    it("create sends ingressPorts and rejects bad ones before sending", async () => {
        api()
            .post("/v2/sandboxes", {
                template: "coding-base",
                size_slug: "mars-2vcpu-4gb",
                ingress_ports: [8080, 3000],
            })
            .reply(201, { sandbox: raw("sb-1") });
        await Sandbox.create({ ...OPTS, ingressPorts: [8080, 3000] });
        expect(nock.isDone()).toBe(true);

        await expect(Sandbox.create({ ...OPTS, ingressPorts: [8080, 8080] })).rejects.toThrow(/duplicate/);
        await expect(Sandbox.create({ ...OPTS, ingressPorts: [80] })).rejects.toThrow(/between/);
        await expect(Sandbox.create({ ...OPTS, ingressPorts: [4317] })).rejects.toThrow(/reserved/);
        await expect(Sandbox.create({ ...OPTS, ingressPorts: [8080, 3000, 9000, 8000, 9090, 8642] })).rejects.toThrow(/at most/);
    });

    it("getPreviewUrl waits until ready and supports by-id without wait", async () => {
        const pending = {
            ingress_url: {
                ingress_url_id: "iu-1",
                sandbox_id: "sb-1",
                port: 8080,
                url: "https://sb-1.nyc3.sandbox.ondigitalocean.com",
                state: "INGRESS_URL_STATE_PENDING",
                created_at: "2026-12-07T12:00:00Z",
            },
        };
        const ready = {
            ingress_url: { ...pending.ingress_url, state: "INGRESS_URL_STATE_READY" },
        };
        api().post("/v2/sandboxes").reply(201, { sandbox: raw("sb-1") });
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: "8080" }).reply(200, pending);
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: "8080" }).reply(200, ready);
        const sb = await Sandbox.create(OPTS);
        const preview = await sb.getPreviewUrl(8080, { pollIntervalMs: 1 });
        expect(preview.ready).toBe(true);
        expect(preview.url).toMatch(/^https:\/\//);
        expect(preview.port).toBe(8080);

        api().get("/v2/sandboxes/sb-1/ingress").query({ port: "8080" }).reply(200, pending);
        const byId = await Sandbox.getPreviewUrl("sb-1", 8080, { ...OPTS, wait: false });
        expect(byId.ready).toBe(false);
        expect(byId.state).toBe("INGRESS_URL_STATE_PENDING");
        expect(nock.isDone()).toBe(true);
    });

    it("getPreviewUrl maps HTTP errors", async () => {
        api()
            .get("/v2/sandboxes/sb-1/ingress")
            .query({ port: "3001" })
            .reply(400, {
                id: "invalid_argument",
                message: "port 3001 is not one of the sandbox's ingress_ports",
            });
        await expect(Sandbox.getPreviewUrl("sb-1", 3001, { ...OPTS, wait: false })).rejects.toBeInstanceOf(InvalidRequestError);
    });
});
