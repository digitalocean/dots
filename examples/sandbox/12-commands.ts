/**
 * Background commands: start one, list it, read its output, signal it, wait for another.
 *
 *   npx tsx examples/sandbox/12-commands.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a server start, the command listed by pid, two lines of its log,
 * a SIGTERM, an empty list, and a short command that finishes with exit 0.
 *
 * Two backend limits to know about:
 *  - Output is only readable while a command runs. commands.run on a command that exits
 *    at once can fail with NotFoundError, so use long-running commands and sleep.
 *  - commands have no working stdin (it answers 404). Use exec.start for stdin (example 4).
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 1. commands.start returns once the process runs, and it keeps running after that.
//    A shell string needs bash: pass "bash" with args ["-lc", "..."].
const server = await sbx.commands.start("bash", {
    args: ["-lc", "python3 -u -m http.server 8000 2>&1"],
    cwd: "/tmp",
});
console.log(`started   pid ${server.pid}`);

// 2. list shows what is running. Look it up by pid.
const running = await sbx.commands.list();
for (const c of running) console.log(`list      pid ${c.pid}  ${c.cmd}`);

// 3. Attach by pid and read output. An attach shows what the command prints from then on,
//    not what it printed before, so attach first and make the server log afterwards.
const attached = sbx.commands.connect(server.pid); // no request; just a handle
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
for (const line of lines) console.log(`output    ${line.split("\n")[0]}`);

// 4. Stop it. kill sends SIGTERM by default; SIGKILL is the other choice.
await server.kill("SIGTERM");
await new Promise((r) => setTimeout(r, 1000));
console.log(`killed    running now: ${(await sbx.commands.list()).length}`);

// 5. wait collects the output and exit code of a command that finishes. It reads from the
//    moment it attaches, so the command sleeps first.
const job = await sbx.commands.start("bash", { args: ["-lc", "sleep 1; echo working; sleep 2; echo done"] });
const result = await job.wait({ onStdout: (text) => process.stdout.write(`[live]    ${text}`) });
console.log(`finished  exit ${result.exitCode}, ${result.stdout.split("\n").filter(Boolean).length} lines`);
