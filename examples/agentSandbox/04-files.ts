/**
 * box.agent.files: the harness files API on the agent session. `box.files` is refused on an agent sandbox:
 * the sandbox files API does not serve a session's sandbox.
 *
 *   npx tsx examples/agentSandbox/04-files.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the refusal, then a local file copied in, read back through exec and copied out again.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox, UnsupportedError } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");
await using box = await Sandbox.create({ manifest });

try {
    void box.files;
} catch (err) {
    if (!(err instanceof UnsupportedError)) throw err;
    console.log(`UnsupportedError: ${err.message}`);
}

// box.agent.files copies files of any size, relative to /workspace, with checksums.
const dir = await mkdtemp(join(tmpdir(), "agent-sandbox-"));
await writeFile(join(dir, "local.txt"), "copied in\n");
await box.agent.files.copyFromLocal(join(dir, "local.txt"), "local.txt");
console.log("in the sandbox:", (await box.exec("cat /workspace/local.txt")).stdout.trim());
await box.agent.files.copyToLocal("local.txt", join(dir, "back.txt"));
console.log("copied back:", (await readFile(join(dir, "back.txt"), "utf8")).trim());
