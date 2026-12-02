/**
 * Interactive shell into a DigitalOcean Sandbox (MSANDBOX-777).
 *
 *   export DIGITALOCEAN_ACCESS_TOKEN=...
 *   npx tsx examples/sandbox/12-shell.ts [sandbox-id]
 *
 * With no sandbox-id, creates a temporary coding-base sandbox, opens a shell,
 * then deletes it on exit.
 */

import { Sandbox } from "../../src/dots/sandbox/index.js";

async function main(): Promise<void> {
    const sandboxId = process.argv[2];
    if (sandboxId) {
        const sbx = await Sandbox.get(sandboxId);
        await sbx.shell();
        return;
    }

    await using sbx = await Sandbox.create();
    console.error(`sandbox ${sbx.sandboxId} ready — type to interact, Ctrl-D or exit to leave`);
    await sbx.shell();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
