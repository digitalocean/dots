/**
 * box.exec: run a command in an agent sandbox. It is the bare sandbox exec (`/v2/sandboxes/{id}/exec`): env, stdin,
 * callbacks, a PTY and `exec.start` all work, and the command runs as the sandbox's default user (root).
 *
 *   npx tsx examples/agentSandbox/03-exec.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the output, exit code and ok flag of each call, streamed output, and a CommandError.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { CommandError, Sandbox } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");
await using box = await Sandbox.create({ manifest });

// A string runs through a shell. The result is returned: a non-zero exit is not thrown.
const hello = await box.exec("echo hello; echo oops >&2; exit 3");
console.log(hello.stdout.trim(), "|", hello.stderr.trim());
console.log(`exitCode ${hello.exitCode}, ok ${hello.ok}`);

// The command runs as root. To run as the agent user (so the agent can write what it creates), wrap it:
console.log((await box.exec("id -un")).stdout.trim(), "/", (await box.exec(["runuser", "-u", "agent", "--", "id", "-un"])).stdout.trim());

// An array runs as given, with no shell.
console.log((await box.exec(["python3", "--version"])).stdout.trim());

// cwd, timeout (seconds, or "90s", "10m", "2h"), env and stdin.
console.log((await box.exec("pwd", { cwd: "/tmp", timeout: "30s" })).stdout.trim());
console.log((await box.exec("echo $CI", { env: { CI: "1" } })).stdout.trim());
console.log((await box.exec("cat", { stdin: "from stdin\n" })).stdout.trim());

// Streaming: onStdout and onStderr run as the output arrives, and execStream iterates it.
await box.exec("for i in 1 2 3; do echo tick $i; sleep 0.2; done", { onStdout: (t) => process.stdout.write(t) });
const stream = box.execStream("echo one; echo two >&2");
for await (const chunk of stream) console.log(`${chunk.stream}: ${chunk.text.trim()}`);
console.log("stream result", stream.result?.exitCode);

// check: true throws a CommandError on a non-zero exit. The result is on err.result.
try {
    await box.exec("exit 2", { check: true });
} catch (err) {
    if (!(err instanceof CommandError)) throw err;
    console.log(`CommandError: ${err.message}; exitCode ${(err.result as { exitCode: number }).exitCode}`);
}
