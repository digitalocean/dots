# DoTs
`DoTs` is the official DigitalOcean Typescript Client based on the DO OpenAPIv3 specification. 

> **New** — Inference now lives in its own namespace: `import { Client } from "@digitalocean/dots/inference"`. The legacy `import { InferenceClient } from "@digitalocean/dots"` is still fully supported (`Client` and `InferenceClient` are the same constructor). Jump to [AI & Inference](#ai--inference) for usage.
>
> **New in v1.11.0** — `DoTs` ships first-class support for DigitalOcean Serverless Inference: streaming chat completions, image generation, and model listing. Browse runnable scripts in [`examples/inference/`](./examples/inference).

## Getting Started
#### Prerequisites 
- [NodeJS 20.10 or above](https://nodejs.org/en/)
- [TypeScript 5 or above](https://www.typescriptlang.org/)
- A DigitalOcean account with an active subscription. Along with a DigitalOcean token with proper permissions to manage DigitalOcean resources.
- `"type": "module"` in your package.json (for ES module support)

#### Installation
> The package is published on npmjs.com.
```shell
npm i @digitalocean/dots
```
#### **Documentation**
> Note: Comprehensive documentation quality is currently lacking and under development. The documentation is actively being improved and will be updated once fixed.

https://digitaloceandots.readthedocs.io/en/latest/

## **Basic Usage**
> A quick guide to getting started with client
#### Authenticating 
`dots` must be initialized with `createDigitalOceanClient()`. A DigitalOcean token is required. This token can be passed in via `DigitalOceanApiKeyAuthenticationProvider()`, an example below:
```typescript
const authProvider = new DigitalOceanApiKeyAuthenticationProvider(token!);
// Create request adapter using the fetch-based implementation
const adapter = new FetchRequestAdapter(authProvider);
// Create the API client
const client = createDigitalOceanClient(adapter);
```

#### Managing DigitalOcean Resources
Find below a working example of creating a DigitalOcean volume via `dots`:
```typescript
import { createDigitalOceanClient, DigitalOceanApiKeyAuthenticationProvider,
 FetchRequestAdapter, Volumes_ext4 } from "@digitalocean/dots";

const token = process.env.DIGITALOCEAN_TOKEN;
if (!token) {
    throw new Error("DIGITALOCEAN_TOKEN not set");
}

const authProvider = new DigitalOceanApiKeyAuthenticationProvider(token!);
// Create request adapter using the fetch-based implementation
const adapter = new FetchRequestAdapter(authProvider);
// Create the API client
const client = createDigitalOceanClient(adapter);

async function main(): Promise<void> {
    try {
        const volumeReq: Volumes_ext4 = {
            sizeGigabytes: 10,
            name: `test-volume`,
            description: "Block storage testing",
            region: "nyc3",
            filesystemType: "ext4",
        };

        const resp = await client.v2.volumes.post(volumeReq);
        if (resp && resp.volume) {
            const volume = resp.volume;
            console.log(`Created volume ${volume.name} <ID: ${volume.id}>`);
        } else {
            throw new Error("Failed to create volume or volume is undefined");
        }

        console.log("Done!");

    } catch (err) {
        console.error(err);
    }
}

main();
```

Running the above code snippet with `tsc && node index.js` would output the following:
```
Created volume test-volume <ID: 751d0c09-1613-11f0-8aa5-0a58ac147241>
Done!
```

More working examples can be found in `dots/examples`. 

## **AI & Inference**

> Added in **v1.11.0**. Talk to DigitalOcean Serverless Inference directly from `DoTs` — streaming chat, image generation, model listing, and more.

### Authentication

Inference APIs are gated by a separate credential from the v2 control-plane token. You must use **one** of the following:

- A **DigitalOcean Personal Access Token (PAT) with _full access_ scope** — read/write across all resources, including GenAI/Inference. Tokens scoped only to specific resource types will be rejected.
- A **Model Access Key** issued from the DigitalOcean Cloud console under *GenAI Platform → Model Access Keys*. These are the recommended credential for production workloads since they're scoped only to inference.

The credential is passed as `apiKey` to the inference `Client`. The same `DIGITALOCEAN_TOKEN` env var used elsewhere in this README works here **only if** that PAT has full-access scope; otherwise use a Model Access Key.

```typescript
import { Client } from "@digitalocean/dots/inference";

const client = new Client({
    apiKey: process.env.DIGITALOCEAN_TOKEN!, // full-access PAT or Model Access Key
});
```

### Streaming chat completions

```typescript
import { Client } from "@digitalocean/dots/inference";

const client = new Client({ apiKey: process.env.DIGITALOCEAN_TOKEN! });

const stream = await client.chat.completions.create({
    model: "llama3.3-70b-instruct",
    messages: [{ role: "user", content: "Write two short lines about DigitalOcean." }],
    stream: true,
});

for await (const chunk of stream) {
    process.stdout.write(chunk.choices?.[0]?.delta?.content ?? "");
}
process.stdout.write("\n");
```

Callback-style streaming is also supported:

```typescript
await client.chat.completions.create(
    { model: "llama3.3-70b-instruct", messages, stream: true },
    {
        onData: (chunk) => process.stdout.write(chunk.choices?.[0]?.delta?.content ?? ""),
        onComplete: () => console.log("\n[done]"),
        onError: (err) => console.error(err),
    },
);
```

### Image generation

```typescript
import { Client } from "@digitalocean/dots/inference";

const client = new Client({ apiKey: process.env.DIGITALOCEAN_TOKEN! });

const result = await client.images.generate({
    model: "stable-diffusion-3.5-large", // any image model from `client.models.list()`
    prompt: "An isometric illustration of a serverless data center, soft pastel colors",
    n: 1,
    size: "1024x1024",
});

const img = result.data?.[0];
if (img?.url) {
    console.log(img.url);
} else if (img?.b64_json) {
    // Stable Diffusion returns base64 — decode and save to disk.
    const fs = await import("node:fs");
    fs.writeFileSync("generated-image.png", Buffer.from(img.b64_json, "base64"));
    console.log("Saved generated-image.png");
}
```

### Listing available models

```typescript
import { Client } from "@digitalocean/dots/inference";

const client = new Client({ apiKey: process.env.DIGITALOCEAN_TOKEN! });

const models = await client.models.list();
for (const m of models.data ?? []) {
    console.log(`${m.id}\t${m.owned_by ?? ""}`);
}
```

### Import styles (all equivalent)

The new `@digitalocean/dots/inference` subpath supports all the usual import shapes — pick whichever matches your project's conventions. Every form below resolves to the **same** constructor (`Client === InferenceClient`), so you can mix and match without any runtime difference:

```typescript
// Named import — closest to `from pydo.inference import client`
import { Client } from "@digitalocean/dots/inference";

// Namespace import — gives you Client, ClientOptions, SSEStream, etc. in one bag
import * as inference from "@digitalocean/dots/inference";
const c = new inference.Client({ apiKey });

// Default import
import Client from "@digitalocean/dots/inference";

// Legacy name still reachable through the new subpath
import { InferenceClient } from "@digitalocean/dots/inference";

// Original root import — unchanged, still fully supported
import { InferenceClient } from "@digitalocean/dots";
```

> **Backward compatibility.** The legacy `import { InferenceClient } from "@digitalocean/dots"` continues to work exactly as before. No existing code needs to change. New endpoints added to the OpenAPI spec land automatically in both surfaces — you'll never need to edit `src/inference-gen/inference.ts` to expose them.

### Runnable examples

Minimal, runnable versions of every snippet above live under [`examples/inference/`](./examples/inference):

- [`namespace-usage.ts`](./examples/inference/namespace-usage.ts) — exercises the new `@digitalocean/dots/inference` namespace end-to-end (identity check, `models.list`, non-streaming chat, streaming chat, embeddings).
- [`chat-streaming.ts`](./examples/inference/chat-streaming.ts) — streams a chat completion and prints tokens as they arrive.
- [`image-generation.ts`](./examples/inference/image-generation.ts) — generates a single image with `stable-diffusion-3.5-large`. Prints the URL if the model returns one, otherwise decodes the base64 payload and writes `generated-image.png`.
- [`models-list.ts`](./examples/inference/models-list.ts) — lists the IDs of all models you can call.

Each script only needs `DIGITALOCEAN_TOKEN` set:

```shell
DIGITALOCEAN_TOKEN=... npx tsx examples/inference/namespace-usage.ts
DIGITALOCEAN_TOKEN=... npx tsx examples/inference/chat-streaming.ts
DIGITALOCEAN_TOKEN=... npx tsx examples/inference/image-generation.ts
DIGITALOCEAN_TOKEN=... npx tsx examples/inference/models-list.ts
```

> Seeing `HTTP 401: Unauthorized — Unable to authenticate you`? The token you supplied is either empty, expired, or scoped to specific resources only. Resource-scoped PATs cannot call the inference gateway — use a full-access PAT or a Model Access Key.

## **Harness Runtime (managed agents)**
`@digitalocean/dots/harness-runtime` runs managed agents: create a session from an agent manifest, stream its work, approve its risky steps, fork it, keep files in a persistent workspace, and start it from a schedule or a webhook.

```typescript
import { HarnessRuntime } from "@digitalocean/dots/harness-runtime";

const hr = new HarnessRuntime(); // reads DIGITALOCEAN_ACCESS_TOKEN
const session = await hr.sessions.create({ manifest });
const result = await session.run("Find and fix the flaky test", { onText: (t) => process.stdout.write(t) });
```

More examples, the error types and the current limitations are in [examples/harness-runtime](examples/harness-runtime/README.md).

## **Sandboxes**
`@digitalocean/dots/sandbox` creates and manages DigitalOcean Sandboxes (`/v2/sandboxes`). It reads the token from `DIGITALOCEAN_ACCESS_TOKEN`, or you can pass `token`.

```typescript
import { Sandbox } from "@digitalocean/dots/sandbox";

const sandbox = await Sandbox.create({
    template: "coding-base",       // optional, defaults to coding-base
    size: "mars-2vcpu-4gb",        // optional, defaults to mars-2vcpu-4gb
    allowInternetAccess: true,    // optional, false limits egress to the platform file-transfer host
    envVars: { MY_KEY: "value" }, // optional, values are secrets
});
console.log(sandbox.sandboxId, sandbox.state);

await sandbox.pause();
await sandbox.resume();
await sandbox.kill();
```

#### Finding existing sandboxes
```typescript
const again = await Sandbox.get(sandboxId);       // fetch by id, or by name
const ready = await Sandbox.connect(sandboxId);   // fetch, and resume it if it is paused

// list() walks every page; filter by state, name, template or labels if you like
for await (const sb of Sandbox.list({ state: "SANDBOX_STATE_RUNNING", labels: { rollout: "r-2026-12-17" } })) {
    console.log(sb.sandboxId, sb.name, sb.labels, sb.template, sb.info.sizeSlug);
}

// or one page at a time
const pages = Sandbox.list({ limit: 50 });
while (pages.hasNext) {
    for (const sb of await pages.nextItems()) console.log(sb.sandboxId);
}
```

#### Names and labels
A `name` is unique in your team among live sandboxes, so every worker that runs the same launch gets the same sandbox:
```typescript
const sbx = await Sandbox.getOrCreate({
    name: "launch-7f3a",
    template: "coding-base",
    labels: { launch: "launch-7f3a", rollout: "r-2026-12-17" },
});
console.log(sbx.created);   // false when another call already held the name

try {
    await Sandbox.create({ name: "launch-7f3a" });
} catch (err) {
    if (err instanceof ConflictError && err.sandboxId) await Sandbox.get(err.sandboxId);   // the sandbox that holds it
}
```
`getOrCreate` returns the sandbox that holds the name even if its template, size or labels differ from the request. It waits while that sandbox is still being created, and tries the create again if it fails first.

#### Cleaning up
```typescript
await Sandbox.kill(sandboxId);   // false if it is already gone
await Sandbox.pause(sandboxId);

// TypeScript 5.2+: killed at the end of the scope
await using tmp = await Sandbox.create({ template: "coding-base" });
```

`sandbox.getInfo()` re-reads the sandbox, `sandbox.isRunning()` checks its state, and `sandbox.waitUntilRunning()` polls until it is running.

#### Binding a token once
```typescript
import { SandboxClient } from "@digitalocean/dots/sandbox";

const client = new SandboxClient({ token: process.env.DIGITALOCEAN_ACCESS_TOKEN });
const sandbox = await client.Sandbox.create({ template: "coding-base" });
```

#### Errors
Every failed call throws a subclass of `SandboxError` with `status`, `code`, `requestId` and, for 429, `retryAfter`:

```typescript
import { Sandbox, NotFoundError, RateLimitError } from "@digitalocean/dots/sandbox";

try {
    await Sandbox.create({ template: "missing" });
} catch (err) {
    if (err instanceof NotFoundError) console.error("no such template", err.requestId);
    else if (err instanceof RateLimitError) console.error("retry in", err.retryAfter, "s");
    else throw err;
}
```

The other types are `AuthenticationError` (401), `PermissionDeniedError` (403), `InvalidRequestError` (400, 422), `ConflictError` (409), `ServiceError` (5xx) and `SandboxTimeoutError`. An option the SDK does not support, such as `timeoutMs` on `create`, throws before any request is sent.

#### Running commands
```typescript
// A shell command (bash -lc): wait for it and read the result
const result = await sandbox.commands.run('echo "Hello"', {
    cwd: "/workspace",
    onStdout: (text) => process.stdout.write(text), // optional, as output arrives
});
console.log(result.stdout, result.exitCode);        // a non-zero exit code is returned, not thrown

// An executable and its arguments: start it, then attach, write to it or stop it
const cmd = await sandbox.commands.start("cat", { stdin: true });
await cmd.writeStdin("hello\n", { eof: true });
for await (const event of cmd.stream()) {           // started, stdout, stderr, exit
    if (event.type === "stdout") process.stdout.write(event.text);
}

const running = await sandbox.commands.list();       // [{ pid, cmd, cwd }]
await sandbox.commands.connect(running[0].pid).kill(); // SIGTERM; kill("SIGKILL") to force
```

#### Custom templates
```typescript
import { Template } from "@digitalocean/dots/sandbox";

// Build a template from an OCI image (rebased onto a base template, coding-base by default)
const template = await Template.create({
    name: "my-template",
    sourceOciRef: "registry.digitalocean.com/my-team/my-image:v1",
});
await template.waitUntilReady();                          // the build is asynchronous; throws if it fails
const sandbox = await Sandbox.create({ template: template.name });

for await (const t of Template.list()) console.log(t.templateId, t.name, t.status);
await template.update({ sourceOciRef: "registry.digitalocean.com/my-team/my-image:v2" }); // starts a new build
const builds = await template.builds().nextItems();       // [{ buildId, status, error, ... }]
await template.delete();                                  // false if it is already gone
```

`Template.get(id)`, `Template.delete(id)` and `new SandboxClient(opts).Template` work like their sandbox counterparts. Global base templates are not listed: pass them by name to `Sandbox.create`.

`commands.run(cmd)` makes one request with `wait=true` when the sandbox supports it, so instant commands work. If the API answers that `wait=true` is unavailable for the sandbox's image, `run` falls back to start + stream (and remembers that for the sandbox), where instant commands can fail with `NotFoundError`. It returns `stdout`, `stderr` (up to 1 MiB each), `exitCode`, `timedOut` (the process was SIGKILLed) and `stdoutTruncated`/`stderrTruncated`. `timeoutSeconds` defaults to 60 and must be at most 900. With `onStdout`/`onStderr` it starts the command and streams instead; output can then only be read while the command runs, so a command that exits before the stream attaches fails with `NotFoundError`.

#### Snapshots
```typescript
import { Snapshot } from "@digitalocean/dots/sandbox";

// Snapshot a running or paused sandbox. Creation is asynchronous: the snapshot starts in CREATING.
const snapshot = await sandbox.createSnapshot({ name: "before-upgrade", ttl: "168h" }); // both optional
await snapshot.waitUntilReady();                          // polls until COMPLETE; throws with the API's error if it FAILED
console.log(snapshot.snapshotId, snapshot.state, snapshot.info.sizeBytes);

for await (const s of Snapshot.list({ sandboxId: sandbox.sandboxId })) console.log(s.name, s.state); // newest first
const again = await Snapshot.get(snapshot.snapshotId);
await snapshot.delete();                                  // false if it is already gone; Snapshot.delete(id) works too
```

`name` is 1 to 63 characters: lowercase letters, digits and hyphens. It is checked before the request is sent. `ttl` is a duration string such as `168h`; when it is unset the platform default applies. The snapshot captures the sandbox's boot disk and memory, not its workspace data disk, and the sandbox must be on a microVM cell. `new SandboxClient(opts).Snapshot` works like the other namespaces. The API has no call to start a sandbox from a snapshot yet, so the SDK has none either.

#### Workspaces
```typescript
import { Sandbox, Workspace } from "@digitalocean/dots/sandbox";

// A workspace is a persistent disk that outlives any one sandbox. It appears at /workspace.
const workspace = await Workspace.create({ sizeLimitGib: 1, name: "my-data" }); // 1 to 100 GiB; name is optional
const sandbox = await Sandbox.create({ workspaceId: workspace.workspaceId });
await sandbox.kill();                                     // the data stays in the workspace
await workspace.waitUntilAvailable();                     // RELEASING for a moment after the sandbox goes away
for await (const w of Workspace.list({ state: "WORKSPACE_STATE_AVAILABLE" })) console.log(w.name, w.sizeLimitGib);
const again = await Workspace.get(workspace.workspaceId);
await workspace.delete();                                 // false if already gone; ConflictError while attached
```

`workspaceId` cannot be combined with `restoreFromSnapshotId` or `mounts`; that is checked before the request is sent. `new SandboxClient(opts).Workspace` works like the other namespaces. See `examples/sandbox/23-workspace.ts`.

#### Files
```typescript
// Move file content with upload and download, for a file of any size up to 50 GiB.
await sandbox.files.upload("/workspace/hello.txt", new TextEncoder().encode("Hello\n")); // Uint8Array, ArrayBuffer or Blob
await sandbox.files.upload("/workspace/data.bin", "data.bin");   // a string is a local path, streamed from disk
await sandbox.files.download("/workspace/data.bin", "copy.bin"); // to a path, a Node Writable or a WritableStream

// Directories travel as tar archives
await sandbox.files.upload("/workspace/src", "src.tar", { isArchive: true });      // extracts into /workspace/src
await sandbox.files.download("/workspace/src", "src.tar", { asArchive: true });

for (const e of await sandbox.files.list("/workspace", { depth: 2 })) console.log(e.type, e.path, e.size);
const info = await sandbox.files.getInfo("/workspace/hello.txt");  // NotFoundError when missing
if (await sandbox.files.exists("/workspace/out")) { /* ... */ }
const { created, entry } = await sandbox.files.makeDir("/workspace/out/logs"); // creates parents; created is false if it existed
await sandbox.files.move("/workspace/hello.txt", "/workspace/out/hello.txt");
await sandbox.files.remove("/workspace/out");                     // a missing path is not an error
```

`upload` and `download` are the only calls that move file content. Both resolve to `{ transferId, bytesWritten, sha256 }`. The upload source is a `Uint8Array`, `ArrayBuffer`, `Blob` or a local path; a `string` is always a path, never the content, so encode text first. The download destination is a path, a Node `Writable` or a web `WritableStream`; to keep a file in memory, download to a `Writable` that collects the chunks. Options: `concurrency` (default 4) sets how many parts are sent at once, `onProgress(done, total)` reports bytes (it may be async), and `signal` aborts the transfer.

The bytes go to and from DigitalOcean Spaces in parts, and the API token is never sent to Spaces. The file is hashed before the upload and checked after it; a download is written to a `.part` file and renamed into place only when its SHA-256 matches, so a failed download leaves nothing behind. If a transfer fails or is aborted it is canceled, and the error carries `transferId` for support. When the sandbox is over its transfer limit (429) or the storage is briefly unavailable (503) the SDK retries up to 3 times (0.5 s, 1 s, 2 s, or the `Retry-After` wait), then throws `RateLimitError` or `ServiceError`; a file over 50 GiB throws `TooLargeError`. At the default part size each of the `concurrency` parts in flight holds up to 16 MiB in memory. A `FileEntry` has `name`, `type` (`"file"`, `"directory"`, `"symlink"` or `"unspecified"`), `path`, `size` and `mode` as numbers, and `permissions`, `owner`, `group`, `modifiedTime` and `symlinkTarget` when set. Paths are checked before the request is sent.

#### Exec
```typescript
// Call sandbox.exec directly to run a command and wait for it. It does not throw on a non-zero exit.
const r = await sandbox.exec("pytest -x", { cwd: "/workspace", env: { CI: "1" }, timeout: "2m" });
console.log(r.stdout, r.stderr, r.exitCode, r.ok);        // ok is exitCode === 0
await sandbox.exec("pytest -x", { check: true });         // throws CommandError (with .result) on a non-zero exit

// sandbox.exec.run takes the same options as exec.run(...) with onStdout and onStderr callbacks.
// Output streams back on the same request, so even a command that exits at once is not missed.
const result = await sandbox.exec.run("echo hello; echo oops >&2; exit 3", {
    cwd: "/workspace",
    onStdout: (text) => process.stdout.write(text), // optional, as output arrives
});
console.log(result.stdout, result.stderr, result.exitCode, result.durationMs); // a non-zero exit code is returned, not thrown
await sandbox.exec.run(["python3", "-c", "print(1)"]);   // an argv array runs as is
await sandbox.exec.run(["cat"], { stdin: "hi\n" });       // stdin sent with the start request

// Interactive: stdin stays open, and execId is known once start returns
const session = await sandbox.exec.start(["cat"]);
await session.writeStdin("hello\n");                     // the stdin offset is tracked for you
await session.closeStdin();
for await (const event of session) {                      // started, stdout, stderr, exit
    if (event.type === "stdout") process.stdout.write(event.text);
}

// A PTY; an omitted command starts the default shell
const shell = await sandbox.exec.start(undefined, { pty: { rows: 24, cols: 80, term: "xterm-256color" } });
await shell.resize(40, 120);
shell.close();                                            // disconnects; the process may keep running

// keepAlive (requires pty): close the stream without ending the PTY; list / attach / kill by execId
const live = await sandbox.exec.start(undefined, { pty: true, keepAlive: true });
const execId = live.execId!;
live.close();
await sandbox.exec.list();                                // keep_alive PTYs still running
const again = await sandbox.exec.attach(execId);          // stream from now on
await sandbox.exec.kill(execId);
```

A stream that ends without an exit event throws `SandboxError` (except `exec.attach`, where a newer attach can end the stream without `exit`). Options are checked before the request is sent: a command is required unless `pty` is set, `keepAlive` requires `pty`, `timeoutSeconds` must be a non-negative integer, and PTY rows and columns must be 1 to 1000.

## **Known Issues**

>This section lists the known issues of the client generator.
#### Generates nested `value` fields for nested arrays
-  This is an existing issue with our code generated tool, Kiota
-  More details about this issue can be found [here](https://github.com/microsoft/kiota/issues/4549)


## **Roadmap**

`DoTs` covers the DigitalOcean control plane today, and we're actively expanding the AI/Inference surface. Upcoming and in-flight work:

- **Inference**
    - Expanded coverage of Serverless Inference endpoints (responses API, embeddings, audio, async image generation).
    - First-class typings for inference request/response shapes (currently typed loosely as `Record<string, any>` for forward-compat).
    - Helpers for the GenAI Platform control plane: agents, knowledge bases, and Model Access Key management.
    - Built-in retries, rate-limit handling, and structured error types for inference calls.
- **Dedicated Inference**
    - Convenience wrappers for provisioning and managing dedicated inference endpoints and tokens.
- **DX**
    - Better generated docs and end-to-end examples for both control-plane and inference workflows.
    - Expanded examples under `examples/` (including additional `examples/inference/` scripts).

Have a use case you'd like prioritized? [Open an issue](https://github.com/digitalocean/dots/issues) and let us know.

## **Contributing**
>We welcome contributions! Feel free to get involved in developing this client by visiting our [Contribuing Guide](CONTRIBUTING.md) for detailed information and guidelines.
>For feature requests or bug reports, open an issue to help us improve the client.

## **License**

This project is licensed under the Apache License 2.0. See the [LICENSE](./LICENSE) file for details.
