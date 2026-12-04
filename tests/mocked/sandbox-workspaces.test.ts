import nock from "nock";
import { ConflictError, NotFoundError, Sandbox, SandboxClient, SandboxError, Workspace } from "../../src/dots/sandbox/index.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });
const ws = (state = "WORKSPACE_STATE_AVAILABLE", id = "ws-1") => ({
    workspace_id: id,
    name: "my-data",
    size_limit_gib: 1,
    state,
    attached_sandbox_id: "",
    last_saved_at: "2026-11-20T12:30:00Z",
    created_at: "2026-11-20T12:00:00Z",
});
const sbx = (extra = {}) => ({ sandbox_id: "sb-1", template: "coding-base", state: "SANDBOX_STATE_RUNNING", ...extra });

describe("Workspace", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());

    it("create sends name and size and returns a Workspace", async () => {
        api().post("/v2/sandboxes/workspaces", { name: "my-data", size_limit_gib: 1 }).reply(201, { workspace: ws("WORKSPACE_STATE_CREATING") });
        const w = await Workspace.create({ ...OPTS, sizeLimitGib: 1, name: "my-data" });
        expect(w.workspaceId).toBe("ws-1");
        expect(w.name).toBe("my-data");
        expect(w.sizeLimitGib).toBe(1);
        expect(w.state).toBe("WORKSPACE_STATE_CREATING");
        expect(w.attachedSandboxId).toBeUndefined();
        expect(w.info.lastSavedAt).toBeInstanceOf(Date);
        expect(w.info.createdAt).toBeInstanceOf(Date);
    });

    it("create works without a name", async () => {
        api().post("/v2/sandboxes/workspaces", { size_limit_gib: 100 }).reply(201, { workspace: ws() });
        await Workspace.create({ ...OPTS, sizeLimitGib: 100 });
        expect(nock.isDone()).toBe(true);
    });

    it("create validates before sending", async () => {
        for (const sizeLimitGib of [0, 101, 1.5, NaN, undefined as never]) {
            await expect(Workspace.create({ ...OPTS, sizeLimitGib })).rejects.toThrow(/sizeLimitGib/);
        }
        await expect(Workspace.create({ ...OPTS, sizeLimitGib: 1, bogus: 1 } as Parameters<typeof Workspace.create>[0])).rejects.toThrow(/unsupported option bogus/);
        expect(nock.pendingMocks()).toEqual([]);
    });

    it("create raises a typed error on 422", async () => {
        api().post("/v2/sandboxes/workspaces").reply(422, { id: "unprocessable_entity", message: "bad size", request_id: "r" });
        const err = await Workspace.create({ ...OPTS, sizeLimitGib: 1 }).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.status).toBe(422);
    });

    it("get returns the workspace and raises NotFoundError for an unknown id", async () => {
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: { ...ws("WORKSPACE_STATE_ATTACHED"), attached_sandbox_id: "sb-1" } });
        const w = await Workspace.get("ws-1", OPTS);
        expect(w.state).toBe("WORKSPACE_STATE_ATTACHED");
        expect(w.attachedSandboxId).toBe("sb-1");
        api().get("/v2/sandboxes/workspaces/nope").reply(404, { id: "not_found", message: "no workspace", request_id: "r" });
        await expect(Workspace.get("nope", OPTS)).rejects.toBeInstanceOf(NotFoundError);
        await expect(Workspace.get(" ", OPTS)).rejects.toBeInstanceOf(SandboxError);
    });

    it("delete resolves true, false when gone, and raises ConflictError when attached", async () => {
        api().delete("/v2/sandboxes/workspaces/ws-1").reply(204);
        expect(await Workspace.delete("ws-1", OPTS)).toBe(true);
        api().delete("/v2/sandboxes/workspaces/gone").reply(404, { id: "not_found", message: "gone" });
        expect(await Workspace.delete("gone", OPTS)).toBe(false);
        api().delete("/v2/sandboxes/workspaces/busy").reply(409, { id: "conflict", message: "attached", request_id: "r" });
        await expect(Workspace.delete("busy", OPTS)).rejects.toBeInstanceOf(ConflictError);
        await expect(Workspace.delete("", OPTS)).rejects.toBeInstanceOf(SandboxError);
    });

    it("instance delete uses the workspace id", async () => {
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws() });
        const w = await Workspace.get("ws-1", OPTS);
        api().delete("/v2/sandboxes/workspaces/ws-1").reply(204);
        expect(await w.delete()).toBe(true);
    });

    it("list walks every page, filters by state and passes the page size", async () => {
        api()
            .get("/v2/sandboxes/workspaces")
            .query({ state: "WORKSPACE_STATE_AVAILABLE", page_size: "1" })
            .reply(200, { workspaces: [ws("WORKSPACE_STATE_AVAILABLE", "a")], next_page_token: "t2" });
        api()
            .get("/v2/sandboxes/workspaces")
            .query({ state: "WORKSPACE_STATE_AVAILABLE", page_size: "1", page_token: "t2" })
            .reply(200, { workspaces: [ws("WORKSPACE_STATE_AVAILABLE", "b")], next_page_token: "" });
        const ids: string[] = [];
        for await (const w of Workspace.list({ ...OPTS, state: "WORKSPACE_STATE_AVAILABLE", pageSize: 1 })) ids.push(w.workspaceId);
        expect(ids).toEqual(["a", "b"]);
    });

    it("list reads one page with nextItems and resumes from a token", async () => {
        api().get("/v2/sandboxes/workspaces").reply(200, { workspaces: [ws()], next_page_token: "t2" });
        const pages = Workspace.list(OPTS);
        expect((await pages.nextItems()).length).toBe(1);
        expect(pages.nextToken).toBe("t2");
        api().get("/v2/sandboxes/workspaces").query({ page_token: "t2" }).reply(200, { workspaces: [] });
        expect(await Workspace.list({ ...OPTS, nextToken: "t2" }).nextItems()).toEqual([]);
        expect(() => Workspace.list({ ...OPTS, limit: 1 } as Parameters<typeof Workspace.list>[0])).toThrow(/unsupported option limit/);
    });

    it("waitUntilAvailable reads fresh state, polls through RELEASING and raises on FAILED or timeout", async () => {
        // The held state says AVAILABLE, but the API says RELEASING: the wait must not trust the held state.
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws("WORKSPACE_STATE_AVAILABLE") });
        const w = await Workspace.get("ws-1", OPTS);
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws("WORKSPACE_STATE_RELEASING") });
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws("WORKSPACE_STATE_RELEASING") });
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws("WORKSPACE_STATE_AVAILABLE") });
        await w.waitUntilAvailable({ pollIntervalMs: 1 });
        expect(w.state).toBe("WORKSPACE_STATE_AVAILABLE");
        expect(nock.isDone()).toBe(true);

        api().get("/v2/sandboxes/workspaces/ws-2").times(2).reply(200, { workspace: ws("WORKSPACE_STATE_FAILED", "ws-2") });
        const failed = await Workspace.get("ws-2", OPTS);
        await expect(failed.waitUntilAvailable()).rejects.toThrow(/failed/);

        api().get("/v2/sandboxes/workspaces/ws-3").times(2).reply(200, { workspace: ws("WORKSPACE_STATE_RELEASING", "ws-3") });
        const slow = await Workspace.get("ws-3", OPTS);
        await expect(slow.waitUntilAvailable({ timeoutMs: 0 })).rejects.toThrow(/not available in time/);
    });

    it("SandboxClient.Workspace binds the connection options", async () => {
        const client = new SandboxClient(OPTS);
        api().post("/v2/sandboxes/workspaces", { size_limit_gib: 2 }).reply(201, { workspace: ws() });
        expect((await client.Workspace.create({ sizeLimitGib: 2 })).workspaceId).toBe("ws-1");
        api().get("/v2/sandboxes/workspaces/ws-1").reply(200, { workspace: ws() });
        await client.Workspace.get("ws-1");
        api().get("/v2/sandboxes/workspaces").reply(200, { workspaces: [ws()] });
        expect((await client.Workspace.list().nextItems()).length).toBe(1);
        api().delete("/v2/sandboxes/workspaces/ws-1").reply(204);
        expect(await client.Workspace.delete("ws-1")).toBe(true);
    });
});

