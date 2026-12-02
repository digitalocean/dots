/**
 * Persistent Python snippets in a DigitalOcean Sandbox (MSANDBOX-775).
 *
 *   export DIGITALOCEAN_ACCESS_TOKEN=...
 *   npx tsx examples/sandbox/13-run-code.ts
 *
 * Prints `10`: `x = 5` then `print(x * 2)` share interpreter globals for the
 * duration of the CodeInterpreter session.
 */

import { Sandbox } from "../../src/dots/sandbox/index.js";

async function main(): Promise<void> {
    await using sbx = await Sandbox.create();
    await using ci = sbx.codeInterpreter();
    await ci.run("x = 5");
    const result = await ci.run("print(x * 2)");
    console.log(result.stdout.trim());
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
