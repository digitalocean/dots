import nock from "nock";
import { DEFAULT_PREVIEW_PORTS, Sandbox, SandboxError, SandboxTimeoutError } from "../../src/dots/sandbox/index.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });
const sbx = (extra = {}) => ({ sandbox_id: "sb-1", template: "coding-base", state: "SANDBOX_STATE_RUNNING", ...extra });
const ingress = (state = "INGRESS_URL_STATE_READY", port = 3000) => ({
    ingress_url: {
        ingress_url_id: "iu-1",
        sandbox_id: "sb-1",
        port,
        url: `https://iu-1.ric1.sandbox.example.com`,
        state,
        created_at: "2026-12-08T08:52:38Z",
    },
});

describe("ingress ports and preview URLs", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());

    it("create sends ingress_ports", async () => {
        api()
            .post("/v2/sandboxes", (b) => JSON.stringify(b.ingress_ports) === "[3000,5173]")
            .reply(201, { sandbox: sbx() });
        await Sandbox.create({ ...OPTS, ingressPorts: [3000, 5173] });
        expect(nock.isDone()).toBe(true);
    });

    it("create leaves ingress_ports out by default so the API picks its defaults", async () => {
        api()
            .post("/v2/sandboxes", (b) => !("ingress_ports" in b))
            .reply(201, { sandbox: sbx() });
        await Sandbox.create(OPTS);
        expect(nock.isDone()).toBe(true);
        expect(DEFAULT_PREVIEW_PORTS).toEqual([8642, 8080, 9090, 8000, 9000]);
    });

    it("create refuses bad ports before any request", async () => {
        for (const ports of [[80], [1023], [65536], [3000.5], [3000, 3000], [3000, 3001, 3002, 3003, 3004, 3005], [8443]]) {
            await expect(Sandbox.create({ ...OPTS, ingressPorts: ports })).rejects.toThrow(SandboxError);
        }
        expect(nock.pendingMocks()).toHaveLength(0);
    });

    it("expose returns the URL once it is ready", async () => {
        api().post("/v2/sandboxes").reply(201, { sandbox: sbx() });
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: 3000 }).reply(200, ingress("INGRESS_URL_STATE_PENDING"));
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: 3000 }).reply(200, ingress());
        const sandbox = await Sandbox.create({ ...OPTS, ingressPorts: [3000] });
        const site = await sandbox.expose(3000, { pollIntervalMs: 1 });
        expect(site.url).toBe("https://iu-1.ric1.sandbox.example.com");
        expect(site.port).toBe(3000);
        expect(site.sandboxId).toBe("sb-1");
        expect(site.ready).toBe(true);
        expect(site.info.createdAt).toBeInstanceOf(Date);
    });

    it("expose with wait: false returns a pending URL that waitUntilReady completes", async () => {
        api().post("/v2/sandboxes").reply(201, { sandbox: sbx() });
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: 8080 }).reply(200, ingress("INGRESS_URL_STATE_PENDING", 8080));
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: 8080 }).reply(200, ingress("INGRESS_URL_STATE_READY", 8080));
        const sandbox = await Sandbox.create(OPTS);
        const site = await sandbox.expose(8080, { wait: false });
        expect(site.ready).toBe(false);
        expect(site.state).toBe("INGRESS_URL_STATE_PENDING");
        await site.waitUntilReady({ pollIntervalMs: 1 });
        expect(site.ready).toBe(true);
    });

    it("expose raises SandboxTimeoutError when the URL never becomes ready", async () => {
        api().post("/v2/sandboxes").reply(201, { sandbox: sbx() });
        api().get("/v2/sandboxes/sb-1/ingress").query({ port: 3000 }).times(50).reply(200, ingress("INGRESS_URL_STATE_PENDING"));
        const sandbox = await Sandbox.create(OPTS);
        await expect(sandbox.expose(3000, { timeoutMs: 20, pollIntervalMs: 5 })).rejects.toThrow(SandboxTimeoutError);
    });

    it("expose refuses a bad port before any request and maps API errors", async () => {
        api().post("/v2/sandboxes").reply(201, { sandbox: sbx() });
        const sandbox = await Sandbox.create(OPTS);
        await expect(sandbox.expose(80)).rejects.toThrow(SandboxError);
        api()
            .get("/v2/sandboxes/sb-1/ingress")
            .query({ port: 4000 })
            .reply(400, { id: "bad_request", message: "port 4000 is not one of the sandbox's ingress_ports" });
        await expect(sandbox.expose(4000)).rejects.toThrow(/ingress_ports/);
    });
});
