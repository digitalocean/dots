/**
 * Open a web server running in a sandbox through an HTTPS preview URL.
 *
 *   npx tsx examples/sandbox/25-preview-url.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see a server start on port 3000, its preview URL, a response read through that URL, and the
 * sandbox deleted at the end.
 *
 * A sandbox publishes up to 5 ports, chosen at create time with `ingressPorts` (without it: 8642, 8080,
 * 9090, 8000 and 9000). `sandbox.expose(port)` returns the URL and waits until it serves requests. The URL is
 * not an anonymous link: send your DigitalOcean token as a Bearer header. Your server must listen on
 * 0.0.0.0. Pausing the sandbox suspends the URL.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

const token = process.env.DIGITALOCEAN_ACCESS_TOKEN;
if (!token) throw new Error("set DIGITALOCEAN_ACCESS_TOKEN");

// 1. Create a sandbox that publishes port 3000.
const sbx = await Sandbox.create({ ingressPorts: [3000] });
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));
console.log(`1. sandbox ${sbx.sandboxId}`);
try {
    // 2. Start a web server on 0.0.0.0:3000.
    await sbx.exec("echo 'hello from the sandbox' > /workspace/index.html", { check: true });
    await sbx.commands.start("python3", { args: ["-m", "http.server", "3000", "--bind", "0.0.0.0", "--directory", "/workspace"] });
    console.log("2. web server started on port 3000");

    // 3. Get the preview URL. expose() waits until it serves requests.
    const site = await sbx.expose(3000);
    console.log(`3. preview URL ${site.url} (${site.state})`);

    // 4. Request it with your token. The server may need a moment after the URL is ready.
    let res = await fetch(site.url, { headers: { Authorization: `Bearer ${token}` } });
    for (let i = 0; i < 10 && !res.ok; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        res = await fetch(site.url, { headers: { Authorization: `Bearer ${token}` } });
    }
    console.log(`4. GET -> ${res.status}: ${(await res.text()).trim()}`);
    if (!res.ok) throw new Error(`the preview URL answered ${res.status}`);
} finally {
    await sbx.kill();
    console.log("5. sandbox deleted");
}
