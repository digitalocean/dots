/**
 * The options of sandbox.exec: cwd, env, timeout, argv vs shell, failures, check.
 *
 *   npx tsx examples/sandbox/02-exec-options.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see /tmp and the env value, a shell string vs an argv list, a finished command,
 * a timeout error, a failed command with ok false, and a CommandError with its exit code.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { CommandError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. cwd sets the working directory and env sets variables for this one command.
const where = await sbx.exec("pwd && echo $GREETING", { cwd: "/tmp", env: { GREETING: "hi from env" } });
console.log(`2. cwd and env: ${where.stdout.trim()}`);

// 3. A string runs in a shell, so pipes work. An array runs the program with no shell.
const shell = await sbx.exec("echo one two | wc -w");
const argv = await sbx.exec(["echo", "one two | wc -w"]);
console.log(`3. shell string: ${shell.stdout.trim()}`);
console.log(`   argv list: ${argv.stdout.trim()}`);

// 4. timeout takes seconds or text like "30s". This command finishes well inside it.
const quick = await sbx.exec("sleep 1 && echo finished", { timeout: "30s" });
console.log(`4. ${quick.stdout.trim()}, took ${quick.durationMs} ms`);

// 5. A command that runs past its timeout makes the call fail (about ten seconds on the test API).
try {
    await sbx.exec("sleep 60", { timeout: "2s" });
} catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    console.log(`5. timeout: ${err.constructor.name}, status ${err.status}, requestId ${err.requestId ?? "none"}`);
}

// 6. A failing command does not throw. Look at ok and exitCode.
const failed = await sbx.exec("ls /does-not-exist");
console.log(`6. failed: ok ${failed.ok}, exit ${failed.exitCode}, stderr: ${failed.stderr.trim()}`);

// 7. With check: true a failing command throws CommandError. The result is on err.result.
try {
    await sbx.exec("exit 3", { check: true });
} catch (err) {
    if (!(err instanceof CommandError)) throw err;
    console.log(`7. CommandError: ${err.message}, exit code ${err.result.exitCode}`);
}
