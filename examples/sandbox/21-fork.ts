/**
 * Fork a sandbox: start copies of its current state.
 *
 *   npx tsx examples/sandbox/21-fork.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see two forks start, each already holding the file written before the fork, and
 * the one snapshot they share.
 *
 * `fork(count)` takes 1 to 4. Every fork starts from one snapshot that you own: it counts against
 * your snapshot quota until you delete it, and deleting it does not affect the forks. A fork that
 * cannot start comes back as an `error` in its place while the others start, so check each result.
 * The source must be running or paused and have no workspace. A retry creates new forks.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

await using source = await Sandbox.create();
process.once("SIGINT", () => void source.kill().finally(() => process.exit(130)));
await source.exec("echo 'written before the fork' > /workspace/note.txt", { check: true });

const forks = await source.fork(2);
const started = forks.flatMap((f) => (f.sandbox ? [f.sandbox] : []));
const snapshotId = forks.find((f) => f.snapshotId)?.snapshotId;
process.once("SIGINT", () => void Promise.all(started.map((s) => s.kill())).finally(() => process.exit(130)));
try {
    for (const [i, f] of forks.entries()) {
        if (f.error) {
            console.log(`fork ${i}    did not start: ${f.error.id}: ${f.error.message}`);
            continue;
        }
        const note = await f.sandbox!.exec("cat /workspace/note.txt", { check: true });
        console.log(`fork ${i}    ${f.sandbox!.sandboxId}  note: ${note.stdout.trim()}`);
    }
    console.log(`snapshot  ${snapshotId ?? "none"} (shared by the forks)`);
} finally {
    await Promise.all(started.map((s) => s.kill()));
    if (snapshotId) console.log(`delete    snapshot deleted: ${await Snapshot.delete(snapshotId)}`);
}
