/**
 * Templates: list yours, and optionally build one from an OCI image.
 *
 *   npx tsx examples/sandbox/08-templates.ts
 *   TEMPLATE_IMAGE=registry.digitalocean.com/<team>/<image>:<tag> npx tsx examples/sandbox/08-templates.ts
 *
 * Needs DIGITALOCEAN_ACCESS_TOKEN (and DIGITALOCEAN_API_URL for a non-default API address).
 * Without TEMPLATE_IMAGE you see your templates (built-in ones such as coding-base are not
 * listed) and a hint. With it, the script builds a template, runs one command in a sandbox made
 * from it, then deletes the sandbox and the template. TEMPLATE_UPDATE=1 also runs template.update
 * (a second build). A template is always built from an OCI reference.
 * Downstream code imports from "@digitalocean/dots/sandbox" instead of the relative path.
 */
import { Sandbox, Template } from "../../src/dots/sandbox/index.js";

// 1. List your own templates.
let count = 0;
for await (const t of Template.list()) {
    count++;
    console.log(`${t.templateId}  ${t.name}  ${t.status}`);
}
console.log(`1. ${count} templates of your own`);

// 2. Stop here unless TEMPLATE_IMAGE says what to build from.
const image = process.env.TEMPLATE_IMAGE;
if (!image) {
    console.log("2. To build a template, set TEMPLATE_IMAGE to an OCI image reference and run again, for example:");
    console.log("   TEMPLATE_IMAGE=registry.digitalocean.com/<team>/<image>:<tag> npx tsx examples/sandbox/08-templates.ts");
    process.exit(0);
}

// 3. Start the build. It is asynchronous, so the template is not ready yet.
const template = await Template.create({ name: `example-${Date.now().toString(36)}`, sourceOciRef: image });
console.log(`3. created template ${template.templateId} (${template.name}), building`);
let sandbox: Sandbox | undefined;
process.once("SIGINT", () => {
    void (async () => {
        await sandbox?.kill().catch(() => undefined);
        await template.delete().catch(() => undefined);
        process.exit(130);
    })();
});
try {
    // 4. Wait for the build to finish (up to 15 minutes).
    await template.waitUntilReady({ timeoutMs: 15 * 60_000 });
    console.log(`4. template ready: ${template.status}`);

    // 5. Fetch it by id, then list its builds and read each one.
    const fetched = await Template.get(template.templateId);
    console.log(`5. get: ${fetched.name}, base ${fetched.info.baseTemplate}, image ${fetched.info.image?.repository}:${fetched.info.image?.tag}`);
    for (const b of await template.builds().nextItems()) {
        const one = await template.build(b.buildId);
        console.log(`   build ${one.buildId}: ${one.status}${one.error ? `, error: ${one.error}` : ""}`);
    }

    // 6. Optional: update starts a second build from the same image. It is slow.
    if (process.env.TEMPLATE_UPDATE === "1") {
        await template.update({ sourceOciRef: image });
        await template.waitUntilReady({ timeoutMs: 15 * 60_000 });
        const all = await template.builds().nextItems();
        console.log(`6. after update: ${all.length} builds, template ${template.status}`);
    }

    // 7. Create a sandbox from the template and run a command in it.
    sandbox = await Sandbox.create({ template: template.name });
    const result = await sandbox.exec("cat /etc/os-release | head -n 2", { check: true });
    console.log(`7. sandbox ${sandbox.sandboxId}:\n${result.stdout.trim()}`);
} finally {
    // 8. Delete the sandbox first, then the template it came from.
    if (sandbox) await sandbox.kill().catch((err) => console.error("could not delete sandbox:", err.message));
    await template.delete().catch((err) => console.error("could not delete template:", err.message));
    console.log("8. deleted the sandbox and the template");
}
