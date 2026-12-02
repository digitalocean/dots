/**
 * Move a directory as a tar archive: upload one, download one.
 *
 *   npx tsx examples/sandbox/14-archive.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the tar built here, the files that appear in the sandbox, and the
 * directory read back as a tar. Paths must be under /workspace (the files API limit).
 * The tar code below is a small ustar writer and reader, so the example needs no package.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

// --- minimal tar helpers (regular files only, names under 100 bytes) ---
function makeTar(files: Record<string, string>): Uint8Array {
    const blocks: Buffer[] = [];
    for (const [name, text] of Object.entries(files)) {
        const body = Buffer.from(text);
        const header = Buffer.alloc(512);
        header.write(name, 0, 100);
        header.write("0000644\0", 100); // mode
        header.write("0000000\0", 108); // uid
        header.write("0000000\0", 116); // gid
        header.write(body.length.toString(8).padStart(11, "0") + "\0", 124); // size
        header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136); // mtime
        header.write("        ", 148); // checksum placeholder: eight spaces
        header.write("0", 156); // type: regular file
        header.write("ustar\0" + "00", 257);
        const sum = header.reduce((a, b) => a + b, 0);
        header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
        blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024)); // end of archive
    return new Uint8Array(Buffer.concat(blocks));
}

function readTar(tar: Uint8Array): Record<string, string> {
    const buf = Buffer.from(tar);
    const files: Record<string, string> = {};
    for (let at = 0; at + 512 <= buf.length && buf[at] !== 0; ) {
        const name = buf.toString("utf8", at, at + 100).replace(/\0.*$/, "");
        const size = parseInt(buf.toString("ascii", at + 124, at + 135), 8);
        const type = String.fromCharCode(buf[at + 156] || 48);
        if (type === "0") files[name] = buf.toString("utf8", at + 512, at + 512 + size);
        at += 512 + Math.ceil(size / 512) * 512;
    }
    return files;
}

await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

try {
    // 1. writeArchive extracts the tar into a directory of the sandbox.
    const tar = makeTar({
        "app/hello.txt": "hello from a tar\n",
        "app/data/numbers.txt": "1\n2\n3\n",
    });
    console.log(`built     tar of ${tar.length} bytes`);
    const written = await sbx.files.writeArchive("/workspace/project", tar);
    console.log(`uploaded  ${JSON.stringify(written)}`);
    const tree = await sbx.exec("cd /workspace/project && find . -type f | sort", { check: true });
    console.log(`in the sandbox:\n${tree.stdout.trimEnd()}`);

    // 2. readArchive downloads a directory as a tar.
    await sbx.exec("echo made in the sandbox > /workspace/project/app/new.txt", { check: true });
    const back = readTar(await sbx.files.readArchive("/workspace/project/app"));
    console.log(`downloaded the directory: ${Object.keys(back).sort().join(", ")}`);
    // readArchive takes a directory only ("as_archive requires a directory path", 400).
    // For one file use read or readText.
    console.log(`one file with readText: ${JSON.stringify(await sbx.files.readText("/workspace/project/app/hello.txt"))}`);
} catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    console.log(`archive call failed: ${err.name}: ${err.message} (status ${err.status}, requestId ${err.requestId ?? "none"})`);
    process.exitCode = 1;
}
