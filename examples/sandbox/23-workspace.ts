/**
 * Keep files across sandboxes with a persistent workspace.
 *
 *   npx tsx examples/sandbox/23-workspace.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a file written in one sandbox, the sandbox deleted, and the same file read back in a
 * second sandbox that uses the same workspace. The workspace and both sandboxes are deleted at the end.
 *
 * A workspace is a disk that outlives any one sandbox. Pass its id as `workspaceId` to `Sandbox.create`
 * and it appears at /workspace. `workspaceId` cannot be combined with `restoreFromSnapshotId` or `mounts`.
 * After a sandbox is deleted the workspace is RELEASING for a moment, so wait until it is AVAILABLE
 * before you reuse or delete it. Deleting a workspace that is still attached raises ConflictError.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Workspace } from "../../src/dots/sandbox/index.js";

// 1. Create a 1 GiB workspace.
const workspace = await Workspace.create({ sizeLimitGib: 1, name: "sandbox-example" });
console.log(`1. workspace ${workspace.workspaceId} (${workspace.state})`);
let sbx: Sandbox | undefined;
process.once("SIGINT", () => void sbx?.kill().finally(() => workspace.delete().finally(() => process.exit(130))));
try {
    await workspace.waitUntilAvailable();

    // 2. Create a sandbox with the workspace and write a file under /workspace.
    sbx = await Sandbox.create({ workspaceId: workspace.workspaceId });
    console.log(`2. sandbox ${sbx.sandboxId} uses workspace ${sbx.info.workspaceId}`);
    await sbx.exec("echo 'saved in the workspace' > /workspace/note.txt", { check: true });
    console.log("   wrote /workspace/note.txt");

    // 3. Delete the sandbox. The workspace keeps the file.
    await sbx.kill();
    sbx = undefined;
    console.log("3. deleted the first sandbox");

    // 4. Wait until the workspace is saved and AVAILABLE again.
    await workspace.waitUntilAvailable();
    console.log(`4. workspace is ${workspace.state}`);

    // 5. Create a second sandbox with the same workspace and read the file back.
    sbx = await Sandbox.create({ workspaceId: workspace.workspaceId });
    const result = await sbx.exec("cat /workspace/note.txt", { check: true });
    console.log(`5. second sandbox ${sbx.sandboxId} read: ${result.stdout.trim()}`);
    if (result.stdout.trim() !== "saved in the workspace") throw new Error("the file did not persist");
} finally {
    // 6. Clean up: delete the sandbox, wait for the workspace to be released, then delete it.
    if (sbx) await sbx.kill().catch(() => false);
    await workspace.waitUntilAvailable().catch(() => undefined);
    await workspace.delete();
    console.log("6. deleted the sandbox and the workspace");
}
