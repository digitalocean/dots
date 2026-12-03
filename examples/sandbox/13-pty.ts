/**
 * An interactive terminal: a shell on a PTY, input, output and a resize.
 *
 *   npx tsx examples/sandbox/13-pty.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * You should see the terminal size 24 80, then 40 120 after the resize, and the shell exit.
 * A PTY merges stdout and stderr into one stream, echoes your input back and adds
 * prompt and escape codes, which show up raw here.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox } from "../../src/dots/sandbox/index.js";

// 1. Create a sandbox. `await using` deletes it at the end.
await using sbx = await Sandbox.create();
process.once("SIGINT", () => void sbx.kill().finally(() => process.exit(130)));

// 2. Start bash in a terminal. Leave out the command to get the default shell.
const session = await sbx.exec.start("bash", { pty: { rows: 24, cols: 80, term: "xterm-256color" } });

// 3. Read in the background and print what arrives. A session has only one reader.
let output = "";
const reader = (async () => {
    for await (const event of session) {
        if (event.type === "stdout" || event.type === "stderr") {
            output += event.text;
            process.stdout.write(event.text);
        } else if (event.type === "exit") {
            console.log(`\n[shell exited with ${event.exitCode}]`);
        }
    }
})();

// 4. Type a command, ending with a newline like a key press, and wait up to 10 s for the answer.
await session.writeStdin("echo size: $(stty size)\n");
for (let i = 0; i < 100 && !output.includes("size: 24 80"); i++) await new Promise((r) => setTimeout(r, 100));

// 5. Resize the terminal. The shell sees the new size.
await session.resize(40, 120);
await session.writeStdin("echo size: $(stty size)\n");
for (let i = 0; i < 100 && !output.includes("size: 40 120"); i++) await new Promise((r) => setTimeout(r, 100));

// 6. Exit the shell, then wait for the stream to end.
await session.writeStdin("exit\n");
await reader;
