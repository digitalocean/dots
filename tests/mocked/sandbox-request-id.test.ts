import nock from "nock";
import { NotFoundError, Sandbox, ServiceError } from "../../src/dots/sandbox/index.js";
import { gatewayRetry } from "../../src/dots/sandbox/config.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const MISSING = "00000000-0000-0000-0000-000000000000";
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });

describe("request ID on sandbox errors", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());
    const savedRetry = { ...gatewayRetry };
    beforeEach(() => (gatewayRetry.baseDelayMs = 0));
    afterEach(() => Object.assign(gatewayRetry, savedRetry));

    it("a JSON error without a request_id in the body takes the x-request-id header", async () => {
        api()
            .get(`/v2/sandboxes/${MISSING}`)
            .reply(404, { id: "not_found", message: "sandbox not found" }, { "x-request-id": "7aabeca3-808e-497f-8d59-d4a896712e1d" });
        const err = await Sandbox.get(MISSING, OPTS).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect((err as NotFoundError).requestId).toBe("7aabeca3-808e-497f-8d59-d4a896712e1d");
    });

    it("a request_id in the body wins over the header", async () => {
        api()
            .get(`/v2/sandboxes/${MISSING}`)
            .reply(404, { id: "not_found", message: "gone", request_id: "from-body" }, { "x-request-id": "from-header" });
        const err = await Sandbox.get(MISSING, OPTS).catch((e: unknown) => e);
        expect((err as NotFoundError).requestId).toBe("from-body");
    });

    it("no ID anywhere leaves requestId undefined", async () => {
        api().get(`/v2/sandboxes/${MISSING}`).reply(404, { id: "not_found", message: "gone" });
        const err = await Sandbox.get(MISSING, OPTS).catch((e: unknown) => e);
        expect((err as NotFoundError).requestId).toBeUndefined();
    });

    it("a non-JSON gateway reply carries the header ID too", async () => {
        api().get(`/v2/sandboxes/${MISSING}`).times(gatewayRetry.attempts).reply(502, "<html>Bad Gateway</html>", {
            "Content-Type": "text/html",
            "x-request-id": "req-gw",
        });
        const err = await Sandbox.get(MISSING, OPTS).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).requestId).toBe("req-gw");
    });
});
