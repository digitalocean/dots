/**
 * An interactive shell in a sandbox, on your own terminal.
 *
 *   npx tsx examples/sandbox/17-shell.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address),
 * and a real terminal: it does not work in a pipe.
 * Try `ls /workspace`, then type `exit`. The script prints the shell's exit code.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
console.log(`1. sandbox ${sbx.sandboxId} ready. Try: ls /workspace, then exit`);

// 2. Open a shell on your terminal. It returns the shell's exit code when you exit.
const exitCode = await sbx.shell({ cwd: "/workspace" });
console.log(`2. shell exited with ${exitCode}`);
