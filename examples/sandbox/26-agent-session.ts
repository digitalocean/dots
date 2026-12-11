/**
 * A bare sandbox and an agent sandbox from the same `Sandbox` entry point.
 *
 *   npx tsx examples/sandbox/26-agent-session.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * `Sandbox.create()` returns a Sandbox. `Sandbox.create({ manifest })` creates the same kind of sandbox with an
 * agent (`POST /v2/sandboxes` with `agent`) and returns an AgentSandbox, whose sessionId is its sandboxId. The
 * manifest must name an agent (examples/harness-runtime/agent.yaml does). On either, box.<call> is the sandbox
 * API; on an AgentSandbox box.agent.<call> is the agent (`/v2/sandboxes/{id}/agent/...`).
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { Sandbox, UnsupportedError } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

// Bare sandbox.
await using bare = await Sandbox.create();
console.log(bare.kind, bare.sandboxId, (await bare.exec("echo bare")).stdout.trim());

// Agent sandbox: the sandbox calls are the same as above.
await using box = await Sandbox.create({ manifest });
console.log(box.kind, box.sessionId, "on sandbox", box.sandboxId);
console.log((await box.exec("uname -s")).stdout.trim());
await box.files.upload("/workspace/hello.txt", new TextEncoder().encode("hello\n"));
console.log((await box.exec("cat /workspace/hello.txt")).stdout.trim());
// box.agent.<call> talks to the agent: run, send, events, history, cancel, approve (see examples/agentSandbox).
console.log("agent events so far:", (await box.agent.history()).events.length);

// A bare sandbox has no agent.
await bare.agent.run("hi").catch((err) => {
    if (err instanceof UnsupportedError) console.log("bare.agent ->", err.constructor.name);
});
