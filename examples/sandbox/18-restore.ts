/**
 * Start a new sandbox from a snapshot: the memory and disk come back as they were.
 *
 *   npx tsx examples/sandbox/18-restore.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a file and a running process written in the first sandbox, a snapshot taken,
 * and a second sandbox that already has the file when it starts.
 *
 * Pass `restoreFromSnapshotId` to start from a snapshot. `size` must match the source sandbox (pass it
 * if the source did not use the default). `envVars` must be empty: the snapshot keeps its environment.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

await using source = await Sandbox.create();
process.once("SIGINT", () => void source.kill().finally(() => process.exit(130)));
await source.exec("echo 'from the first sandbox' > /workspace/note.txt", { check: true });
console.log(`source    ${source.sandboxId}`);

const name = `example-${Date.now().toString(36)}`;
const snapshot = await source.createSnapshot({ name, ttl: "1h" });
process.once("SIGINT", () => void Snapshot.delete(snapshot.snapshotId).finally(() => process.exit(130)));
try {
    await snapshot.waitUntilReady();
    console.log(`snapshot  ${snapshot.snapshotId}  state ${snapshot.state}`);

    // The snapshot is a copy: the source can go away first.
    await using copy = await Sandbox.create({ restoreFromSnapshotId: snapshot.snapshotId });
    console.log(`restored  ${copy.sandboxId}`);
    const note = await copy.exec("cat /workspace/note.txt", { check: true });
    console.log(`file      ${note.stdout.trim()}`);
} finally {
    console.log(`delete    snapshot deleted: ${await Snapshot.delete(snapshot.snapshotId)}`);
}
