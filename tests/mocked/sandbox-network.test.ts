import nock from "nock";
import { Sandbox, SandboxError, SandboxTimeoutError } from "../../src/dots/sandbox/index.js";
import { toSandboxError } from "../../src/dots/sandbox/errors.js";

const OPTS = { token: "test-token" };

function failure(message: string, code?: string, name = "TypeError"): Error {
    const cause = Object.assign(new Error(message), code ? { code } : {});
    const err = new Error("fetch failed", { cause });
    err.name = name;
    return err;
}

describe("Sandbox network failures", () => {
    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => nock.cleanAll());

    it("a refused connection is a SandboxError with the cause text", async () => {
        const err = await Sandbox.get("x", { ...OPTS, apiUrl: "http://127.0.0.1:59999" }).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
        expect(err).not.toBeInstanceOf(SandboxTimeoutError);
        expect(err.message).toMatch(/^could not complete the request to the sandbox API: .*ECONNREFUSED/);
        expect(err.message).not.toContain("\n");
    });

    it("create() with an unreachable host is a SandboxError too", async () => {
        const err = await Sandbox.create({ ...OPTS, apiUrl: "http://127.0.0.1:59999" }).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxError);
    });

    it("a DNS failure is a SandboxError", () => {
        const err = toSandboxError(failure("getaddrinfo ENOTFOUND nope.invalid", "ENOTFOUND"));
        expect(err).toBeInstanceOf(SandboxError);
        expect((err as Error).message).toBe("could not complete the request to the sandbox API: getaddrinfo ENOTFOUND nope.invalid");
    });

    it("timeouts become SandboxTimeoutError", () => {
        for (const e of [
            failure("connect timeout", "UND_ERR_CONNECT_TIMEOUT"),
            failure("timed out", "ETIMEDOUT"),
            Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
        ]) {
            const err = toSandboxError(e);
            expect(err).toBeInstanceOf(SandboxTimeoutError);
            expect((err as Error).message).toMatch(/^the request to the sandbox API timed out: /);
        }
    });

    it("the caller's own abort is left alone", () => {
        const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        expect(toSandboxError(abort)).toBe(abort);
    });

    it("unrelated errors pass through", () => {
        const e = new RangeError("nope");
        expect(toSandboxError(e)).toBe(e);
    });
});