describe("Sandbox.create with workspaceId", () => {
    afterEach(() => nock.cleanAll());

    it("sends workspace_id and returns it on the info", async () => {
        api()
            .post("/v2/sandboxes", { template: "coding-base", size_slug: "mars-2vcpu-4gb", workspace_id: "ws-1" })
            .reply(201, { sandbox: sbx({ workspace_id: "ws-1" }) });
        const sb = await Sandbox.create({ ...OPTS, workspaceId: "ws-1" });
        expect(sb.info.workspaceId).toBe("ws-1");
    });

    it("rejects empty ids and bad combinations before sending", async () => {
        await expect(Sandbox.create({ ...OPTS, workspaceId: " " })).rejects.toThrow(/workspaceId/);
        await expect(Sandbox.create({ ...OPTS, workspaceId: "ws-1", restoreFromSnapshotId: "snap-1" })).rejects.toThrow(/workspaceId.*restoreFromSnapshotId/);
        const mount = { path: "/workspace/data", bucket: "b", endpoint: "https://nyc3.digitaloceanspaces.com", accessKey: "a", secretKey: "s" };
        const err = await Sandbox.create({ ...OPTS, workspaceId: "ws-1", mounts: [mount] }).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err.message).toMatch(/workspaceId.*mounts/);
        expect(nock.pendingMocks()).toEqual([]);
    });
});
