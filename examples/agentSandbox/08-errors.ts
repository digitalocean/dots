/**
 * Errors: harness errors arrive as the sandbox error classes, and a call the object cannot do throws
 * UnsupportedError before any request.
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

// 2. A manifest cannot be combined with a bare sandbox's options, and a misspelled option is rejected.
await show("2. manifest with template", () => Sandbox.create({ manifest, template: "coding-base" } as never));
await show("3. unknown option", () => Sandbox.create({ manifest, size_slug: "x" } as never));

// 4. A harness 404 is the sandbox NotFoundError, so one catch covers both APIs.
await show("4. getSession that does not exist", () => Sandbox.getSession("00000000-0000-0000-0000-000000000000"));
try {
    await Sandbox.getSession("00000000-0000-0000-0000-000000000000");
} catch (err) {
    console.log(`  instanceof NotFoundError: ${err instanceof NotFoundError}`);
}

await using box = await Sandbox.create({ manifest });

// 5. box.exec runs through the harness exec: options it cannot honor are refused before the request.
await show("5. env", () => box.exec("ls", { env: { CI: "1" } }));
await show("6. exec.start", () => box.exec.start());

// 7. The sandbox API members are refused too. The message names the box.agent call to use, when there is one.
await show("7. files", () => box.files);
await show("8. getInfo", () => box.getInfo());
await show("9. commands", () => box.commands);

// 10. A bare sandbox is the mirror image: its `agent` calls reject with UnsupportedError (see examples/sandbox).
await using bare = await Sandbox.create();
await show("8. bare.agent", () => bare.agent);
