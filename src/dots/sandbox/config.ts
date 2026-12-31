import { FetchRequestAdapter, KiotaClientFactory } from "@microsoft/kiota-http-fetchlibrary";
import { createDigitalOceanClient, type DigitalOceanClient } from "../digitalOceanClient.js";
import { DigitalOceanApiKeyAuthenticationProvider } from "../DigitalOceanApiKeyAuthenticationProvider.js";
import { HarnessRuntime } from "../harnessRuntime/index.js";
import { DEFAULT_BASE_URL, type HarnessStreamOptions } from "../streaming/harnessStream.js";
import { AuthenticationError, errorForStatus, SandboxError } from "./errors.js";

/** Connection options, accepted by every static `Sandbox` method and by {@link SandboxClient}. */
export interface ClientOptions {
    /** A DigitalOcean API token. Defaults to `DIGITALOCEAN_ACCESS_TOKEN`. */
    token?: string;
    /**
     * The API origin. Defaults to `DIGITALOCEAN_API_URL` or the host of `DIGITALOCEAN_REGION`, then
     * https://api.digitalocean.com. Setting both variables to different hosts is an error, unless this is passed.
     */
    apiUrl?: string;
}

/** The API host of one region, such as https://api-ric1.digitalocean.com. */
export function regionUrl(region: string): string {
    // The slug goes into the host name the token is sent to.
    if (!/^[a-z0-9]+$/.test(region)) throw new SandboxError(`not a region slug: ${JSON.stringify(region)}`);
    return `https://api-${region}.digitalocean.com`;
}

/** The API origin the environment names, if any. Refuses two variables that name different hosts. */
function envApiUrl(env: NodeJS.ProcessEnv): string | undefined {
    const url = env.DIGITALOCEAN_API_URL;
    if (!env.DIGITALOCEAN_REGION) return url;
    const regional = regionUrl(env.DIGITALOCEAN_REGION);
    if (url && url.replace(/\/+$/, "") !== regional) {
        throw new SandboxError("DIGITALOCEAN_API_URL and DIGITALOCEAN_REGION disagree: unset one");
    }
    return regional;
}

const CONNECTION_KEYS = new Set(["token", "apiUrl"]);

/** Throws on an option the SDK does not support, rather than dropping it silently. */
export function rejectUnknownOptions(opts: object, allowed: Iterable<string>, where: string): void {
    const ok = new Set([...allowed, ...CONNECTION_KEYS]);
    const bad = Object.keys(opts).filter((k) => !ok.has(k) && (opts as Record<string, unknown>)[k] !== undefined);
    if (bad.length) throw new SandboxError(`${where}: unsupported option${bad.length > 1 ? "s" : ""} ${bad.join(", ")}`);
}

/**
 * How {@link guardedFetch} retries a non-JSON gateway answer (an HTML 502 or
 * 503 page) on an idempotent request. Kiota's own retry handler never sees
 * those, because the guard throws below it. `attempts` counts the first try.
 */
export const gatewayRetry = { attempts: 3, baseDelayMs: 500, maxDelayMs: 10_000 };

/**
 * fetch for the generated client, with one guard: every sandbox endpoint answers
 * JSON, so any other content type means something else replied (a gateway's
 * HTML 404 or 502 page, a proxy, a route that is not deployed). Kiota would
 * fail on that with "Content type text/html does not have a factory registered",
 * which hides the status. This raises the usual typed error with the status and
 * the start of the body instead.
 */
export async function guardedFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    for (let attempt = 1; ; attempt++) {
        const response = await fetch(input, init);
        const type = (response.headers.get("content-type") ?? "").toLowerCase();
        if (response.status === 204 || type === "" || type.includes("json")) return response;
        if (attempt < gatewayRetry.attempts && IDEMPOTENT.has(method) && GATEWAY_RETRY_STATUSES.has(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            await new Promise((r) => setTimeout(r, retryDelayMs(response, attempt)));
            continue;
        }
        throw await gatewayError(response, type, input, init);
    }
}

/** Statuses a gateway sends as an HTML page while the API behind it is briefly unavailable. */
const GATEWAY_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
/** Never retried: a retried create can start a second, untracked sandbox. */
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

function retryDelayMs(response: Response, attempt: number): number {
    const after = Number(response.headers.get("retry-after"));
    const ms = Number.isFinite(after) && after > 0 ? after * 1000 : gatewayRetry.baseDelayMs * 2 ** (attempt - 1);
    return Math.min(ms, gatewayRetry.maxDelayMs);
}

async function gatewayError(response: Response, type: string, input: Parameters<typeof fetch>[0], init?: RequestInit) {
    const body = (await response.clone().text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
    const where = `${init?.method ?? "GET"} ${typeof input === "string" ? input : input instanceof URL ? input.href : input.url}`;
    return errorForStatus(
        response.status,
        `unexpected ${type.split(";")[0]} response (HTTP ${response.status}) from ${where}${body ? `: ${body}` : ""}`,
        undefined,
        response.headers.get("x-request-id") ?? undefined,
    );
}

/**
 * The generated client every JSON call goes through, plus what the streaming
 * calls (which Kiota cannot do) need to send the same authenticated request.
 */
export interface Connection {
    client: DigitalOceanClient;
    transport: Pick<HarnessStreamOptions, "authProvider" | "baseUrl">;
    /**
     * The Harness Runtime client for the same token, built on first use. Only triggers use it. It targets
     * https://api-mem1.digitalocean.com when the API URL is the default, and the regional or custom API URL otherwise.
     */
    harness(): HarnessRuntime;
}

/** The Harness API region that serves sandbox triggers. Fixed: not a caller option. */
const TRIGGER_REGION = "mem1";

/** Resolves the token and builds the {@link Connection} the SDK sends every call through. */
export function connect(opts: ClientOptions = {}, env: NodeJS.ProcessEnv = process.env): Connection {
    const token = (opts.token ?? env.DIGITALOCEAN_ACCESS_TOKEN ?? env.DIGITALOCEAN_TOKEN)?.trim();
    if (!token) {
        throw new AuthenticationError(
            "no API token: pass `token`, or set DIGITALOCEAN_ACCESS_TOKEN",
        );
    }
    const authProvider = new DigitalOceanApiKeyAuthenticationProvider(token);
    const adapter = new FetchRequestAdapter(authProvider, undefined, undefined, KiotaClientFactory.create(guardedFetch));
    const baseUrl = (opts.apiUrl ?? envApiUrl(env) ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    adapter.baseUrl = baseUrl;
    let harness: HarnessRuntime | undefined;
    return {
        client: createDigitalOceanClient(adapter),
        transport: { authProvider, baseUrl },
        harness: () =>
            (harness ??= new HarnessRuntime(
                // Triggers are served by the Harness API in region mem1. The default API URL maps to that
                // regional host; a custom URL (a test host, a proxy) is kept as given. A region's host is kept too.
                baseUrl === DEFAULT_BASE_URL ? { token, region: TRIGGER_REGION } : { token, baseUrl },
            )),
    };
}

/** Options of `Sandbox.fork` and `Sandbox.rollback`. */
export interface IdempotentCallOptions {
    /**
     * Makes a retried call safe: within 24 hours the same key and arguments return the first result, and the same
     * key with different arguments fails with an `InvalidRequestError` (422). Up to 255 printable ASCII characters.
     */
    idempotencyKey?: string;
}

/** The request headers that carry an `Idempotency-Key`, or none. */
export function idempotencyHeaders(key: string | undefined): Record<string, string> | undefined {
    return key ? { "Idempotency-Key": key } : undefined;
}
