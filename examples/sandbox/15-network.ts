/**
 * Network access and secrets: a sandbox with no outbound internet, then a default one.
 *
 *   npx tsx examples/sandbox/15-network.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the request fail in the first sandbox while exec still works, the same
 * request succeed in the second, and a secret read back inside the sandbox.
 *
 * allowInternetAccess: false limits egress to the platform file-transfer host. Host allow lists
 * are in 19-egress.ts. A bare sandbox has no separate `secrets` option: envVars are the secrets.
 * The API never returns them, so read them inside the sandbox.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox with no internet. `await using` deletes it at the end.
await using locked = await Sandbox.create({ allowInternetAccess: false });
process.once("SIGINT", () => void locked.kill().finally(() => process.exit(130)));

// 2. exec still works without internet.
const hello = await locked.exec("echo exec works without internet");
console.log(`2. offline: ${hello.stdout.trim()}`);

// 3. An outbound request fails.
const blocked = await locked.exec("curl -sS -m 8 -o /dev/null -w 'HTTP %{http_code}' https://example.com");
console.log(`3. offline: curl exit ${blocked.exitCode}: ${blocked.stderr.trim() || blocked.stdout.trim()}`);

// 4. Create a default sandbox. It has internet, and envVars set a secret that code inside can read.
await using open = await Sandbox.create({ envVars: { API_SECRET: "s3cr3t-value" } });
const online = await open.exec("curl -sS -m 8 -o /dev/null -w 'HTTP %{http_code}' https://example.com");
console.log(`4. online: curl exit ${online.exitCode}: ${online.stdout.trim()}`);

// 5. Read the secret inside the sandbox.
const secret = await open.exec('echo "API_SECRET is $API_SECRET"', { check: true });
console.log(`5. secret: ${secret.stdout.trim()}`);

// 6. The API does not give the values back: the record holds no env vars.
console.log(`6. envVars in the API record: ${"envVars" in open.info ? "yes" : "no"}`);
