import nock from "nock";
import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";
import { INSIGHTS_UNAVAILABLE } from "../../src/dots/sandbox/metrics.js";

const API = "https://sandbox.test";
const OPTS = { token: "test-token", apiUrl: API };
const start = new Date(1700000000 * 1000);
const end = new Date(1700000030 * 1000);
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });

describe("Sandbox.getMetrics", () => {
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

    it("returns an empty list when Insights has no samples", async () => {
        api()
            .get("/v2/insights/query/mem1/prom/api/v1/query_range")
            .query(true)
            .times(5)
            .reply(200, { status: "success", data: { resultType: "matrix", result: [] } });
        await expect(Sandbox.getMetrics("sb-1", { ...OPTS, start, end })).resolves.toEqual([]);
        expect(nock.isDone()).toBe(true);
    });

    it("rewrites an HTML Insights 404 into INSIGHTS_UNAVAILABLE", async () => {
        api()
            .get("/v2/insights/query/mem1/prom/api/v1/query_range")
            .query(true)
            .times(5)
            .reply(404, "<!DOCTYPE html><html><title>DigitalOcean - Maintenance</title></html>", {
                "Content-Type": "text/html",
            });
        await expect(Sandbox.getMetrics("sb-1", { ...OPTS, start, end })).rejects.toMatchObject({
            message: INSIGHTS_UNAVAILABLE,
            status: 404,
        });
    });
});
