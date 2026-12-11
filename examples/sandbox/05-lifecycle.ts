/**
 * The life of a sandbox: create, list, get, pause, resume, connect, delete.
 *
 *   npx tsx examples/sandbox/05-lifecycle.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the state at each step: RUNNING, PAUSED, RUNNING, then the sandbox gone.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { NotFoundError, Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end if a step fails.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
const id = sbx.sandboxId;
console.log(`1. created ${id}, state ${sbx.state}`);

// 2. list() walks every page. Look for the sandbox we just made. Items are bare Sandboxes, or AgentSandboxes
//    (item.kind === "session") for sandboxes created with an agent.
let found = false;
for await (const item of Sandbox.list()) {
    if (item.sandboxId === id) found = true;
}
console.log(`2. found in list: ${found}`);

// 3. get() fetches by id and does not change the state.
const fetched = await Sandbox.get(id);
console.log(`3. get: state ${fetched.state}, template ${fetched.template}`);

// 4. Pause it, then ask the API for its state.
await sbx.pause();
console.log(`4. paused: state ${(await sbx.getInfo()).state}, isRunning ${await sbx.isRunning()}`);

// 5. Resume it.
await sbx.resume();
console.log(`5. resumed: state ${(await sbx.getInfo()).state}, isRunning ${await sbx.isRunning()}`);

// 6. Pause again, then connect() by id. It resumes a paused sandbox for you.
await sbx.pause();
const again = await Sandbox.connect(id);
console.log(`6. connect: state ${again.state} (it was paused)`);

// 7. Delete it, then check that it is gone.
console.log(`7. kill: deleted ${await sbx.kill()}`);
try {
    await Sandbox.get(id);
    console.log("   get: still there");
} catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
    console.log(`   get: NotFoundError, the sandbox is gone (requestId ${err.requestId ?? "none"})`);
}
