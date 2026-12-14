/**
 * A keep_alive PTY: start, detach, list, reattach, then kill.
 *
 *   npx tsx examples/sandbox/26-keep-alive.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * With `keepAlive: true` the guest PTY keeps running after you close the stream, so you can
 * list it by exec id, attach again for new output, and kill it when finished.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Start a long-running PTY that survives disconnect.
const session = await sbx.exec.start(
    ["bash", "-lc", "i=0; while :; do i=$((i+1)); echo tick-$i; sleep 1; done"],
    { pty: true, keepAlive: true },
);
const execId = session.execId!;
console.log(`started keep_alive exec ${execId}`);

// 3. Read a little output, then close the stream. The process keeps running.
let ticks = 0;
for await (const event of session) {
    if (event.type === "stdout" || event.type === "stderr") {
        process.stdout.write(event.text);
        if (event.text.includes("tick-")) ticks++;
        if (ticks >= 2) break;
    }
}
session.close();
console.log(`detached; exec ${execId} still running`);

// 4. List keep_alive PTYs and find this one.
const listed = await sbx.exec.list();
console.log(
    "listed:",
    listed.map((e) => ({ execId: e.execId, argv: e.argv, workdir: e.workdir })),
);
if (!listed.some((e) => e.execId === execId)) {
    throw new Error(`expected ${execId} in exec.list()`);
}

// 5. Reattach and read more ticks from now on (no scrollback).
const again = await sbx.exec.attach(execId);
ticks = 0;
for await (const event of again) {
    if (event.type === "stdout" || event.type === "stderr") {
        process.stdout.write(event.text);
        if (event.text.includes("tick-")) ticks++;
        if (ticks >= 2) break;
    }
}
again.close();
console.log(`reattached and read ${ticks} more ticks`);

// 6. Kill the keep_alive PTY so it does not sit until the sandbox is deleted.
await sbx.exec.kill(execId);
console.log(`killed ${execId}; remaining:`, await sbx.exec.list());
