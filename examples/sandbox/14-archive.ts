/**
 * Move a directory as a tar archive: upload one, download one.
 *
 *   npx tsx examples/sandbox/14-archive.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the tar built here, the files that appear in the sandbox, and the
 * directory downloaded as a tar. Paths must be under /workspace (the files API limit).
 * `upload(path, tar, { isArchive: true })` extracts a tar into the directory `path`;
 * `download(path, dest, { asArchive: true })` writes a directory as a tar. The tar here is
 * bytes; a path to a tar file on disk works the same way and is streamed, so an archive can be
 * up to 50 GiB. The tar is built and read with a few lines of plain code, so the example needs no package.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Writable } from "node:stream";
import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

try {
    // 2. Build a tar in memory: for each file, a 512-byte header, the content, then padding.
    //    This handles regular files with short names only.
    const files = {
        "app/hello.txt": "hello from a tar\n",
        "app/data/numbers.txt": "1\n2\n3\n",
    };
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
        header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148); // checksum
        blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024)); // end of archive
    const tar = new Uint8Array(Buffer.concat(blocks));
    console.log(`2. built tar of ${tar.length} bytes`);

    // 3. Upload it. isArchive extracts the tar into a directory of the sandbox.
    const written = await sbx.files.upload("/workspace/project", tar, { isArchive: true });
    console.log(`3. uploaded ${JSON.stringify(written)}`);
    const tree = await sbx.exec("cd /workspace/project && find . -type f | sort", { check: true });
    console.log(`   in the sandbox:\n${tree.stdout.trimEnd()}`);

    // 4. Add a file inside the sandbox, then download the directory as a tar.
    //    asArchive takes a directory; for one file leave it out.
    await sbx.exec("echo made in the sandbox > /workspace/project/app/new.txt", { check: true });
    const received: Buffer[] = [];
    await sbx.files.download(
        "/workspace/project/app",
        new Writable({ write: (chunk, _enc, done) => (received.push(Buffer.from(chunk)), done()) }),
        { asArchive: true },
    );
    const back = Buffer.concat(received);

    // 5. Read the tar: each file is a header block (name at 0, size at 124, type at 156) and its content.
    const names: string[] = [];
    for (let at = 0; at + 512 <= back.length && back[at] !== 0; ) {
        const name = back.toString("utf8", at, at + 100).replace(/\0.*$/, "");
        const size = parseInt(back.toString("ascii", at + 124, at + 135), 8);
        if (String.fromCharCode(back[at + 156] || 48) === "0") names.push(name);
        at += 512 + Math.ceil(size / 512) * 512;
    }
    console.log(`5. downloaded the directory: ${names.sort().join(", ")}`);

    // 6. Download one file the same way, without asArchive.
    const one: Buffer[] = [];
    await sbx.files.download(
        "/workspace/project/app/hello.txt",
        new Writable({ write: (chunk, _enc, done) => (one.push(Buffer.from(chunk)), done()) }),
    );
    console.log(`6. download: ${JSON.stringify(Buffer.concat(one).toString())}`);
} catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    console.log(`archive call failed: ${err.name}: ${err.message} (status ${err.status}, requestId ${err.requestId ?? "none"})`);
    process.exitCode = 1;
}
