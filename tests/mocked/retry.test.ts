import { HttpMethod, RequestInformation } from "@microsoft/kiota-abstractions";
import {
    CustomFetchHandler,
    FetchRequestAdapter,
    HttpClient,
    MiddlewareFactory,
    RetryHandler,
    RetryHandlerOptions,
} from "@microsoft/kiota-http-fetchlibrary";
import { DigitalOceanApiKeyAuthenticationProvider } from "../../src/dots/DigitalOceanApiKeyAuthenticationProvider.js";
import { createDigitalOceanRequestAdapter, digitalOceanMiddlewares } from "../../src/dots/http/requestAdapter.js";
import { createDigitalOceanClient } from "../../src/dots/services/index.js";

// A POST that gets a 504 may already have been processed, so resending it can
// create a duplicate resource. 429 and 503 mean it was not processed.
const authProvider = new DigitalOceanApiKeyAuthenticationProvider("dummy-token");

// Kiota's default delay is 3s, and jitter adds up to 1s per attempt. Keep it
// short so the retry cases stay well inside jest's 5s timeout.
const fastRetry = { delay: 0, maxRetries: 1 };

function countingFetch(status: number): { fetch: (url: string, init: RequestInit) => Promise<Response>; calls: () => number } {
    let calls = 0;
    return {
        fetch: async () => {
            calls++;
            return new Response(null, { status });
        },
        calls: () => calls,
    };
}

async function send(adapter: FetchRequestAdapter, method: HttpMethod): Promise<void> {
    const request = new RequestInformation(method, "https://api.digitalocean.com/v2/droplets");
    await adapter.sendNoResponseContent(request, undefined).catch(() => undefined);
}

describe("retry handling", () => {
    it.each([HttpMethod.POST, HttpMethod.PATCH])("does not retry %s on 504", async (method) => {
        const fake = countingFetch(504);
        const adapter = createDigitalOceanRequestAdapter(authProvider, { customFetch: fake.fetch, retry: fastRetry });

        await send(adapter, method);

        expect(fake.calls()).toBe(1);
    });

    it.each([503, 429])("retries POST on %i", async (status) => {
        const fake = countingFetch(status);
        const adapter = createDigitalOceanRequestAdapter(authProvider, { customFetch: fake.fetch, retry: fastRetry });

        await send(adapter, HttpMethod.POST);

        expect(fake.calls()).toBe(2);
    });

    it.each([HttpMethod.GET, HttpMethod.PUT, HttpMethod.DELETE])("still retries %s on 504", async (method) => {
        const fake = countingFetch(504);
        const adapter = createDigitalOceanRequestAdapter(authProvider, { customFetch: fake.fetch, retry: fastRetry });

        await send(adapter, method);

        expect(fake.calls()).toBe(2);
    });

    it("lets the caller opt back in to retrying mutations on 504", async () => {
        const fake = countingFetch(504);
        const adapter = createDigitalOceanRequestAdapter(authProvider, {
            customFetch: fake.fetch,
            retry: { ...fastRetry, retryUnprocessedMutationsOnly: false },
        });

        await send(adapter, HttpMethod.POST);

        expect(fake.calls()).toBe(2);
    });

    it("keeps the protection when retryUnprocessedMutationsOnly is explicitly undefined", async () => {
        // An optional config field can easily arrive as `undefined`. Kiota only
        // protects when the value is exactly true, so this must not switch it off.
        const fake = countingFetch(504);
        const adapter = createDigitalOceanRequestAdapter(authProvider, {
            customFetch: fake.fetch,
            retry: { ...fastRetry, retryUnprocessedMutationsOnly: undefined },
        });

        await send(adapter, HttpMethod.POST);

        expect(fake.calls()).toBe(1);
    });

    it("documents the default this fixes: a bare FetchRequestAdapter retries POST on 504", async () => {
        const fake = countingFetch(504);
        // Kiota's default chain, with only the delay shortened so the test is quick.
        const chain = MiddlewareFactory.getDefaultMiddlewares(fake.fetch);
        chain[chain.findIndex((m) => m instanceof RetryHandler)] = new RetryHandler(new RetryHandlerOptions(fastRetry));
        const adapter = new FetchRequestAdapter(authProvider, undefined, undefined, new HttpClient(undefined, ...chain));

        await send(adapter, HttpMethod.POST);

        expect(fake.calls()).toBe(2);
    });
});

describe("middleware chain", () => {
    it("has exactly one RetryHandler and the same length as Kiota's default", () => {
        const defaults = MiddlewareFactory.getDefaultMiddlewares();
        const ours = digitalOceanMiddlewares();

        expect(ours.filter((m) => m instanceof RetryHandler)).toHaveLength(1);
        expect(ours).toHaveLength(defaults.length);
    });

    it("keeps Kiota's default order, replacing only the retry handler", () => {
        const defaults = MiddlewareFactory.getDefaultMiddlewares();
        const ours = digitalOceanMiddlewares();

        expect(ours.map((m) => m.constructor.name)).toEqual(defaults.map((m) => m.constructor.name));
    });

    it("has exactly one CustomFetchHandler when customFetch is supplied", () => {
        const ours = digitalOceanMiddlewares({ customFetch: async () => new Response(null, { status: 204 }) });

        expect(ours.filter((m) => m instanceof CustomFetchHandler)).toHaveLength(1);
    });
});

describe("dots client helpers", () => {
    it("createDigitalOceanClient does not retry POST on 504", async () => {
        const fake = countingFetch(504);
        const original = globalThis.fetch;
        globalThis.fetch = fake.fetch as unknown as typeof fetch;
        try {
            const { adapter } = createDigitalOceanClient("dummy-token");
            await send(adapter, HttpMethod.POST);
        } finally {
            globalThis.fetch = original;
        }

        expect(fake.calls()).toBe(1);
    });
});
