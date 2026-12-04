/**
 * Upload, download and manage files in a sandbox with the files API, with a fallback.
 *
 *   npx tsx examples/sandbox/06-files.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the files API steps. On the internal test API the files API is not available
 * yet (ConflictError, NotFoundError or PermissionDeniedError), so you see a message saying so and then a file written
 * and read back through exec and base64. The script exits 0 either way.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Writable } from "node:stream";
import { ConflictError, NotFoundError, PermissionDeniedError, Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Try the files API: make a folder, upload, download, check, move, list and remove.
try {
    await sbx.files.makeDir("/workspace/demo");
    await sbx.files.upload("/workspace/demo/hello.txt", new TextEncoder().encode("hello from files\n"));
    const content: Buffer[] = [];
    await sbx.files.download(
        "/workspace/demo/hello.txt",
        new Writable({ write: (chunk, _enc, done) => (content.push(Buffer.from(chunk)), done()) }),
    );
    console.log("2. download:", JSON.stringify(Buffer.concat(content).toString()));
    console.log("   exists:   ", await sbx.files.exists("/workspace/demo/hello.txt"));
    await sbx.files.move("/workspace/demo/hello.txt", "/workspace/demo/renamed.txt");
    const entries = await sbx.files.list("/workspace/demo");
    console.log("   list:     ", entries.map((e) => `${e.name} (${e.type}, ${e.size} bytes)`).join(", "));
    await sbx.files.remove("/workspace/demo/renamed.txt");
    console.log("   files API works: upload, download, list, move and remove all succeeded");
} catch (err) {
    if (!(err instanceof ConflictError || err instanceof NotFoundError || err instanceof PermissionDeniedError)) throw err;
    console.log(`2. The files API is not available on this template yet (${err.name}: ${err.message}, requestId ${err.requestId ?? "none"}).`);

    // 3. Fallback: write a file with exec. base64 keeps any text safe from shell quoting.
    const text = "hello from the fallback\n";
    await sbx.exec(`mkdir -p /workspace/demo && echo "$B64" | base64 -d > /workspace/demo/hello.txt`, {
        env: { B64: Buffer.from(text).toString("base64") },
        check: true,
    });
    console.log("3. wrote /workspace/demo/hello.txt with exec");

    // 4. Fallback: read it back the same way.
    const encoded = await sbx.exec("base64 /workspace/demo/hello.txt", { check: true });
    console.log("4. read back:", JSON.stringify(Buffer.from(encoded.stdout, "base64").toString()));

    // 5. Fallback: list the folder.
    const listing = await sbx.exec("ls -l /workspace/demo", { check: true });
    console.log(`5. ls -l:\n${listing.stdout.trim()}`);
}
