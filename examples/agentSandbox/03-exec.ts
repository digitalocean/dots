/**
 * box.exec: run a command in the agent session's sandbox. It is mapped to the harness exec and returns the same result
 * as a bare sandbox. It runs as the agent user by default (`user: "root"` for root). For the harness result use `box.agent.exec`.
 *
 *   npx tsx examples/agentSandbox/03-exec.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the output, exit code and ok flag of each call, then the options that are refused.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { readFileSync } from "node:fs";
import { CommandError, Sandbox, UnsupportedError } from "../../src/dots/sandbox/index.js";

const manifest = readFileSync(new URL("../harness-runtime/agent.yaml", import.meta.url), "utf8");
await using box = await Sandbox.create({ manifest });

// A string runs through bash -lc. The result is returned: a non-zero exit is not thrown.
const hello = await box.exec("echo hello; echo oops >&2; exit 3");
console.log(hello.stdout.trim(), "|", hello.stderr.trim());
console.log(`exitCode ${hello.exitCode}, ok ${hello.ok}`);

// The harness exec runs as root, so box.exec runs the command as the agent user by default. user: "root" skips that.
console.log((await box.exec("id -un")).stdout.trim(), "/", (await box.exec("id -un", { user: "root" })).stdout.trim());

// An array runs as given, with no shell.
console.log((await box.exec(["python3", "--version"])).stdout.trim());

// cwd and timeout (seconds, or "90s", "10m", "2h").
const opts = await box.exec("pwd", { cwd: "/tmp", timeout: "30s" });
console.log(opts.stdout.trim());

// What the harness exec cannot honor is refused before any request: env, stdin, onStdout, onStderr, pty,
// exec.start and execStream. Use box.agent.exec (env, stdin) or box.agent.spawn (live stdin) instead.
for (const run of [() => box.exec("echo $CI", { env: { CI: "1" } }), () => box.exec("cat", { stdin: "x" }), () => box.execStream("ls")]) {
    try {
        await run();
    } catch (err) {
        if (!(err instanceof UnsupportedError)) throw err;
        console.log(`UnsupportedError: ${err.message}`);
    }
}

// check: true throws a CommandError on a non-zero exit. The result is on err.result.
try {
    await box.exec("exit 2", { check: true });
} catch (err) {
    if (!(err instanceof CommandError)) throw err;
    console.log(`CommandError: ${err.message}; exitCode ${(err.result as { exitCode: number }).exitCode}`);
}

// box.agent.exec is the harness call itself: `sh -c`, env, stdin, and the harness result (exitCode, truncated).
console.log("harness exec:", (await box.agent.exec("echo $CI", { env: { CI: "1" } })).stdout.trim());
