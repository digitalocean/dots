/**
 * Triggers: run an agent on a schedule or from a webhook.
 *
 *   OPENAI_API_KEY=... npx tsx examples/agentSandbox/12-triggers.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address) and OPENAI_API_KEY.
 * You should see a cron trigger on a fresh session, a webhook trigger with its one-time secret, and a cron
 * trigger bound to an existing session. It creates three triggers and deletes them at the end.
 * Nothing runs until a trigger fires; the cron here is hourly.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Agent, Bash, Permissions, Sandbox, Trigger } from "../../src/dots/sandbox/index.js";

const key = process.env.OPENAI_API_KEY;
if (!key) throw new Error("Set OPENAI_API_KEY: a trigger's sessions get no managed inference key, so the agent brings its own.");

// A run has no person to ask, so a fresh trigger needs permissions that never ask: the API refuses the default
// ask policy. The agent comes from `agent` (or a full `manifest`).
const permissions = new Permissions({ default: "allow", deny: [Bash("rm -rf *")] });

const hourly = await Trigger.create({
    name: `dots-hourly-${Date.now()}`,
    prompt: "Summarise what changed in /workspace since the last run.",
    cron: "0 * * * *",
    timezone: "UTC", // the default
    agent: new Agent("opencode", { secrets: { OPENAI_API_KEY: key }, permissions }),
});
console.log(`cron trigger ${hourly.id}, next run ${hourly.nextRunAt?.toISOString()}`);

// A webhook trigger has its `url`, and its `secret`, which is shown only once, so store it now.
const hook = await Trigger.create({
    name: `dots-hook-${Date.now()}`,
    prompt: "Review this event and say what to do: {{payload}}",
    webhook: "custom", // or "github", "gitlab"
    agent: new Agent("opencode", { secrets: { OPENAI_API_KEY: key }, permissions }),
});
console.log(`webhook ${hook.url}, secret ${hook.secret}`);
console.log(hook.setup?.text);

// Bound to an existing session: each run resumes it, so the agent keeps its files and history.
// `pause: true` pauses the sandbox first, because a bound session must be paused when a run fires.
// (Triggers stay on the Harness API: the session id is the sandbox id.)
await using box = await Sandbox.create({ agent: new Agent("opencode", { secrets: { OPENAI_API_KEY: key }, permissions }) });
const bound = await Trigger.create({ sandbox: box, name: `dots-bound-${Date.now()}`, prompt: "Continue the notes in /workspace/notes.md", cron: "0 9 * * 1-5", pause: true });
console.log(`bound trigger ${bound.id} on session ${box.sessionId}`);

// Manage a trigger from its handle: pause(), resume(), update(), rotateSecret(), executions and delete().
await hourly.pause();
await hourly.resume();
await hook.rotateSecret(); // hook.secret now holds the new secret
for await (const run of hourly.executions.list()) console.log(`run ${run.id}: ${run.status}`);
console.log(`the trigger on this session: ${(await Trigger.forSandbox(box))?.id}`);
for (const t of [hourly, hook, bound]) await t.delete();
console.log("deleted");
