/**
 * Sandbox.create({ agent }) and Sandbox.create({ manifest }): create a sandbox with an agent (`POST /v2/sandboxes`).
 *
 *   npx tsx examples/agentSandbox/01-create.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the sandbox id (which is also the agent session id) for each way of creating one, then the refusals.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

// A real agent manifest: OpenCode on a DigitalOcean model. Creating the sandbox does not run the agent.
const yaml = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

// 1. YAML text. The SDK splits it into the create body's `agent` object and its create fields, and resolves
// once the sandbox is running. The template defaults to coding-<harness> (the template must carry the agent).
// `await using` deletes the sandbox at the end of the script.
await using a = await Sandbox.create({ manifest: yaml });
console.log(`yaml     ${a.kind} ${a.sessionId} (sandbox ${a.sandboxId}), ${a.status}, template ${a.template}`);

// 2. The same manifest as an object. Manifest keys that are create fields (template, size_slug, env, egress,
// network, workspace_id, ingress_ports) are mapped to them: env becomes env_vars, egress becomes network.
await using b = await Sandbox.create({
    manifest: { harness: "opencode", model: "anthropic-claude-5.5-haiku", env: { LOG_LEVEL: "info" }, egress: "unrestricted" },
});
console.log(`object   ${b.sessionId}`);

// 3. wait: false returns as soon as the sandbox is created. Wait yourself with box.waitUntilRunning.
await using c = await Sandbox.create({ manifest: yaml, wait: false });
console.log(`wait:false  state ${c.state}`);
await c.waitUntilRunning({ timeoutMs: 5 * 60_000 });
console.log(`running     state ${c.state}`);

// 4. timeoutMs bounds the wait. A sandbox that is not running in time is deleted and SandboxTimeoutError is thrown.
//    await Sandbox.create({ manifest: yaml, timeoutMs: 60_000 });

// Refused before any request:
for (const [label, run] of [
    ["manifest that names no agent", () => Sandbox.create({ manifest: { harness: "sandbox" } })],
    ["manifest key with no home in the create body", () => Sandbox.create({ manifest: { harness: "opencode", resources: { cpu: 2 } } })],
    ["manifest with a sandbox option", () => Sandbox.create({ manifest: yaml, template: "coding-opencode" } as never)],
    ["a name (the sandbox API has none)", () => Sandbox.create({ manifest: yaml, name: "mine" } as never)],
    ["unknown option", () => Sandbox.create({ manifest: yaml, region: "nyc3" } as never)],
] as const) {
    try {
        await run();
    } catch (err) {
        if (!(err instanceof SandboxError)) throw err;
        console.log(`${label}: ${err.constructor.name}: ${err.message}`);
    }
}
