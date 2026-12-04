/**
 * HarnessRuntime builds its own request adapter, so it needs its own check that
 * a POST is not retried on a 504. A 504 can arrive after the API has already
 * processed the request, and a resend would create a duplicate.
 */
import nock from "nock";
import { HarnessRuntime } from "../../src/dots/harnessRuntime/index.js";

const API = "https://api.digitalocean.com";

beforeEach(() => nock.cleanAll());
afterAll(() => nock.restore());

describe("HarnessRuntime retry handling", () => {
    it("does not retry a POST on a 504", async () => {
        let calls = 0;
        nock(API)
            .post("/v2/harness-runtime/workspaces")
            .times(5)
            .reply(() => {
                calls++;
                return [504, { id: "gateway_timeout", message: "upstream timed out" }];
            });

        const hr = new HarnessRuntime({ token: "test-token", pollIntervalMs: 1 });
        await expect(hr.workspaces.create({ name: "repo-cache", sizeLimitGib: 10 })).rejects.toBeInstanceOf(Error);

        expect(calls).toBe(1);
    });
});
