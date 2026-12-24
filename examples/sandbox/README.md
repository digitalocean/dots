# Sandbox examples

A sandbox is a small, isolated Linux machine that you create, run commands in, pause and
delete through the API. `@digitalocean/dots/sandbox` wraps that API: create a sandbox, run
commands and read their output as it arrives, send input, snapshot the machine, build your
own templates, and clean up. Each example below is a few lines of customer code, and each
one is a script in this folder that runs against your account. Work through them in order.

> **Status.** The Sandbox SDK is pre-release (branch `feat/sandbox-sdk`) and these examples
> were run against the internal test API. A few calls do not work there yet; see
> [What works today](#what-works-today-and-known-issues). The scripts handle those cases
> and say so instead of crashing.

## Set up

You need Node.js 20.10 or later, a DigitalOcean API token, and (for now) the address of the
test API.

From a clone of this repository:

```shell
npm install
```

To use the package in your own project instead:

```shell
npm install github:digitalocean/dots#feat/sandbox-sdk
```

Set your credentials. Never commit them:

```shell
export DIGITALOCEAN_ACCESS_TOKEN=<your-token>
export DIGITALOCEAN_API_URL=<test-api-address>   # leave unset for the public API
```

Check that they work (this lists your sandboxes and prints how many there are):

```shell
cat > check.ts <<'TS'
import { Sandbox } from "./src/dots/sandbox/index.js";
let n = 0;
for await (const _ of Sandbox.list()) n++;
console.log(`credentials work: ${n} sandboxes`);
TS
npx tsx check.ts && rm check.ts
```

## Run the examples

| Script | What it does |
| --- | --- |
| [`01-hello.ts`](01-hello.ts) | Creates a sandbox, runs `echo` and `uname -a`, prints the output, deletes it |
| [`02-exec-options.ts`](02-exec-options.ts) | `cwd`, `env`, `timeout`, shell string vs argv list, a failing command, `check: true` |
| [`03-stream-output.ts`](03-stream-output.ts) | Reads output while a command runs: `onStdout`, then the event stream |
| [`04-stdin.ts`](04-stdin.ts) | Writes to a running command's stdin, and the one-line `stdin` option |
| [`05-lifecycle.ts`](05-lifecycle.ts) | `list`, `get`, `pause`, `resume`, `connect`, `getInfo`, `isRunning`, delete |
| [`06-files.ts`](06-files.ts) | The files API, with an `exec` and base64 fallback |
| [`07-snapshots.ts`](07-snapshots.ts) | Creates a snapshot, waits for it, gets it, deletes it |
| [`08-templates.ts`](08-templates.ts) | Lists your templates; with `TEMPLATE_IMAGE`, builds one, shows `get`, `builds`, `build(id)` and runs a sandbox from it |
| [`09-errors.ts`](09-errors.ts) | Triggers and catches `NotFoundError`, `InvalidRequestError`, `AuthenticationError`, `SandboxError` |
| [`10-parallel.ts`](10-parallel.ts) | Runs three sandboxes at the same time |
| [`11-cleanup.ts`](11-cleanup.ts) | Lists (and with `DELETE=1`, deletes) sandboxes older than `MAX_AGE_HOURS` |
| [`12-commands.ts`](12-commands.ts) | Background commands: `start`, `list`, `connect` by pid, `kill`, `wait` (deprecated; prefer `29-background-exec.ts`) |
| [`29-background-exec.ts`](29-background-exec.ts) | Background exec: `exec.start({ background: true })`, list, get, attach, kill |
| [`13-pty.ts`](13-pty.ts) | An interactive shell on a PTY: input, output, `resize`, close |
| [`14-archive.ts`](14-archive.ts) | `files.upload` and `files.download` with archives: move a directory as a tar |
| [`15-network.ts`](15-network.ts) | No internet (`allowInternetAccess: false`) vs default, and `envVars` as secrets |
| [`16-client.ts`](16-client.ts) | `SandboxClient` with a token and API address from the environment |
| [`17-shell.ts`](17-shell.ts) | `sbx.shell()`: an interactive shell on your own terminal, returns the exit code |
| [`18-restore.ts`](18-restore.ts) | `restoreFromSnapshotId`: start a new sandbox from a snapshot |
| [`19-egress.ts`](19-egress.ts) | `network.allowHosts` / `allowIps`: a sandbox that reaches only the hosts you name |
| [`20-rollback.ts`](20-rollback.ts) | `sbx.rollback(snapshotId)`: put a sandbox back to a snapshot, same id |
| [`21-fork.ts`](21-fork.ts) | `sbx.fork(count)`: start copies of a sandbox from its current state |
| [`22-mounts.ts`](22-mounts.ts) | `mounts`: a Spaces or S3 bucket mounted with FUSE (needs a bucket and keys) |
| [`23-workspace.ts`](23-workspace.ts) | `Workspace` and `workspaceId`: a file written in one sandbox is read back in the next |
| [`24-large-files.ts`](24-large-files.ts) | `files.upload` and `files.download`: a 40 MiB file in and out, streamed through Spaces |
| [`25-preview-url.ts`](25-preview-url.ts) | `ingressPorts` and `sandbox.expose(port)`: open a web server in the sandbox through its HTTPS preview URL |
| [`27-idempotency.ts`](27-idempotency.ts) | `idempotencyKey`: a retried create or fork returns the first result; a different body with the same key fails with 422 |
| [`26-agent-session.ts`](26-agent-session.ts) | `Sandbox.create({ manifest })`: an agent sandbox next to a bare sandbox, the same sandbox calls on both, and `box.agent` |

```shell
npx tsx examples/sandbox/01-hello.ts
```

The scripts import from the repository's source; your code imports from the package:

```ts
import { Sandbox } from "@digitalocean/dots/sandbox";
```

Every script deletes what it creates, also when it fails or you press Ctrl-C. Scripts
use `await using`, which needs TypeScript 5.2 or later (`npx tsx` handles it).

## 1. Hello sandbox

```ts
await using sbx = await Sandbox.create();      // returns once it is running
const uname = await sbx.exec("uname -a");
console.log(uname.stdout, uname.exitCode, uname.ok);
```

`Sandbox.create()` uses the template `coding-base`, size `mars-2vcpu-4gb` and internet
access. `exec` runs a string as `bash -lc <string>`, waits, and returns `stdout`, `stderr`,
`exitCode` and `ok`. `await using` deletes the sandbox when the script ends, even on an error.

Expected: the echo text, a `Linux ...` line, `exit code: 0`, `ok: true`.

Try this: pass `{ size: "..." }` or `{ envVars: { MY_KEY: "value" } }` to `create`.

## 2. Exec options

```ts
await sbx.exec("pwd && echo $GREETING", { cwd: "/tmp", env: { GREETING: "hi" } });
await sbx.exec(["echo", "one two | wc -w"]);          // argv list: no shell
await sbx.exec("sleep 1", { timeout: "30s" });        // "30s", "10m", or seconds
const failed = await sbx.exec("ls /nope");            // does not throw
console.log(failed.ok, failed.exitCode);              // false 2
try {
    await sbx.exec("exit 3", { check: true });        // throws on a non-zero exit
} catch (err) {
    if (err instanceof CommandError) console.log(err.result.exitCode);
}
```

A string goes through a shell, so pipes and `&&` work. An array runs the program directly,
so the text is passed as is. A failing command is a normal result unless you set `check`.

Expected: `/tmp`, the env value, `2` for the shell string and the unchanged text for the
argv list, a finished command, `ok false, exit 2`, and `CommandError ... exit code 3`.

Try this: change `timeout` to `"2s"` on `sleep 60` (see the timeout note below).

## 3. Stream output

```ts
await sbx.exec(loop, { onStdout: (text) => process.stdout.write(text) });

const session = await sbx.exec.start(["bash", "-c", "echo out; echo err >&2"]);
for await (const event of session) {
    // event.type: "started" | "stdout" | "stderr" | "exit"
}
```

`onStdout` and `onStderr` run for each chunk as it arrives. `exec.start` returns a session
you iterate for `started`, `stdout`, `stderr` and `exit` events. Read a session once, with
either iteration or `wait()`.

Expected: `[live] tick 1` to `tick 3` one second apart, then one line per event.

Try this: add `onStderr` to the first call.

## 4. Stdin

```ts
const session = await sbx.exec.start(["cat"]);
await session.writeStdin("first line\n");
await session.writeStdin("second line\n");
await session.closeStdin();                  // cat sees end of input
const result = await session.wait();

await sbx.exec("wc -l", { stdin: "a\nb\nc\n" });  // one input, sent then closed
```

Expected: the two lines echoed by `cat`, then `wc -l counted: 3`.

Try this: start `["bash"]` and write commands to it, one per line.

## 5. Lifecycle

```ts
for await (const item of Sandbox.list()) { /* find yours by sandboxId */ }
const fetched = await Sandbox.get(id);
await sbx.pause();      // await sbx.getInfo(), await sbx.isRunning()
await sbx.resume();
const again = await Sandbox.connect(id);   // resumes it if it is paused
await sbx.kill();                          // true if it deleted something
```

`get` fetches without changing the state. `connect` fetches and resumes a paused sandbox.
`sbx.state` is set when you create or fetch; `getInfo()` re-reads it.

Expected: `SANDBOX_STATE_RUNNING`, then `SANDBOX_STATE_PAUSED`, then running again, then
`NotFoundError` after the delete.

Try this: `Sandbox.list({ state: "SANDBOX_STATE_PAUSED" })`.

## 6. Files

```ts
await sbx.files.upload("/workspace/demo/hello.txt", new TextEncoder().encode("hello\n"));
await sbx.files.download("/workspace/demo/hello.txt", writable);   // a path, a Writable or a WritableStream
await sbx.files.list("/workspace/demo");   // also exists, makeDir, move, remove
```

Outside `/workspace` the `files` calls fail (see known issues), so this script writes to `/workspace`. The script catches
`ConflictError`, `NotFoundError` and `PermissionDeniedError`, prints "The files API is not available on this
template yet", and shows the same idea with `exec`: it sends the content as base64 in an
environment variable, so quoting never breaks it.

Expected: the "not available" message, then `read back: "hello from the fallback\n"` and an `ls -l`.
When the files API works you see the read, exists, list, move and remove steps instead.

Try this: write a file with quotes and newlines in it.

## 7. Snapshots

```ts
const snapshot = await sbx.createSnapshot({ name, ttl: "1h" });  // both optional
await snapshot.waitUntilReady();      // polls until complete, throws if it fails
const fetched = await Snapshot.get(snapshot.snapshotId);
await Snapshot.delete(snapshot.snapshotId);
```

The name is 1 to 63 characters of lowercase letters, digits and hyphens, so the script adds
a timestamp suffix. `Snapshot.list` does not work on the test API; the script prints
"Snapshot.list is not available yet" and goes on. The snapshot is deleted in a `finally`.

Expected: `SNAPSHOT_STATE_CREATING`, then `SNAPSHOT_STATE_COMPLETE`, `get`, the list note, `deleted: true`.

Try this: change `ttl` to `"168h"`.

## 8. Templates

```ts
for await (const t of Template.list()) console.log(t.name, t.status);

const template = await Template.create({ name, sourceOciRef: image });
await template.waitUntilReady();
const sbx = await Sandbox.create({ template: template.name });
// ... run a command, then delete the sandbox, then template.delete()
```

`Template.list()` shows only your own templates. Built-in ones such as `coding-base` are
not listed; pass them by name to `Sandbox.create`. To build one, set `TEMPLATE_IMAGE` to an
OCI image reference such as `registry.digitalocean.com/<team>/<image>:<tag>`. The build is
asynchronous and can take minutes. Without `TEMPLATE_IMAGE` the script lists templates,
prints this hint and exits 0.

Expected without the variable: your templates and the hint. With it: the template becomes
`TEMPLATE_STATUS_READY`, a command runs in a sandbox made from it, both are deleted.

After the build, the script calls `Template.get(id)`, lists the builds with
`template.builds().nextItems()` and reads each with `template.build(buildId)`. A build has a
status and, if it failed, an `error` text; there is no separate build log. Set
`TEMPLATE_UPDATE=1` to also call `template.update({ sourceOciRef })`, which starts a second
build (slow, so it is optional). This SDK has no `Image` helper such as `Image.coding()`: a
template is always built from an OCI reference.

Try this: `TEMPLATE_UPDATE=1` shows two builds in the list afterwards.

## 9. Errors

```ts
try {
    await Sandbox.get("00000000-0000-0000-0000-000000000000");
} catch (err) {
    if (err instanceof NotFoundError) console.log(err.status, err.code, err.requestId);
    else if (err instanceof SandboxError) { /* any other SDK error */ }
    else throw err;
}
```

Every failure is a subclass of `SandboxError` with `status`, `code`, `requestId` and, for
429, `retryAfter`. The script shows four: `NotFoundError` (404), `InvalidRequestError`
(an unknown size, 422), a plain `SandboxError` (a bad snapshot name such as `"Bad Name"`,
rejected by the SDK before any request, status 0) and `AuthenticationError` (a wrong token,
401). The wrong token is passed as `{ token }` to that one call; your environment is untouched.
`requestId` is empty on the test API.

Expected: four blocks, each with the class, message, status, code and requestId.

Try this: catch `RateLimitError` and wait `retryAfter` seconds.

## 10. Parallel

```ts
const lines = await Promise.all(
    [0, 1, 2].map(async (i) => {
        const sbx = await Sandbox.create();
        created.push(sbx);
        return (await sbx.exec(`echo worker ${i}`)).stdout;
    }),
);
// finally: await Promise.allSettled(created.map((s) => s.kill()));
```

Each task creates its own sandbox. The sandboxes are recorded as they are created, so the
`finally` block deletes all of them even if one task fails.

Expected: three lines and a total time close to the time of one sandbox.

Try this: raise `COUNT`. Watch your account's sandbox limits.

## 11. Cleanup

```shell
npx tsx examples/sandbox/11-cleanup.ts                    # dry run
MAX_AGE_HOURS=24 npx tsx examples/sandbox/11-cleanup.ts
DELETE=1 npx tsx examples/sandbox/11-cleanup.ts           # delete what it lists
```

Lists every sandbox of the account older than `MAX_AGE_HOURS` (default 1). It deletes only
when `DELETE=1`. The list covers sandboxes created by other people or tools on the same
account, so read the dry run first.

Expected: one line per old sandbox with its state and age, and a count.

## 12. Commands

```ts
const server = await sbx.commands.start("bash", { args: ["-lc", "python3 -u -m http.server 8000 2>&1"] });
await sbx.commands.list();                    // [{ pid, cmd, cwd }]
for await (const event of sbx.commands.connect(server.pid).stream()) { /* stdout, stderr, exit */ }
await server.kill("SIGTERM");                 // or "SIGKILL"
const job = await sbx.commands.start("bash", { args: ["-lc", "sleep 1; echo done"] });
const result = await job.wait();              // stdout, exitCode
```

`commands` is for processes that keep running after the call returns. `start` takes an
executable and `args`; use `bash` with `["-lc", "..."]` for a shell string. `connect(pid)`
makes no request and gives a handle. An attach shows output from the moment it connects, not
what was printed before, so attach first and then trigger the output. Leaving the loop
disconnects; the command keeps running.

Known limits: output is readable only while the command runs, so `commands.run` on a command
that exits at once can fail with `NotFoundError`; use long commands or `sbx.exec`. Stdin on
commands answers 404: use `exec.start` (example 4).

Expected: `started pid ...`, the pid in the list, two lines of the server log, `running now: 0`
after the kill, then the job's two lines and `exit 0`.

Try this: send `SIGKILL` instead of `SIGTERM`.

## 13. PTY

```ts
const session = await sbx.exec.start("bash", { pty: { rows: 24, cols: 80 } });
await session.writeStdin("echo size: $(stty size)\n");
await session.resize(40, 120);
await session.writeStdin("exit\n");
```

With `pty` the process runs in a terminal. Output arrives as one stream (a terminal merges
stdout and stderr), your input is echoed back, and the shell prints its prompt and escape
codes, which show raw in the terminal. `resize(rows, cols)` changes the size; the next
`stty size` shows it. Read the session once, here in a background loop.

Expected: `size: 24 80`, then `size: 40 120`, then `[shell exited with 0]`.

Try this: run `["python3"]` on a PTY and type into it.

## 14. Archive

```ts
await sbx.files.upload("/workspace/project", tarBytes, { isArchive: true });  // extracts into the directory
await sbx.files.download("/workspace/project/app", writable, { asArchive: true }); // a directory, as tar
```

`upload` with `isArchive` sends a tar and extracts it into a directory. `download` with
`asArchive` writes a directory as a tar; for a single file leave `asArchive` out. The tar can
also be a path to a file on disk, which is streamed (example 24). Paths must be under
`/workspace`. The script builds and reads the tar with a few lines of its own code, so it
needs no package.

Expected: the tar size, the two uploaded files in `find`, the downloaded directory with the
extra file made in the sandbox, and the text of one file.

Try this: upload a tar with a larger file and `sha256sum` it in the sandbox.

## 15. Network and secrets

```ts
await using locked = await Sandbox.create({ allowInternetAccess: false });
await using open = await Sandbox.create({ envVars: { API_SECRET: "s3cr3t-value" } });
await open.exec('echo "API_SECRET is $API_SECRET"');
```

With `allowInternetAccess: false` the sandbox can run commands but outbound requests fail
(curl reports `CONNECT tunnel failed, response 403`). A default sandbox reaches the internet.
`envVars` are the way to pass secrets: the API never returns them, so read them inside the
sandbox. A bare sandbox takes only this on/off switch; host allowlists are in `19-egress.ts`,
and this SDK has no separate `secrets` option for a bare sandbox.

Expected: `exec works without internet`, a failing `curl`, `HTTP 200` for the default one, and
the secret echoed back.

Try this: print `env` in the offline sandbox to see which variables it has.

## 16. Client

```ts
const client = new SandboxClient({ token, apiUrl: process.env.DIGITALOCEAN_API_URL });
const sbx = await client.Sandbox.create();
await client.Sandbox.get(sbx.sandboxId);
for await (const s of client.Sandbox.list()) { /* ... */ }
await client.Sandbox.kill(sbx.sandboxId);
await client.Sandbox.get(id, { token: "other" });   // a per-call token wins
```

`SandboxClient` binds the token and API address once, so you do not repeat them on each call.
It also has `Template` and `Snapshot` groups. The script reads both values from the
environment. A token passed to one call overrides the client's; the example passes a wrong one
and gets `AuthenticationError`, and the client's own token still works afterwards.

Expected: create, get, `found in list: true`, `AuthenticationError, status 401`, `deleted: true`.

Try this: build two clients with two tokens and compare `list` results.

## 17. Shell

```ts
const exitCode = await sbx.shell({ cwd: "/workspace" });
```

`shell()` opens a shell in the sandbox on your terminal. It is `exec.start` with a PTY and
no command (the guest's default shell) plus a bridge to your terminal: keys go to the guest
in raw mode, so Ctrl-C reaches the guest, output is written as raw bytes, and window resizes
are forwarded. Your terminal is restored when the shell ends, also on errors. It returns the
shell's exit code; a non-zero code is not an error. It needs a real TTY and throws
`SandboxError` ("shell requires a local TTY") in a pipe. Options: `argv`, `cwd`, `envVars`,
`timeoutSeconds`, `rows`, `cols`, `term`.

## 18. Restore from a snapshot

```ts
const copy = await Sandbox.create({ restoreFromSnapshotId: snapshot.snapshotId });
```

Starts a sandbox from a `COMPLETE` snapshot of your team: the memory and boot disk come back as they were. `size` must match the snapshot's source sandbox (pass it if the source did not use the default), and `envVars` must be empty because the snapshot keeps its environment. The example writes a file, takes a snapshot, restores it and reads the file back. Expect `file      from the first sandbox`.

## 19. Egress allow lists

```ts
const sbx = await Sandbox.create({ network: { allowHosts: ["api.github.com"], allowIps: ["203.0.113.10"] } });
```

`network` limits where the sandbox can connect. A non-empty `allowHosts` (domains such as `api.github.com` or `*.example.com`) or `allowIps` (exact addresses) turns on a default-deny proxy; the platform file-transfer host stays reachable. `vpcUuid` and `subnetUuid` route egress through one of your VPCs. It is set at create time only and is not returned by `Sandbox.get`. It cannot be combined with `allowInternetAccess: false`; the SDK refuses that before sending. Expect `HTTP 200` for the allowed host and a failed `curl` (exit 56) for any other.

## 20. Roll back

```ts
const info = await sbx.rollback(snapshot.snapshotId);
```

Restores the sandbox to one of its own `COMPLETE` snapshots. It keeps its id and is running when the call resolves; the boot disk and memory come from the snapshot and the environment variables are the current ones. Running commands end and in-flight file transfers are cancelled. The snapshot must be from this sandbox, and a sandbox with a workspace cannot be rolled back. The example runs eight steps: create a sandbox, snapshot it, edit one file, delete another and add a third, check those changes are there, roll back, check they are gone, then delete the snapshot and the sandbox. It stops with an error if a check fails.

## 21. Fork

```ts
const forks = await sbx.fork(2); // 1 to 4, default 1
for (const f of forks) console.log(f.sandbox?.sandboxId ?? f.error);
```

Starts `count` new sandboxes from the current state of a running or paused sandbox. Every fork starts from one snapshot (`snapshotId` on each result) that you own: it counts against your snapshot quota until you delete it with `Snapshot.delete`, and deleting it does not affect the forks. A fork that cannot start is an `error` in its place while the others start, so check each one. A retry creates new forks. The source cannot have a workspace. The example forks twice, reads the same file in both and cleans up.

## 22. Mounts

```ts
await Sandbox.create({
    mounts: [
        { path: "/workspace/readonly", readOnly: true, bucket, endpoint, accessKey, secretKey },
        { path: "/workspace/readwrite", readOnly: false, bucket, endpoint, accessKey, secretKey },
    ],
});
```

Mounts a Spaces or S3 bucket with FUSE before create returns. Up to 8. The example mounts the same bucket twice, at `/workspace/readonly` (`readOnly` true) and `/workspace/readwrite`, then: writing to the read-only mount fails, writing to the read-write mount works, `ls` shows the file, `rm` removes it, and the sandbox is deleted. The path is a plain absolute path below `/workspace`, the bucket is the name only, the endpoint is an `https://` URL and a prefix limits a mount to a folder. The keys are used for the mount only and are never returned. Your team must be enrolled for S3 mounts, and mounts cannot be combined with a snapshot restore. The example needs `SPACES_BUCKET`, `SPACES_ENDPOINT`, `SPACES_ACCESS_KEY` and `SPACES_SECRET_KEY` (and optionally `SPACES_PREFIX`), and exits with a note when they are not set. It writes one small file to your bucket and removes it.

## 24. Large files

```ts
await sbx.files.upload("/workspace/big.bin", "big.bin", { onProgress: show });
await sbx.files.download("/workspace/big.bin", "copy.bin");
```

Moves a file of up to 50 GiB in or out of a sandbox. The file goes to and from DigitalOcean Spaces in parts, so it is streamed from and to disk and never held in memory, and the API token is never sent to Spaces. The source is a path, bytes or a `Blob`; the destination is a path, a Node `Writable` or a web `WritableStream`. `concurrency` (default 4) sets how many parts are sent at once, `onProgress(done, total)` reports bytes, `signal` aborts, `isArchive` extracts a tar at the path and `asArchive` downloads a directory as a tar. A failed transfer is canceled, and the error's `transferId` names it for support. A download is renamed into place only when its SHA-256 matches. The example writes 40 MiB of random bytes (`SIZE_MIB` changes it), uploads it, checks its size inside the sandbox, downloads it and compares the hashes, then prints `round trip OK`.

## 27. Idempotency key

```ts
const sb = await Sandbox.create({ idempotencyKey: "order-1234" });
const same = await Sandbox.create({ idempotencyKey: "order-1234" }); // same sandbox, not a second one
const forks = await sb.fork(1, { idempotencyKey: "fork-1234" });
```

`Sandbox.create` and `Workspace.create` send a new random key on every call, so a retry inside one call is already safe. Pass your own `idempotencyKey` to make a retry safe across calls or processes. Within 24 hours the same key and options return the first result; the same key with different options fails with an `InvalidRequestError` (422, `idempotency_key_reused`). `fork` and `rollback` send no key unless you pass one, because a replayed fork returns the earlier forks instead of starting new ones. The example creates twice with one key, reuses the key with a different body, forks twice with one key and prints what it saw.

## 29. Background exec

```ts
const session = await sbx.exec.start("bash -lc 'make test'", { background: true });
const execId = session.execId!;
session.close(); // process keeps running
console.log((await sbx.exec.get(execId)).state);
for await (const event of (await sbx.exec.attach(execId)).events()) { /* ... */ }
await sbx.exec.kill(execId);
```

Prefer this over `commands.start` (deprecated). `list` / `get` / `attach` / `kill` manage the exec after you disconnect. See [`29-background-exec.ts`](29-background-exec.ts).

## What works today and known issues

Working on the test API: create, get, list, connect, pause, resume, kill; `sbx.exec(...)`
with every option, `exec.run`, `exec.start` sessions (`writeStdin`, `closeStdin`, `wait`,
iteration, `close`, `pty` with `resize`); archive upload and download under `/workspace`; `sbx.commands.list/start/kill`; snapshot create, `waitUntilReady`,
get and delete; template list, create, wait and delete.

Not working yet, and how the examples cope:

| Call | What you get | Workaround |
| --- | --- | --- |
| `sbx.files.upload` and `download` | `PermissionDeniedError` ("path is outside the workspace") outside `/workspace`; works under `/workspace` | Use `/workspace`, or `exec` and base64 (example 6) |
| Other `sbx.files.*` (`list`, `exists`, `makeDir`, `move`, `remove`, `getInfo`) | `ConflictError`: "this sandbox's template image does not support file system operations" | Same |
| `Snapshot.list` | `NotFoundError` (404) | Keep the snapshot ids you create (example 7) |
| `files.download` of a single file with `asArchive` | fails | Leave out `asArchive` for a file (example 14) |
| `commands.connect(pid).writeStdin` | 404 | Use `exec.start` and `writeStdin` (example 4) |
| `commands.run` for a command that exits instantly | fails (output is readable only while the command runs) | Use `sbx.exec` |
| `exec` with a `timeout` that the command exceeds | `ServiceError` (HTTP 504) after about ten seconds, not a result with a non-zero exit | Catch `SandboxError`; keep commands inside the timeout |

## Cost and cleanup

Sandboxes bill for as long as they exist, also while paused. Every script deletes what it
creates (`await using` or `finally`), and Ctrl-C deletes the sandbox before the script
quits. If a script is killed hard (`kill -9`, a lost connection), a sandbox can be left
behind: run `11-cleanup.ts` to find it, and `DELETE=1` to delete it. These scripts have no `KEEP=1` switch; to
inspect a sandbox, create one in your own script and delete it when you finish.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `DIGITALOCEAN_ACCESS_TOKEN` | all | Your API token (required) |
| `DIGITALOCEAN_API_URL` | all | API address, for example `<test-api-address>`; defaults to the public API |
| `TEMPLATE_UPDATE` | 08 | `1` also runs `template.update` (a second build) |
| `TEMPLATE_IMAGE` | 08 | OCI image to build a template from, such as `registry.digitalocean.com/<team>/<image>:<tag>` |
| `MAX_AGE_HOURS` | 11 | Only sandboxes older than this are listed; default `1` |
| `DELETE` | 11 | `1` deletes the listed sandboxes; anything else is a dry run |
