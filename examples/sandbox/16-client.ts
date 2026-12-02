/**
 * SandboxClient: bind a token and API address once, then create, get, list and kill.
 *
 *   npx tsx examples/sandbox/16-client.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the client create a sandbox, find it by id and in the list, and delete it;
 * then a call with its own token fail with 401 while the client's token still works.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { AuthenticationError, SandboxClient } from "../../src/dots/sandbox/index.js";

// Read the connection from the environment. Do not hard-code a token.
const token = process.env.DIGITALOCEAN_ACCESS_TOKEN;
if (!token) throw new Error("set DIGITALOCEAN_ACCESS_TOKEN");
const client = new SandboxClient({ token, apiUrl: process.env.DIGITALOCEAN_API_URL });

const sbx = await client.Sandbox.create();
process.once("SIGINT", () => void client.Sandbox.kill(sbx.sandboxId).finally(() => process.exit(130)));
try {
    console.log(`create    ${sbx.sandboxId}  state ${sbx.state}`);
    console.log(`get       state ${(await client.Sandbox.get(sbx.sandboxId)).state}`);

    let found = false;
    for await (const item of client.Sandbox.list()) if (item.sandboxId === sbx.sandboxId) found = true;
    console.log(`list      found in list: ${found}`);

    // A token passed to one call wins over the client's token. This one is wrong, so it fails.
    try {
        await client.Sandbox.get(sbx.sandboxId, { token: "not-a-real-token" });
        console.log("override  accepted (unexpected)");
    } catch (err) {
        if (!(err instanceof AuthenticationError)) throw err;
        console.log(`override  AuthenticationError, status ${err.status}, requestId ${err.requestId ?? "none"}`);
    }
    console.log(`again     client token still works: ${(await client.Sandbox.get(sbx.sandboxId)).state}`);
} finally {
    console.log(`kill      deleted: ${await client.Sandbox.kill(sbx.sandboxId)}`);
}
