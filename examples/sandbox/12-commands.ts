/**
 * Background commands: start one, list it, read its output, signal it, wait for another.
 *
 *   npx tsx examples/sandbox/12-commands.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a server start, the command listed by pid, two lines of its log,
 * a SIGTERM, an empty list, and a short command that finishes with exit 0.
 *
 * Two backend limits: output is only readable while a command runs (commands.run on a command
 * that exits at once can fail with NotFoundError), and commands have no working stdin
 * (use exec.start, example 4).
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Start a web server in the background. start() returns once it runs, and it keeps running.
//    A shell string needs bash: pass "bash" with args ["-lc", "..."].
const server = await sbx.commands.start("bash", {
    args: ["-lc", "python3 -u -m http.server 8000 2>&1"],
    cwd: "/tmp",
});
console.log(`2. started pid ${server.pid}`);

// 3. List what is running.
const running = await sbx.commands.list();
for (const c of running) console.log(`3. list: pid ${c.pid}  ${c.cmd}`);

// 4. Attach by pid and read two log lines. An attach shows output from now on, not what was
//    printed before, so attach first and make the server log afterwards.
const attached = sbx.commands.connect(server.pid); // no request, just a handle
const lines: string[] = [];
const reader = (async () => {
    for await (const event of attached.stream()) {
        if (event.type === "stdout" || event.type === "stderr") {
            lines.push(event.text.trim());
            if (lines.length >= 2) break; // leaving the loop disconnects; the command keeps running
        }
    }
})();
await new Promise((r) => setTimeout(r, 1000));
await sbx.exec("curl -s -o /dev/null http://localhost:8000/; curl -s -o /dev/null http://localhost:8000/missing", { check: true });
await reader;
for (const line of lines) console.log(`4. output: ${line.split("\n")[0]}`);

// 5. Stop the server. kill sends SIGTERM by default; SIGKILL is the other choice.
await server.kill("SIGTERM");
await new Promise((r) => setTimeout(r, 1000));
console.log(`5. killed, running now: ${(await sbx.commands.list()).length}`);

// 6. Start a command that finishes, and wait for its output and exit code. It sleeps first
//    because wait() reads from the moment it attaches. (commands.run has no such limit: it uses wait=true.)
const job = await sbx.commands.start("bash", { args: ["-lc", "sleep 1; echo working; sleep 2; echo done"] });
const result = await job.wait({ onStdout: (text) => process.stdout.write(`   [live] ${text}`) });
console.log(`6. finished, exit ${result.exitCode}`);
