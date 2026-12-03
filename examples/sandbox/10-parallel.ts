/**
 * Run several sandboxes at the same time.
 *
 *   npx tsx examples/sandbox/10-parallel.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see three lines, one per sandbox, and a total time close to one sandbox's time.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Keep every sandbox we create in a list, so the finally block can delete all of them.
const created: Sandbox[] = [];
process.once("SIGINT", () => void Promise.allSettled(created.map((s) => s.kill())).finally(() => process.exit(130)));
const started = Date.now();
try {
    // 2. Start three tasks at once. Each creates its own sandbox and runs a command in it.
    const lines = await Promise.all(
        [0, 1, 2].map(async (i) => {
            const sbx = await Sandbox.create();
            created.push(sbx);
            const result = await sbx.exec(`echo "worker ${i} on $(hostname)"`, { check: true });
            return `${sbx.sandboxId}: ${result.stdout.trim()}`;
        }),
    );

    // 3. Print what each one said.
    for (const line of lines) console.log(`3. ${line}`);
    console.log(`   3 sandboxes in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} finally {
    // 4. Delete them all, also when a task failed.
    await Promise.allSettled(created.map((s) => s.kill()));
    console.log(`4. deleted ${created.length} sandboxes`);
}
