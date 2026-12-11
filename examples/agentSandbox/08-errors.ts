/**
 * Errors: API failures arrive as the sandbox error classes, and an option or call that cannot be honored throws
 * UnsupportedError or SandboxError before any request.
 *
 *   npx tsx examples/agentSandbox/08-errors.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see each case with its class name and message.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { NotFoundError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");

async function show(label: string, run: () => unknown): Promise<void> {
    try {
        await run();
        console.log(`${label}\n  no error (unexpected)`);
    } catch (err) {
        if (!(err instanceof SandboxError)) throw err; // not an SDK error: a bug in your code
        console.log(`${label}\n  ${err.constructor.name}: ${err.message}`);
    }
}

// 1. A manifest that names no agent is refused. Use Sandbox.create() for a bare sandbox.
await show("1. harness: sandbox", () => Sandbox.create({ manifest: "harness: sandbox\n" }));

// 2. A manifest key with no home in the create body is refused by name, not dropped. A manifest cannot be
// combined with sandbox options, and a misspelled option is rejected.
await show("2. manifest key with no home", () => Sandbox.create({ manifest: { harness: "opencode", resources: { cpu: 2 } } }));
await show("3. manifest with template", () => Sandbox.create({ manifest, template: "coding-opencode" } as never));
await show("4. unknown option", () => Sandbox.create({ manifest, size_slug: "x" } as never));
await show("5. snapshot restore", () => Sandbox.create({ agent: { harness: "opencode" }, restoreFromSnapshotId: "s" } as never));

// 6. A 404 is the sandbox NotFoundError.
await show("6. getSession that does not exist", () => Sandbox.getSession("00000000-0000-0000-0000-000000000000"));
try {
    await Sandbox.getSession("00000000-0000-0000-0000-000000000000");
} catch (err) {
    console.log(`  instanceof NotFoundError: ${err instanceof NotFoundError}`);
}

await using box = await Sandbox.create({ manifest });

// 7. exec, files and commands work on an agent sandbox, so a failed command is a CommandError and a missing
// file a NotFoundError.
await show("7. check: true", () => box.exec("exit 4", { check: true }));
await show("8. missing file", () => box.files.getInfo("/workspace/nope"));

// 9. A sandbox created without an agent has no agent routes: the API answers 404 `session not found`.
await using bare = await Sandbox.create();
await show("9. agent calls on a bare sandbox", () => bare.agent.run("hi"));
const noAgent = await Sandbox.getSession(bare.sandboxId);
await show("10. the same sandbox as an AgentSandbox", () => noAgent.agent.history());
