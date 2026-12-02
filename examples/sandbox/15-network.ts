/**
 * Network access and secrets: a sandbox with no outbound internet, then a default one.
 *
 *   npx tsx examples/sandbox/15-network.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the request fail in the first sandbox while exec still works, the same
 * request succeed in the second, and a secret read back inside the sandbox.
 *
 * allowInternetAccess: false limits egress to the platform file-transfer host. A bare
 * sandbox takes only this on/off switch; host allowlists need an agent sandbox.
 * This SDK has no separate `secrets` option for a bare sandbox: envVars are the secrets.
 * The API never returns them, so read them inside the sandbox.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

const probe = "curl -sS -m 8 -o /dev/null -w 'HTTP %{http_code}' https://example.com";

// 1. No internet. exec still works, but outbound requests fail.
await using locked = await Sandbox.create({ allowInternetAccess: false });
process.once("SIGINT", () => void locked.kill().finally(() => process.exit(130)));
const hello = await locked.exec("echo exec works without internet");
console.log(`offline   ${hello.stdout.trim()}`);
const blocked = await locked.exec(probe);
console.log(`offline   curl exit ${blocked.exitCode}: ${blocked.stderr.trim() || blocked.stdout.trim()}`);

// 2. The default sandbox has internet. envVars set a secret that code in the sandbox can read.
await using open = await Sandbox.create({ envVars: { API_SECRET: "s3cr3t-value" } });
const online = await open.exec(probe);
console.log(`online    curl exit ${online.exitCode}: ${online.stdout.trim()}`);

const secret = await open.exec('echo "API_SECRET is $API_SECRET"', { check: true });
console.log(`secret    ${secret.stdout.trim()}`);
// The API does not give the values back: the record holds no env vars.
console.log(`record    envVars in the API record: ${"envVars" in open.info ? "yes" : "no"}`);
