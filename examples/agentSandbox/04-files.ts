/**
 * box.files: the bare sandbox files API on an agent sandbox: upload, download, list, move, remove.
 *
 *   npx tsx examples/agentSandbox/04-files.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a local file uploaded, listed, read back through exec, downloaded to disk and removed.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");
await using box = await Sandbox.create({ manifest });

const dir = await mkdtemp(join(tmpdir(), "agent-sandbox-"));
await writeFile(join(dir, "local.txt"), "copied in\n");

// Paths are absolute in the sandbox. upload takes bytes, a local path or a stream (see FileSource).
await box.files.makeDir("/workspace/demo");
await box.files.upload("/workspace/demo/local.txt", await readFile(join(dir, "local.txt")));
console.log("in the sandbox:", (await box.exec("cat /workspace/demo/local.txt")).stdout.trim());
console.log("list:", (await box.files.list("/workspace/demo")).map((e) => `${e.name} (${e.size} bytes)`).join(", "));

await box.files.download("/workspace/demo/local.txt", join(dir, "back.txt"));
console.log("downloaded:", (await readFile(join(dir, "back.txt"), "utf8")).trim());

await box.files.remove("/workspace/demo/local.txt");
console.log("exists after remove:", await box.files.exists("/workspace/demo/local.txt"));
