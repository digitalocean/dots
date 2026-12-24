/**
 * Background exec: start, disconnect, list, get, attach, kill.
 *
 *   npx tsx examples/sandbox/29-background-exec.ts
 *
 * Prefer this over `commands.start` (deprecated). You should see an exec id,
 * the exec in the list while running, its state from get, output on attach,
 * then a kill.
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 1. Start in the background. The stream begins with `started` (execId);
//    closing the session leaves the process running.
const session = await sbx.exec.start(
    "bash -lc 'for i in 1 2 3 4 5 6 7 8 9 10; do echo tick $i; sleep 1; done; sleep 300'",
    { background: true },
);
const execId = session.execId!;
console.log(`1. started exec ${execId}`);
session.close();

try {
    // 2. List background (and keep-alive) execs.
    for (const info of await sbx.exec.list()) {
        console.log(`2. list: ${info.execId}  state=${info.state}  background=${info.background}`);
    }

    // 3. Get one by id: state while running, exitCode once exited.
    const got = await sbx.exec.get(execId);
    console.log(`3. get: state=${got.state} background=${got.background}`);

    // 4. Attach: for a background exec, retained output is replayed first.
    const attached = await sbx.exec.attach(execId);
    let seen = 0;
    for await (const event of attached.events()) {
        if (event.type === "truncated") {
            console.log(`4. truncated: dropped ${event.droppedBytes} bytes`);
        } else if (event.type === "stdout") {
            console.log(`4. output: ${event.text.trim()}`);
            if (++seen === 2) break;
        }
    }
    attached.close();

    // 5. Kill it.
    await sbx.exec.kill(execId);
    await new Promise((r) => setTimeout(r, 1000));
    const after = await sbx.exec.get(execId);
    console.log(`5. after kill: state=${after.state} exitCode=${after.exitCode}`);
} finally {
    try {
        await sbx.exec.kill(execId);
    } catch (err) {
        if (!(err instanceof SandboxError)) throw err;
    }
}
