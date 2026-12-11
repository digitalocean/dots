/**
 * Make a retried create safe with an idempotency key.
 *
 *   npx tsx examples/sandbox/27-idempotency.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see two creates with the same key return the same sandbox, a create with a different body
 * and the same key fail with a 422, and two forks with one key return the same forks.
 *
 * `Sandbox.create` and `Workspace.create` send a new random key on every call by default, so a retry inside
 * one call is safe without any work. To make a retry safe across calls or processes, pass your own
 * `idempotencyKey`. Within 24 hours the same key and options return the first result; the same key with
 * different options fails with an `InvalidRequestError` (422). `fork` and `rollback` send no key unless you
 * pass one, because a replayed fork returns the earlier forks instead of starting new ones.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { randomUUID } from "node:crypto";
import { InvalidRequestError, Sandbox, Snapshot } from "../../src/dots/sandbox/index.js";

const created = new Map<string, Sandbox>();
const snapshotIds = new Set<string>();
const keep = (s: Sandbox) => created.set(s.sandboxId, s);
try {
    // 1. Create twice with the same key. The second call returns the first sandbox.
    const key = randomUUID();
    const first = await Sandbox.create({ idempotencyKey: key });
    keep(first);
    const second = await Sandbox.create({ idempotencyKey: key });
    keep(second);
    console.log(`1. same key: ${first.sandboxId === second.sandboxId} (${first.sandboxId})`);

    // 2. Reuse the key with a different body. The API refuses it.
    try {
        keep(await Sandbox.create({ idempotencyKey: key, envVars: { CHANGED: "1" } }));
    } catch (err) {
        if (!(err instanceof InvalidRequestError)) throw err;
        console.log(`2. different body: ${err.status} ${err.code}`);
    }

    // 3. Fork twice with one key. The second call returns the same forks.
    const forkKey = randomUUID();
    const a = await first.fork(1, { idempotencyKey: forkKey });
    const b = await first.fork(1, { idempotencyKey: forkKey });
    for (const f of [...a, ...b]) {
        if (f.sandbox) keep(f.sandbox);
        if (f.snapshotId) snapshotIds.add(f.snapshotId);
    }
    const ids = (r: typeof a) => r.flatMap((f) => (f.sandbox ? [f.sandbox.sandboxId] : []));
    console.log(`3. fork twice: ${JSON.stringify(ids(a)) === JSON.stringify(ids(b))}`);
} finally {
    // 4. Delete the sandboxes, then the snapshots the forks came from.
    await Promise.all([...created.values()].map((s) => s.kill().catch((e) => console.log(`kill failed: ${e}`))));
    for (const id of snapshotIds) await Snapshot.delete(id);
}
