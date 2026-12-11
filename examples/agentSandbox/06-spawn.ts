/**
 * box.spawn: a background command. box.exec runs and waits; spawn starts one and returns while it runs.
 * box.processes lists the background commands, and box.exec.start gives live stdin.
 *
 *   npx tsx examples/agentSandbox/06-spawn.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a server answer a request, the background commands listed, then python reply to two lines of live stdin.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");
await using box = await Sandbox.create({ manifest });
await box.exec("mkdir -p /workspace/site && echo '<h1>hello from a background server</h1>' > /workspace/site/index.html", { check: true });

// spawn returns a Command. Without `stdin` the command runs in the background.
const server = await box.spawn("python3", { args: ["-m", "http.server", "8080"], cwd: "/workspace/site" });
const page = await box.exec("for i in $(seq 20); do curl -sf localhost:8080/ && exit 0; sleep 0.5; done; exit 1");
console.log(page.ok ? page.stdout.trim() : `the server did not answer: ${page.stderr}`);
console.log("background commands:", (await box.processes.list()).length);
await server.kill();

// Live stdin: a background command has none, so use box.exec.start and write while it runs.
const py = await box.exec.start(["python3", "-i"]);
await py.writeStdin("print(1 + 1)\n");
await py.writeStdin("print('done')\n");
await py.closeStdin();
const done = await py.wait();
process.stdout.write(done.stdout);
console.log("exit code", done.exitCode);
