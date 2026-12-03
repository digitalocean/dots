/**
 * Egress allow lists: a sandbox that can reach only the hosts you name.
 *
 *   npx tsx examples/sandbox/19-egress.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a request to an allowed host succeed and a request to any other host fail.
 *
 * `network` is set when the sandbox is created and cannot change afterward. It is not returned
 * when you get the sandbox. A non-empty `allowHosts` or `allowIps` turns on a default-deny proxy;
 * the platform file-transfer host stays reachable. `allowHosts` takes domains (`api.github.com`,
 * `*.example.com`), `allowIps` takes exact addresses. `vpcUuid` (and `subnetUuid`) route egress
 * through one of your VPCs. Do not combine `network` with `allowInternetAccess: false`.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { InvalidRequestError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

const probe = (url: string) => `curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code}' ${url}`;

await using sbx = await Sandbox.create({ network: { allowHosts: ["api.github.com"] } });
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

const allowed = await sbx.exec(probe("https://api.github.com"));
console.log(`allowed   api.github.com   exit ${allowed.exitCode}  ${allowed.stdout.trim() || allowed.stderr.trim()}`);
const denied = await sbx.exec(probe("https://example.com"));
console.log(`denied    example.com      exit ${denied.exitCode}  ${denied.stdout.trim() || denied.stderr.trim()}`);

// Bad combinations are refused before a request is sent.
try {
    await Sandbox.create({ network: { allowHosts: ["a.example.com"] }, allowInternetAccess: false });
} catch (err) {
    if (!(err instanceof SandboxError || err instanceof InvalidRequestError)) throw err;
    console.log(`refused   ${err.message}`);
}
