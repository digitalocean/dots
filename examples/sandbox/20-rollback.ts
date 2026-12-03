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

/** The three files this example plays with, as one line: `keep.txt=...  remove-me.txt=...  new.txt=...`. */
async function files(sbx: Sandbox): Promise<string> {
    const r = await sbx.exec(
        'for f in keep.txt remove-me.txt new.txt; do printf "%s=%s  " "$f" "$(cat /workspace/$f 2>/dev/null || echo "(missing)")"; done',
        { check: true },
    );
    return r.stdout.trim();
}

function expect(label: string, actual: string, wanted: string): void {
    if (actual !== wanted) throw new Error(`${label}: expected "${wanted}" but got "${actual}"`);
}

// 1. Create the sandbox.
console.log("1. create a sandbox");
const sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
let snapshot: Snapshot | undefined;
try {
    console.log(`   sandbox ${sbx.sandboxId}`);
    await sbx.exec("echo original > /workspace/keep.txt && echo doomed > /workspace/remove-me.txt", { check: true });
    const before = await files(sbx);
    console.log(`   state     ${before}`);

    // 2. Snapshot it. The snapshot is what we will roll back to.
    console.log("2. create a snapshot and wait until it is ready");
    snapshot = await sbx.createSnapshot({ name: `example-${Date.now().toString(36)}`, ttl: "1h" });
    process.once("SIGINT", () => void Snapshot.delete(snapshot!.snapshotId).finally(() => process.exit(130)));
    await snapshot.waitUntilReady();
    console.log(`   snapshot ${snapshot.snapshotId}  state ${snapshot.state}`);

    // 3. Change things: edit one file, delete another, add a new one.
    console.log("3. make changes");
    await sbx.exec("echo changed > /workspace/keep.txt && rm /workspace/remove-me.txt && echo added > /workspace/new.txt", { check: true });

    // 4. The changes are there.
    console.log("4. verify the changes are there");
    const changed = await files(sbx);
    console.log(`   state     ${changed}`);
    expect("after the changes", changed, "keep.txt=changed  remove-me.txt=(missing)  new.txt=added");

    // 5. Roll back. The sandbox keeps its id.
    console.log("5. roll back to the snapshot");
    const info = await sbx.rollback(snapshot.snapshotId);
    console.log(`   same id ${info.sandboxId === sbx.sandboxId}, state ${info.state}, restored from ${info.restoredFromSnapshotId ?? "unknown"}`);

    // 6. The changes are gone: the files are as they were when the snapshot was taken.
    console.log("6. verify the changes are gone");
    const restored = await files(sbx);
    console.log(`   state     ${restored}`);
    expect("after the rollback", restored, before);
    console.log("   ok: the sandbox is back to its snapshot state");
} finally {
    // 7. and 8. Clean up: the snapshot costs storage and the sandbox bills while it exists.
    if (snapshot) console.log(`7. delete the snapshot: ${await Snapshot.delete(snapshot.snapshotId)}`);
    console.log(`8. delete the sandbox: ${await sbx.kill()}`);
}
