/**
 * Sandbox.getSession(id): fetch an existing agent sandbox by id (the sandbox id is the agent session id).
 *
 *   npx tsx examples/agentSandbox/02-get-session.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the sandbox fetched by id, a list of running sandboxes, then a NotFoundError for an id that does not exist.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { AgentSandbox, NotFoundError, Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

await using created = await Sandbox.create({ manifest });

// Sandbox.getSession(id) is GET /v2/sandboxes/{id}. It returns an AgentSandbox, the same kind of object
// create({ manifest }) returns, so you can reconnect to an agent sandbox from another process.
const box = await Sandbox.getSession(created.sessionId);
console.log(`${box.kind} ${box.sessionId} on sandbox ${box.sandboxId}, ${box.status}`);
console.log(`instanceof AgentSandbox: ${box instanceof AgentSandbox}`);

// The same call, spelled with `kind`.
const same = await Sandbox.get(created.sessionId, { kind: "session" });
console.log(`get kind session: ${same.kind} ${same.sessionId}`);

// Sandbox.get(id) without kind returns the same sandbox as a bare Sandbox, with no agent calls.
// If the sandbox was created without an agent, box.agent.run and box.agent.events fail with a 404 `session not found`.

// Sandbox.list() returns every sandbox, agent sandboxes included (the records carry no agent marker).
// Wrap one you know is an agent sandbox with getSession(id). list({ kind: "session" }) throws UnsupportedError.
let n = 0;
for await (const s of Sandbox.list({ state: "SANDBOX_STATE_RUNNING" })) {
    if (++n <= 3) console.log(`list      ${s.sandboxId} ${s.template}`);
}
console.log(`${n} running sandboxes`);

// A 404 arrives as the sandbox NotFoundError.
try {
    await Sandbox.getSession("00000000-0000-0000-0000-000000000000");
} catch (err) {
    console.log(`missing id: ${err instanceof NotFoundError ? "NotFoundError" : err}`);
}
