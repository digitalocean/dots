/**
 * Send input to a command: an interactive session, then the one-line form.
 *
 *   npx tsx examples/sandbox/04-stdin.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the two lines echoed back by cat, then "3" for the wc -l demo.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Start cat with stdin open and write two lines to it.
const session = await sbx.exec.start(["cat"]);
await session.writeStdin("first line\n");
await session.writeStdin("second line\n");

// 3. Close stdin so cat sees the end of input, then wait for it to finish.
await session.closeStdin();
const result = await session.wait();
console.log("3. cat printed:");
console.log(result.stdout.trimEnd());

// 4. For a single input, pass stdin to exec. It is sent and then closed.
const count = await sbx.exec("wc -l", { stdin: "a\nb\nc\n" });
console.log(`4. wc -l counted: ${count.stdout.trim()}`);
