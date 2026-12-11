import nock from "nock";
import { Sandbox, Workspace } from "../../src/dots/sandbox/index.js";

const API = "https://sandbox.test";
const OPTS = { token: "test-token", apiUrl: API };
const sandboxInfo = { sandbox_id: "sb-1", template: "coding-base", state: "SANDBOX_STATE_RUNNING", size_slug: "mars-2vcpu-4gb" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("Idempotency-Key", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());

    it("create sends a new UUID per call by default and honors yours", async () => {
        const keys: (string | undefined)[] = [];
        nock(API)
            .post("/v2/sandboxes")
            .times(3)
            .reply(function () {
                keys.push(this.req.headers["idempotency-key"] as string | undefined);
                return [201, { sandbox: sandboxInfo }];
            });
        await Sandbox.create(OPTS);
        await Sandbox.create(OPTS);
        await Sandbox.create({ ...OPTS, idempotencyKey: "mine" });
        expect(keys[0]).toMatch(UUID);
        expect(keys[1]).toMatch(UUID);
        expect(keys[0]).not.toBe(keys[1]);
        expect(keys[2]).toBe("mine");
    });

    it("fork and rollback send no key unless asked", async () => {
        const keys: Record<string, (string | undefined)[]> = { fork: [], rollback: [] };
        nock(API).post("/v2/sandboxes").reply(201, { sandbox: sandboxInfo });
        nock(API)
            .post("/v2/sandboxes/sb-1/fork")
            .times(2)
            .reply(function () {
                keys.fork.push(this.req.headers["idempotency-key"] as string | undefined);
                return [201, { forks: [] }];
            });
        nock(API)
            .post("/v2/sandboxes/sb-1/rollback")
            .times(2)
            .reply(function () {
                keys.rollback.push(this.req.headers["idempotency-key"] as string | undefined);
                return [200, { sandbox: sandboxInfo }];
            });
        const sb = await Sandbox.create(OPTS);
        await sb.fork(1);
        await sb.fork(1, { idempotencyKey: "k2" });
        await sb.rollback("snap-1");
        await sb.rollback("snap-1", { idempotencyKey: "k1" });
        expect(keys.fork).toEqual([undefined, "k2"]);
        expect(keys.rollback).toEqual([undefined, "k1"]);
    });

    it("workspace create sends a UUID by default and honors yours", async () => {
        const keys: (string | undefined)[] = [];
        nock(API)
            .post("/v2/sandboxes/workspaces")
            .times(2)
            .reply(function () {
                keys.push(this.req.headers["idempotency-key"] as string | undefined);
                return [201, { workspace: { workspace_id: "w-1", state: "WORKSPACE_STATE_CREATING", size_limit_gib: 1 } }];
            });
        await Workspace.create({ ...OPTS, sizeLimitGib: 1 });
        await Workspace.create({ ...OPTS, sizeLimitGib: 1, idempotencyKey: "w" });
        expect(keys[0]).toMatch(UUID);
        expect(keys[1]).toBe("w");
    });

    it("an agent create sends the key like any create", async () => {
        const keys: (string | undefined)[] = [];
        nock(API)
            .post("/v2/sandboxes")
            .reply(function () {
                keys.push(this.req.headers["idempotency-key"] as string | undefined);
                return [201, { sandbox: { ...sandboxInfo, template: "coding-claude-code" } }];
            });
        nock(API).get("/v2/sandboxes/sb-1").reply(200, { sandbox: { ...sandboxInfo, template: "coding-claude-code" } });
        await Sandbox.create({ ...OPTS, agent: { harness: "claude-code" }, idempotencyKey: "k" } as never);
        expect(keys).toEqual(["k"]);
    });
});
