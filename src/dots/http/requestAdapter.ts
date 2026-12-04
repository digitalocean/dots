import type { AuthenticationProvider } from "@microsoft/kiota-abstractions";
import {
    FetchRequestAdapter,
    HttpClient,
    MiddlewareFactory,
    RetryHandler,
    RetryHandlerOptions,
    type Middleware,
    type RetryHandlerOptionsParams,
} from "@microsoft/kiota-http-fetchlibrary";

/**
 * Options for the DigitalOcean request adapter and its middleware chain.
 */
export interface DigitalOceanRequestAdapterOptions {
    /**
     * A custom fetch implementation, for example for tests or proxies.
     */
    customFetch?: (request: string, init: RequestInit) => Promise<Response>;
    /**
     * Overrides for the retry handler (delay, maxRetries, shouldRetry).
     * `retryUnprocessedMutationsOnly` defaults to true and can be overridden here.
     */
    retry?: Partial<RetryHandlerOptionsParams>;
}

/**
 * Kiota's default middleware chain with one change: POST and PATCH requests
 * are retried only on 429 and 503, never on 504.
 *
 * A 504 can arrive after the server has already processed the request, so
 * resending a POST can create a duplicate resource. 429 and 503 mean the
 * request was not processed. GET, PUT and DELETE are still retried on 504.
 *
 * The default chain is spliced rather than rebuilt so that middleware added
 * by future Kiota releases still reaches dots users.
 */
export function digitalOceanMiddlewares(options?: DigitalOceanRequestAdapterOptions): Middleware[] {
    const middlewares = MiddlewareFactory.getDefaultMiddlewares(options?.customFetch);
    const retry = new RetryHandler(
        new RetryHandlerOptions({
            retryUnprocessedMutationsOnly: true,
            ...options?.retry,
        }),
    );

    const index = middlewares.findIndex((middleware) => middleware instanceof RetryHandler);
    if (index < 0) {
        middlewares.unshift(retry);
    } else {
        middlewares[index] = retry;
    }
    return middlewares;
}

/**
 * Creates a Kiota request adapter that is safe to use with the DigitalOcean API.
 * Prefer this over `new FetchRequestAdapter(authProvider)`, which retries POST
 * and PATCH requests on a 504.
 *
 * @example
 * const adapter = createDigitalOceanRequestAdapter(new DigitalOceanApiKeyAuthenticationProvider(token));
 * const client = createDigitalOceanClient(adapter);
 */
export function createDigitalOceanRequestAdapter(
    authenticationProvider: AuthenticationProvider,
    options?: DigitalOceanRequestAdapterOptions,
): FetchRequestAdapter {
    // customFetch is baked into the middleware chain above. Passing it to
    // HttpClient as well would append a second CustomFetchHandler.
    return new FetchRequestAdapter(
        authenticationProvider,
        undefined,
        undefined,
        new HttpClient(undefined, ...digitalOceanMiddlewares(options)),
    );
}
