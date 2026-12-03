/**
 * Roll a sandbox back to one of its own snapshots, keeping the same sandbox id.
 *
 *   npx tsx examples/sandbox/20-rollback.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a file written, a snapshot taken, the file changed and a second file added,
 * and then `rollback` put the sandbox back: the first file is as it was and the second is gone.
 *
 * `rollback` restores the boot disk and memory from the snapshot and returns once the sandbox is
 * running again. Running commands end and in-flight file transfers are cancelled. The snapshot
 * must be a COMPLETE snapshot of this same sandbox. A sandbox with a workspace cannot be rolled back.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
await sbx.exec("echo before > /workspace/a.txt", { check: true });

const snapshot = await sbx.createSnapshot({ name: `example-${Date.now().toString(36)}`, ttl: "1h" });
process.once("SIGINT", () => void Snapshot.delete(snapshot.snapshotId).finally(() => process.exit(130)));
try {
    await snapshot.waitUntilReady();
    console.log(`snapshot  ${snapshot.snapshotId}`);

    await sbx.exec("echo after > /workspace/a.txt && echo extra > /workspace/b.txt", { check: true });
    const changed = await sbx.exec("cat /workspace/a.txt; ls /workspace", { check: true });
    console.log(`changed   ${changed.stdout.trim().replace(/\n/g, ", ")}`);

    const info = await sbx.rollback(snapshot.snapshotId);
    console.log(`rollback  same id ${info.sandboxId === sbx.sandboxId}, state ${info.state}`);

    const restored = await sbx.exec("cat /workspace/a.txt; ls /workspace", { check: true });
    console.log(`restored  ${restored.stdout.trim().replace(/\n/g, ", ")}`);
} finally {
    console.log(`delete    snapshot deleted: ${await Snapshot.delete(snapshot.snapshotId)}`);
}
