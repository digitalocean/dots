/**
 * Move a large file in and out of a sandbox with `files.upload` and `files.download`.
 *
 *   npx tsx examples/sandbox/24-large-files.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * Set SIZE_MIB to change the file size (default 40).
 * You should see a progress line while a file goes up, the same while it comes back, and
 * `round trip OK`. The bytes travel through DigitalOcean Spaces in parts, so a file of up to
 * 50 GiB is streamed from and to disk and never held in memory. Exit code is 0 on success.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "../../src/dots/sandbox/index.js";

const SIZE_MIB = Number(process.env.SIZE_MIB ?? "40");

async function sha256Of(file: string): Promise<string> {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest("hex");
}

const show = (label: string) => (done: number, total: number) =>
    void process.stdout.write(`\r${label} ${((100 * done) / Math.max(total, 1)).toFixed(1).padStart(5)}%`);

const tmp = await mkdtemp(join(tmpdir(), "dots-large-"));
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
try {
    const source = join(tmp, "big.bin");
    const copy = join(tmp, "copy.bin");

    // 1. Make a local file of random bytes.
    await writeFile(source, Buffer.concat(Array.from({ length: SIZE_MIB }, () => randomBytes(1 << 20))));

    // 2. Upload it by path. The file is hashed first, then sent in parallel parts.
    const up = await sbx.files.upload("/workspace/big.bin", source, { onProgress: show("upload  ") });
    console.log(`\nuploaded ${up.bytesWritten} bytes, transfer ${up.transferId}`);

    // 3. The sandbox has the file: check its size from inside.
    console.log("in sandbox:", (await sbx.exec("stat -c %s /workspace/big.bin", { check: true })).stdout.trim());

    // 4. Download it to a new path. The bytes are checked against their SHA-256
    //    and renamed into place only when they match.
    const down = await sbx.files.download("/workspace/big.bin", copy, { onProgress: show("download") });
    console.log(`\ndownloaded ${down.bytesWritten} bytes, transfer ${down.transferId}`);

    const [a, b] = await Promise.all([sha256Of(source), sha256Of(copy)]);
    if (!(a === b && b === up.sha256 && up.sha256 === down.sha256)) throw new Error("the hashes differ");
    console.log("round trip OK");
} finally {
    await rm(tmp, { recursive: true, force: true });
}
