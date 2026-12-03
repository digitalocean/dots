/**
 * Egress allow lists: a sandbox that can reach only the hosts you name.
 *
 *   npx tsx examples/sandbox/19-egress.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a request to an allowed host succeed and a request to any other host fail.
 *
 * `network` is set when the sandbox is created and cannot change afterward. A non-empty `allowHosts`
 * (domains such as `api.github.com` or `*.example.com`) or `allowIps` (exact addresses) turns on a
 * default-deny proxy; the platform file-transfer host stays reachable. `vpcUuid` and `subnetUuid`
 * route egress through one of your VPCs. Do not combine `network` with `allowInternetAccess: false`.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { InvalidRequestError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox that can reach only api.github.com. `await using` deletes it at the end.
await using sbx = await Sandbox.create({ network: { allowHosts: ["api.github.com"] } });
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
console.log(`1. sandbox ${sbx.sandboxId}`);

// 2. A request to the allowed host works.
const allowed = await sbx.exec("curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code}' https://api.github.com");
console.log(`2. allowed api.github.com: exit ${allowed.exitCode}, ${allowed.stdout.trim() || allowed.stderr.trim()}`);
if (allowed.exitCode !== 0) throw new Error("the request to the allowed host failed");

// 3. A request to any other host fails.
const denied = await sbx.exec("curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code}' https://example.com");
console.log(`3. denied example.com: exit ${denied.exitCode}, ${denied.stdout.trim() || denied.stderr.trim()}`);
if (denied.exitCode === 0) throw new Error("the request to a host that is not allowed worked");

// 4. A bad combination is refused before any request is sent.
try {
    await Sandbox.create({ network: { allowHosts: ["a.example.com"] }, allowInternetAccess: false });
    console.log("4. accepted (unexpected)");
} catch (err) {
    if (!(err instanceof SandboxError || err instanceof InvalidRequestError)) throw err;
    console.log(`4. refused: ${err.message}`);
}
