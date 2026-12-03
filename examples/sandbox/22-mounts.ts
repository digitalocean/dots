/**
 * Mount a Spaces or S3 bucket into a sandbox with FUSE.
 *
 *   SPACES_BUCKET=my-bucket SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com \
 *   SPACES_ACCESS_KEY=... SPACES_SECRET_KEY=... npx tsx examples/sandbox/22-mounts.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address), and a
 * team enrolled for S3 mounts. Without the SPACES_* variables the script says what is missing and exits.
 * You should see the bucket's files listed under /workspace/data, read-only.
 *
 * `mounts` takes up to 8. `path` is a plain absolute path below /workspace, `bucket` is the name only,
 * `endpoint` is an https:// URL, and `prefix` limits the mount to a folder in the bucket. The keys are used
 * for the mount only: they are not put in the sandbox environment and are never returned by the API.
 * `mounts` cannot be combined with `restoreFromSnapshotId`.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

const { SPACES_BUCKET, SPACES_ENDPOINT, SPACES_ACCESS_KEY, SPACES_SECRET_KEY } = process.env;
if (!SPACES_BUCKET || !SPACES_ENDPOINT || !SPACES_ACCESS_KEY || !SPACES_SECRET_KEY) {
    console.log("Set SPACES_BUCKET, SPACES_ENDPOINT, SPACES_ACCESS_KEY and SPACES_SECRET_KEY to run this example.");
    process.exit(0);
}

await using sbx = await Sandbox.create({
    mounts: [
        {
            path: "/workspace/data",
            bucket: SPACES_BUCKET,
            endpoint: SPACES_ENDPOINT,
            accessKey: SPACES_ACCESS_KEY,
            secretKey: SPACES_SECRET_KEY,
            readOnly: true,
        },
    ],
});
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

const listing = await sbx.exec("ls -la /workspace/data | head -20", { check: true });
console.log(listing.stdout.trim());
const write = await sbx.exec("touch /workspace/data/x 2>&1");
console.log(`write     exit ${write.exitCode} (read-only mount): ${write.stdout.trim()}`);
