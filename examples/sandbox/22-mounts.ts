/**
 * Mount one Spaces or S3 bucket twice, read-only and read-write, and use both.
 *
 *   SPACES_BUCKET=my-bucket SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com \
 *   SPACES_ACCESS_KEY=... SPACES_SECRET_KEY=... npx tsx examples/sandbox/22-mounts.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address), a team
 * enrolled for S3 mounts, and a bucket you can write to. SPACES_PREFIX is optional and limits both mounts
 * to a folder in the bucket. Without the SPACES_* variables the script says what is missing and exits.
 * You should see a write to the read-only mount fail, a write to the read-write mount work, the file in
 * the listing, then the file removed again and the sandbox deleted.
 *
 * `mounts` takes up to 8. `path` is a plain absolute path below /workspace, `bucket` is the name only,
 * `endpoint` is an https:// URL, and `prefix` limits the mount to a folder in the bucket. The keys are
 * used for the mount only: they are not put in the sandbox environment and are never returned by the API.
 * `mounts` cannot be combined with `restoreFromSnapshotId`.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

const { SPACES_BUCKET, SPACES_ENDPOINT, SPACES_ACCESS_KEY, SPACES_SECRET_KEY, SPACES_PREFIX } = process.env;
if (!SPACES_BUCKET || !SPACES_ENDPOINT || !SPACES_ACCESS_KEY || !SPACES_SECRET_KEY) {
    console.log("Set SPACES_BUCKET, SPACES_ENDPOINT, SPACES_ACCESS_KEY and SPACES_SECRET_KEY to run this example.");
    process.exit(0);
}

const bucket = {
    bucket: SPACES_BUCKET,
    endpoint: SPACES_ENDPOINT,
    accessKey: SPACES_ACCESS_KEY,
    secretKey: SPACES_SECRET_KEY,
    prefix: SPACES_PREFIX || undefined,
};
const RO = "/workspace/readonly";
const RW = "/workspace/readwrite";
const name = `sandbox-example-${Date.now().toString(36)}.txt`;

// 1. Create a sandbox with the bucket mounted twice: once read-only, once read-write.
console.log("1. create a sandbox with two mounts");
const sbx = await Sandbox.create({
    mounts: [
        { path: RO, readOnly: true, ...bucket },
        { path: RW, readOnly: false, ...bucket },
    ],
});
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
try {
    console.log(`   sandbox ${sbx.sandboxId}`);
    console.log(`   ${RO}  read-only`);
    console.log(`   ${RW}  read-write`);

    // 2. Writing to the read-only mount fails.
    console.log("2. write to the read-only mount (this should fail)");
    const denied = await sbx.exec(`echo hello > ${RO}/${name}`);
    console.log(`   exit ${denied.exitCode}: ${denied.stderr.trim() || denied.stdout.trim() || "(no output)"}`);
    if (denied.exitCode === 0) throw new Error("the write to the read-only mount worked, which it should not");

    // 3. Writing to the read-write mount works.
    console.log("3. write to the read-write mount (this should work)");
    await sbx.exec(`echo hello > ${RW}/${name}`, { check: true });
    console.log(`   wrote ${RW}/${name}`);

    // 4. List the read-write mount: the file is there.
    console.log("4. list the read-write mount");
    const listing = await sbx.exec(`ls -la ${RW}`, { check: true });
    console.log(listing.stdout.trimEnd().replace(/^/gm, "   "));
    if (!listing.stdout.includes(name)) throw new Error(`${name} is not in the listing`);

    // 5. Delete the file from the read-write mount and check it is gone.
    console.log("5. delete the file from the read-write mount");
    await sbx.exec(`rm ${RW}/${name}`, { check: true });
    const after = await sbx.exec(`ls ${RW}`, { check: true });
    console.log(`   file still listed: ${after.stdout.includes(name)}`);
    if (after.stdout.includes(name)) throw new Error(`${name} is still in the listing`);
} finally {
    // Best effort: do not leave the file in your bucket if a step above failed.
    await sbx.exec(`rm -f ${RW}/${name}`).catch(() => undefined);
    // 6. Delete the sandbox.
    console.log(`6. delete the sandbox: ${await sbx.kill()}`);
}
