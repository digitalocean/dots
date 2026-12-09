/**
 * Start a new sandbox from a snapshot: the memory and disk come back as they were.
 *
 *   npx tsx examples/sandbox/18-restore.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a file written in the first sandbox, a snapshot taken, and a second sandbox
 * that already has the file when it starts.
 *
 * Pass `restoreFromSnapshotId` to start from a snapshot. `size` must match the source sandbox (pass it
 * if the source did not use the default). `envVars` must be empty: the snapshot keeps its environment.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

// 1. Create the first sandbox and write a file in it. `await using` deletes it at the end.
await using source = await Sandbox.create();
process.once("SIGINT", () => void source.kill().finally(() => process.exit(130)));
await source.exec("echo 'from the first sandbox' > /workspace/note.txt", { check: true });
console.log(`1. source ${source.sandboxId}`);

// 2. Take a snapshot of it. The finally block deletes the snapshot.
const snapshot = await source.createSnapshot({ name: `example-${Date.now().toString(36)}`, ttl: "1h" });
process.once("SIGINT", () => void Snapshot.delete(snapshot.snapshotId).finally(() => process.exit(130)));
try {
    // 3. Wait until the snapshot is complete.
    await snapshot.waitUntilReady();
    console.log(`3. snapshot ${snapshot.snapshotId}, state ${snapshot.state}`);

    // 4. Start a second sandbox from it. The snapshot is a copy, so the source could go away first.
    await using copy = await Sandbox.create({ restoreFromSnapshotId: snapshot.snapshotId });
    console.log(`4. restored ${copy.sandboxId}`);

    // 5. The file is already there.
    const note = await copy.exec("cat /workspace/note.txt", { check: true });
    console.log(`5. file: ${note.stdout.trim()}`);
} finally {
    // 6. Delete the snapshot.
    console.log(`6. delete: snapshot deleted ${await Snapshot.delete(snapshot.snapshotId)}`);
}
