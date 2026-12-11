/**
 * Sandbox.get(id) and Sandbox.list(): fetch an existing sandbox. A sandbox created with an agent comes back as an
 * AgentSandbox (the sandbox id is the agent session id), a bare one as a Sandbox.
 *
 *   npx tsx examples/agentSandbox/02-get-session.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the sandbox fetched by id, a list of running sandboxes with their kind, then a NotFoundError for an id that does not exist.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { AgentSandbox, NotFoundError, Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

await using created = await Sandbox.create({ manifest });

// Sandbox.get(id) is GET /v2/sandboxes/{id}. The record carries the agent, so the result is an AgentSandbox, the
// same kind of object create({ manifest }) returns, and you can reconnect to it from another process.
const box = await Sandbox.get(created.sessionId);
console.log(`${box.kind} ${box.sandboxId}, ${box.state}, harness ${box.info.agent?.harness}`);
console.log(`instanceof AgentSandbox: ${box instanceof AgentSandbox}`);
if (box.kind === "session") console.log(`agent events so far: ${(await box.agent.history()).events.length}`);

// Sandbox.list() does the same for each item: an AgentSandbox with an agent, a bare Sandbox without one.
let n = 0;
for await (const s of Sandbox.list({ state: "SANDBOX_STATE_RUNNING" })) {
    if (++n <= 3) console.log(`list      ${s.kind} ${s.sandboxId} ${s.template} ${s.info.agent?.harness ?? "(no agent)"}`);
}
console.log(`${n} running sandboxes`);

// A 404 arrives as the sandbox NotFoundError.
try {
    await Sandbox.get("00000000-0000-0000-0000-000000000000");
} catch (err) {
    console.log(`missing id: ${err instanceof NotFoundError ? "NotFoundError" : err}`);
}
