/**
 * Publish an HTTPS preview URL for a port inside the sandbox.
 *
 *     npx tsx examples/sandbox/25-preview-url.ts
 *
 * You should see a READY preview URL for port 8080, and a second call for the
 * same port return the same hostname. Requests to the URL need your DigitalOcean
 * token as a Bearer header; it is not an anonymous link.
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN. Set DIGITALOCEAN_API_URL to use another API address.
 */

import { Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

const PORT = 8080;
const TOKEN = process.env.DIGITALOCEAN_ACCESS_TOKEN!;

await using sbx = await Sandbox.create({ ingressPorts: [PORT] });
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

const server = await sbx.commands.start("bash", {
    args: [
        "-lc",
        [
            "python3 -u -c \"",
            "from http.server import BaseHTTPRequestHandler, HTTPServer\n",
            "class H(BaseHTTPRequestHandler):\n",
            "    def do_GET(self):\n",
            "        self.send_response(200)\n",
            "        self.end_headers()\n",
            "        self.wfile.write(b'hello from the sandbox')\n",
            "    def log_message(self, *a): pass\n",
            `HTTPServer(('0.0.0.0', ${PORT}), H).serve_forever()\n`,
            "\"",
        ].join(""),
    ],
});

try {
    await new Promise((r) => setTimeout(r, 1000));

    const preview = await sbx.getPreviewUrl(PORT);
    console.log("preview:", preview.url, preview.state);

    const again = await sbx.getPreviewUrl(PORT, { wait: false });
    console.log("same   :", again.url === preview.url);

    const response = await fetch(preview.url, {
        headers: { Authorization: `Bearer ${TOKEN}` },
    });
    console.log("fetch  :", response.status, await response.text());
} finally {
    try {
        await server.kill("SIGKILL");
    } catch (err) {
        if (!(err instanceof SandboxError)) throw err;
    }
}
