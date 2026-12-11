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

// 1. Make a client from the environment. Do not hard-code a token.
const token = process.env.DIGITALOCEAN_ACCESS_TOKEN;
if (!token) throw new Error("set DIGITALOCEAN_ACCESS_TOKEN");
const client = new SandboxClient({ token, apiUrl: process.env.DIGITALOCEAN_API_URL });

// 2. Create a sandbox with it. The finally block deletes it.
const sbx = await client.Sandbox.create();
process.once("SIGINT", () => void client.Sandbox.kill(sbx.sandboxId).finally(() => process.exit(130)));
try {
    console.log(`2. create: ${sbx.sandboxId}, state ${sbx.state}`);

    // 3. Fetch it by id.
    console.log(`3. get: state ${(await client.Sandbox.get(sbx.sandboxId)).state}`);

    // 4. Find it in the list (items are Sandbox or AgentSandbox: check `kind`).
    let found = false;
    for await (const item of client.Sandbox.list()) {
        if (item.sandboxId === sbx.sandboxId) found = true;
    }
    console.log(`4. list: found in list: ${found}`);

    // 5. A token passed to one call wins over the client's token. This one is wrong, so it fails.
    try {
        await client.Sandbox.get(sbx.sandboxId, { token: "not-a-real-token" });
        console.log("5. override: accepted (unexpected)");
    } catch (err) {
        if (!(err instanceof AuthenticationError)) throw err;
        console.log(`5. override: AuthenticationError, status ${err.status}, requestId ${err.requestId ?? "none"}`);
    }

    // 6. The client's own token still works.
    console.log(`6. again: client token still works, state ${(await client.Sandbox.get(sbx.sandboxId)).state}`);
} finally {
    // 7. Delete the sandbox.
    console.log(`7. kill: deleted ${await client.Sandbox.kill(sbx.sandboxId)}`);
}
