/**
 * Snapshot a sandbox: create, wait until ready, get, list, delete.
 *
 *   npx tsx examples/sandbox/07-snapshots.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the snapshot go from SNAPSHOT_STATE_CREATING to SNAPSHOT_STATE_COMPLETE, then be deleted.
 * Snapshot.list is not available on the internal test API yet; the script says so and goes on.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { NotFoundError, Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox and put a file in it. `await using` deletes the sandbox at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
await sbx.exec("echo 'state to keep' > /tmp/marker.txt", { check: true });
console.log(`1. sandbox ${sbx.sandboxId}`);

// 2. Take a snapshot. The name is 1 to 63 lowercase letters, digits or hyphens, so add a suffix.
//    ttl is optional: the snapshot expires after that long.
const snapshot = await sbx.createSnapshot({ name: `example-${Date.now().toString(36)}`, ttl: "1h" });
process.once("SIGINT", () => void Snapshot.delete(snapshot.snapshotId).finally(() => process.exit(130)));
try {
    console.log(`2. created ${snapshot.snapshotId}, state ${snapshot.state}`);

    // 3. Wait until it is complete. This throws if the snapshot fails.
    await snapshot.waitUntilReady();
    console.log(`3. ready: state ${snapshot.state}, size ${snapshot.info.sizeBytes ?? "unknown"} bytes`);

    // 4. Fetch it again by id.
    const fetched = await Snapshot.get(snapshot.snapshotId);
    console.log(`4. get: name ${fetched.name}, state ${fetched.state}`);

    // 5. List the snapshots of this sandbox.
    try {
        let mine = false;
        for await (const s of Snapshot.list({ sandboxId: sbx.sandboxId })) {
            if (s.snapshotId === snapshot.snapshotId) mine = true;
        }
        console.log(`5. list: found in list: ${mine}`);
    } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
        console.log(`5. Snapshot.list is not available yet (requestId ${err.requestId ?? "none"})`);
    }
} finally {
    // 6. Delete the snapshot, also when a step above failed.
    console.log(`6. delete: deleted ${await Snapshot.delete(snapshot.snapshotId)}`);
}
