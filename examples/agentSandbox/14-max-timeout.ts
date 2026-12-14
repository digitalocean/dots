/**
 * Create an agent sandbox with a max lifetime and extend it with `box.update` (`PATCH /v2/sandboxes/{sandbox_id}`).
 *
 *   npx tsx examples/agentSandbox/14-max-timeout.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Agent, Sandbox } from "../../src/dots/sandbox/index.js";

const box = await Sandbox.create({
    agent: new Agent({ harness: "opencode", model: "anthropic-claude-sonnet-5.5" }),
    maxTimeoutSeconds: 600,
});
process.once("SIGINT", () => void box.kill().finally(() => process.exit(130)));

try {
    const info = await box.getInfo();
    console.log(`created   ${box.sessionId} maxTimeoutSeconds=${info.maxTimeoutSeconds} expiresAt=${info.expiresAt?.toISOString()}`);

    const updated = await box.update({ maxTimeoutSeconds: 3600 });
    console.log(`updated   ${box.sessionId} maxTimeoutSeconds=${updated.maxTimeoutSeconds} expiresAt=${updated.expiresAt?.toISOString()}`);
} finally {
    await box.kill();
}
console.log("destroyed");
