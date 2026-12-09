/**
 * Roll a sandbox back to one of its own snapshots, keeping the same sandbox id.
 *
 *   npx tsx examples/sandbox/20-rollback.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see eight steps: create a sandbox, snapshot it, change files, check the changes are
 * there, roll back, check the changes are gone, then delete the snapshot and the sandbox.
 *
 * `rollback` restores the boot disk and memory from the snapshot and returns once the sandbox is
 * running again. Running commands end and in-flight file transfers are cancelled. The snapshot
 * must be a COMPLETE snapshot of this same sandbox. A sandbox with a workspace cannot be rolled back.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

// 1. Create the sandbox and write two files. The finally block deletes it.
console.log("1. create a sandbox with keep.txt and remove-me.txt");
const sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
let snapshot: Snapshot | undefined;
try {
    await sbx.exec("echo original > /workspace/keep.txt && echo doomed > /workspace/remove-me.txt", { check: true });
    const before = await sbx.exec(
        'for f in keep.txt remove-me.txt new.txt; do printf "%s=%s  " "$f" "$(cat /workspace/$f 2>/dev/null || echo "(missing)")"; done',
        { check: true },
    );
    console.log(`   sandbox ${sbx.sandboxId}`);
    console.log(`   state: ${before.stdout.trim()}`);

    // 2. Snapshot it. This is the state we will roll back to.
    console.log("2. create a snapshot and wait until it is ready");
    snapshot = await sbx.createSnapshot({ name: `example-${Date.now().toString(36)}`, ttl: "1h" });
    process.once("SIGINT", () => void Snapshot.delete(snapshot!.snapshotId).finally(() => process.exit(130)));
    await snapshot.waitUntilReady();
    console.log(`   snapshot ${snapshot.snapshotId}, state ${snapshot.state}`);

    // 3. Make changes: edit one file, delete another, add a new one.
    console.log("3. make changes");
    await sbx.exec("echo changed > /workspace/keep.txt && rm /workspace/remove-me.txt && echo added > /workspace/new.txt", { check: true });

    // 4. Check the changes are there.
    console.log("4. check the changes are there");
    const changed = await sbx.exec(
        'for f in keep.txt remove-me.txt new.txt; do printf "%s=%s  " "$f" "$(cat /workspace/$f 2>/dev/null || echo "(missing)")"; done',
        { check: true },
    );
    console.log(`   state: ${changed.stdout.trim()}`);
    if (changed.stdout.trim() !== "keep.txt=changed  remove-me.txt=(missing)  new.txt=added") {
        throw new Error(`the changes are not there: ${changed.stdout.trim()}`);
    }

    // 5. Roll back. The sandbox keeps its id.
    console.log("5. roll back to the snapshot");
    const info = await sbx.rollback(snapshot.snapshotId);
    console.log(`   same id ${info.sandboxId === sbx.sandboxId}, state ${info.state}, restored from ${info.restoredFromSnapshotId ?? "unknown"}`);

    // 6. Check the changes are gone: the files are as they were when the snapshot was taken.
    console.log("6. check the changes are gone");
    const restored = await sbx.exec(
        'for f in keep.txt remove-me.txt new.txt; do printf "%s=%s  " "$f" "$(cat /workspace/$f 2>/dev/null || echo "(missing)")"; done',
        { check: true },
    );
    console.log(`   state: ${restored.stdout.trim()}`);
    if (restored.stdout.trim() !== before.stdout.trim()) {
        throw new Error(`the rollback did not restore the files: ${restored.stdout.trim()}`);
    }
    console.log("   ok: the sandbox is back to its snapshot state");
} finally {
    // 7. and 8. Clean up: the snapshot costs storage and the sandbox bills while it exists.
    if (snapshot) console.log(`7. delete the snapshot: ${await Snapshot.delete(snapshot.snapshotId)}`);
    console.log(`8. delete the sandbox: ${await sbx.kill()}`);
}
