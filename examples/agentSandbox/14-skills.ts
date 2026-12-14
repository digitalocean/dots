/**
 * Give an agent inline skills: reusable instructions it loads when a task matches.
 *
 *   npx tsx examples/agentSandbox/14-skills.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the skill names the sandbox reports, then the agent answering a request the skill covers, in
 * the style the skill asks for. The sandbox is deleted at the end. This starts the agent, which uses inference.
 *
 * A skill is an inline Agent Skill: `name` (lowercase letters, digits and hyphens), `description` (when the agent
 * should use it) and `instructions` (the markdown it follows) are required; `license`, `metadata` and
 * `allowed_tools` are optional. The platform installs the skills in the agent's workspace when the sandbox boots,
 * and the agent decides from the description when to use one. `new Agent(...)` has no `skills` option, so the
 * skills go in a `manifest`: it holds the whole agent spec (`harness`, `model`, `permissions`, `system_prompt`,
 * `skills`, `tools`) and `Sandbox.create` splits it into the create request. Skills guide the agent, they do not
 * restrict it: `permissions` still decide what it may do. `Sandbox.get(id)` returns the sandbox with `info.agent`,
 * which lists the skills it was created with.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

const model = process.env.MODEL ?? "anthropic-claude-sonnet-5.5";
const manifest = {
    harness: "opencode",
    model,
    system_prompt: "Answer briefly.",
    skills: [
        {
            name: "shout",
            description: "Use when the user asks you to shout a word: answer in upper case.",
            instructions:
                "# Shout\n\nWhen asked to shout a word, reply with only that word in UPPER CASE followed by three exclamation marks.\n",
        },
        {
            name: "release-notes",
            description: "Use when asked to draft release notes from a list of changes.",
            instructions:
                "# Release notes\n\nGroup the changes under Added, Changed and Fixed, one bullet each, in the Keep a Changelog format.\n",
            allowed_tools: ["file.read"],
        },
    ],
};

// 1. Create the sandbox with the skills. `await using` deletes it at the end.
await using box = await Sandbox.create({ manifest });
process.once("SIGINT", () => void box.kill().finally(() => process.exit(130)));

// 2. The sandbox reports the skills it was created with.
const described = await Sandbox.get(box.sandboxId);
console.log("skills :", described.info.agent?.skills?.map((s) => s.name));

// 3. A request the `shout` skill covers. Its text streams as it arrives.
const result = await box.agent.run("Please shout the word hello.", { onText: (text) => process.stdout.write(text) });
console.log(`\nstatus : ${result.status}`);
