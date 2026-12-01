/**
 * The life of an agent session. box.pause and box.resume are box.agent.pause and resume. box.kill destroys the
 * session. box.getInfo and box.isRunning are refused: use box.agent.refresh() and box.status.
 *
 *   npx tsx examples/agentSandbox/07-lifecycle.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the session status at each step, then kill answer true and then false.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

const box = await Sandbox.create({ manifest });
process.once("SIGINT", () => void box.agent.destroy().finally(() => process.exit(130)));
console.log(`created   session ${box.sessionId} (${box.status}) on sandbox ${box.sandboxId}`);

// pause and resume go to the harness session. refresh reads the session record again: a rollback replaces
// the sandbox, and box.sandboxId follows it.
await box.pause();
await box.agent.refresh();
console.log(`pause     status ${box.status}`);
await box.resume();
await box.agent.refresh();
console.log(`resume    status ${box.status}, sandbox ${box.sandboxId}`);

// kill() destroys the session, which deletes its sandbox and the saved config and revokes the managed key.
// It resolves false when the session is already gone.
console.log(`kill      ${await box.kill()}`);
console.log(`kill again ${await box.kill()}`);

// `await using box = await Sandbox.create({ manifest })` calls session.destroy at the end of a scope.
