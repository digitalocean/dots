/**
 * Find and delete old sandboxes.
 *
 *   npx tsx examples/sandbox/11-cleanup.ts                  # dry run: only lists
 *   DELETE=1 npx tsx examples/sandbox/11-cleanup.ts         # deletes what it lists
 *   MAX_AGE_HOURS=24 npx tsx examples/sandbox/11-cleanup.ts # change the age limit (default 1)
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see each sandbox older than the limit with its age, then a count.
 * It lists every sandbox of the account, so check the list before you set DELETE=1.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Read the settings. Only DELETE=1 deletes anything.
const maxAgeHours = Number(process.env.MAX_AGE_HOURS ?? "1");
if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0) throw new Error("MAX_AGE_HOURS must be a number of hours");
const reallyDelete = process.env.DELETE === "1";
const cutoff = Date.now() - maxAgeHours * 3_600_000;

// 2. Walk every sandbox, bare or with an agent (an AgentSandbox: `sbx.kind === "session"`). Both have `kill()`.
//    Skip the ones newer than the limit, print the rest.
let old = 0;
let deleted = 0;
for await (const sbx of Sandbox.list()) {
    const created = sbx.info.createdAt;
    if (!created || created.getTime() > cutoff) continue;
    old++;
    const ageHours = ((Date.now() - created.getTime()) / 3_600_000).toFixed(1);
    console.log(`${sbx.sandboxId}  ${sbx.kind === "session" ? `agent ${sbx.info.agent?.harness}` : "bare"}  ${sbx.state}  ${ageHours} h old`);

    // 3. Delete it only when DELETE=1.
    if (reallyDelete && (await sbx.kill())) deleted++;
}

// 4. Summary.
console.log(`4. ${old} sandboxes older than ${maxAgeHours} h`);
console.log(reallyDelete ? `   deleted ${deleted}` : "   dry run: nothing deleted. Set DELETE=1 to delete them.");
