/**
 * Hello sandbox: create one, run two commands, delete it.
 *
 *   npx tsx examples/sandbox/01-hello.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the echo text, the kernel line, "exit code: 0" and "ok: true".
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. It is running when create() returns, and `await using` deletes it
//    when the script ends, even if a step fails.
await using sbx = await Sandbox.create();
console.log(`1. sandbox ${sbx.sandboxId} is ${sbx.state}`);
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Run a command and print what it wrote.
const hello = await sbx.exec("echo 'Hello from a sandbox'");
console.log(`2. ${hello.stdout.trim()}`);

// 3. Run another one and look at how it finished.
const uname = await sbx.exec("uname -a");
console.log(`3. ${uname.stdout.trim()}`);
console.log(`   exit code: ${uname.exitCode}`);
console.log(`   ok: ${uname.ok}`);
