/**
 * The life of an agent sandbox. box.pause, box.resume and box.kill are the bare sandbox calls, and box.getInfo and
 * box.isRunning read the sandbox. createSnapshot, rollback and fork work too.
 *
 *   npx tsx examples/agentSandbox/07-lifecycle.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the sandbox state at each step, a snapshot, then kill answer true and then false.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

const box = await Sandbox.create({ manifest });
process.once("SIGINT", () => void box.kill().finally(() => process.exit(130)));
console.log(`created   ${box.sessionId} (${box.status}), running: ${await box.isRunning()}`);

await box.pause();
console.log(`pause     state ${(await box.getInfo()).state}`);
await box.resume();
console.log(`resume    state ${(await box.getInfo()).state}`);

// A snapshot of an agent sandbox is for rollback only: it cannot be restored into a new sandbox.
const snapshot = await box.createSnapshot();
await snapshot.waitUntilReady();
await box.exec("echo changed > /workspace/state.txt");
await box.rollback(snapshot.snapshotId);
console.log(`rollback  /workspace/state.txt exists: ${await box.files.exists("/workspace/state.txt")}`);
await snapshot.delete();

// kill() deletes the sandbox, which ends its agent session. It resolves false when it is already gone.
console.log(`kill      ${await box.kill()}`);
console.log(`kill again ${await box.kill()}`);

// `await using box = await Sandbox.create({ manifest })` calls kill at the end of a scope.
