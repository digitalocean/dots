import nock from "nock";
import { SandboxClient, SandboxError } from "../../src/dots/sandbox/index.js";
import { connect } from "../../src/dots/sandbox/config.js";

const RIC1 = "https://api-ric1.digitalocean.com";
const host = (env: Record<string, string>, apiUrl?: string) => connect({ token: "t", apiUrl }, env).transport.baseUrl;

describe("Sandbox region", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_API_URL;
        delete process.env.DIGITALOCEAN_REGION;
    });
    afterEach(() => nock.cleanAll());

    it("a client with a region calls that region's host", async () => {
        const scope = nock(RIC1)
            .get("/v2/sandboxes/abc")
            .reply(200, { sandbox: { sandbox_id: "abc", template: "coding-base", state: "SANDBOX_STATE_RUNNING" } });
        const client = new SandboxClient({ token: "t", region: "ric1" });
        expect(client.region).toBe("ric1");
        await client.Sandbox.get("abc");
        scope.done();
    });

    it("a per-call apiUrl replaces the client's region", async () => {
        const scope = nock("https://a.test").delete("/v2/sandboxes/abc").reply(204);
        await new SandboxClient({ token: "t", region: "ric1" }).Sandbox.kill("abc", { apiUrl: "https://a.test" });
        scope.done();
    });

    it("refuses region with apiUrl, and a bad slug", () => {
        expect(() => new SandboxClient({ region: "ric1", apiUrl: "https://a.test" })).toThrow(SandboxError);
        for (const region of ["", "RIC1", "ric1.evil.test/", "ric1\n"]) {
            expect(() => new SandboxClient({ region })).toThrow(SandboxError);
        }
    });

    it("reads DIGITALOCEAN_REGION below apiUrl and DIGITALOCEAN_API_URL", () => {
        const env = { DIGITALOCEAN_REGION: "ric1" };
        expect(host(env)).toBe(RIC1);
        expect(host(env, "https://a.test")).toBe("https://a.test");
        expect(host({})).toBe("https://api.digitalocean.com");
    });

    it("refuses DIGITALOCEAN_API_URL and DIGITALOCEAN_REGION that disagree", () => {
        const env = { DIGITALOCEAN_REGION: "ric1", DIGITALOCEAN_API_URL: "https://b.test" };
        expect(() => host(env)).toThrow(/disagree/);
        expect(host(env, "https://a.test")).toBe("https://a.test");
        expect(host({ ...env, DIGITALOCEAN_API_URL: `${RIC1}/` })).toBe(RIC1);
    });
});
