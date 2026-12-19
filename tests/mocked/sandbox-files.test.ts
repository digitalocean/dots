import { Writable } from "node:stream";
import nock from "nock";
import { NotFoundError, Sandbox, SandboxError } from "../../src/dots/sandbox/index.js";

const API = "https://api.digitalocean.com";
const OPTS = { token: "test-token" };
const ID = "11111111-1111-4111-8111-111111111111";
const api = () => nock(API, { reqheaders: { authorization: "Bearer test-token" } });
const entry = (over: Record<string, unknown> = {}) => ({
    name: "hello.txt",
    type: "FILE_ENTRY_TYPE_FILE",
    path: "/workspace/hello.txt",
    size: "12",
    mode: 420,
    permissions: "-rw-r--r--",
    owner: "user",
    group: "user",
    modified_time: "2026-03-25T12:00:00Z",
    ...over,
});

async function sandbox(): Promise<Sandbox> {
    api()
        .get(`/v2/sandboxes/${ID}`)
        .reply(200, {
            sandbox: { sandbox_id: ID, template: "coding-base", state: "SANDBOX_STATE_RUNNING", created_at: "2026-11-20T12:00:00Z" },
        });
    return Sandbox.get(ID, OPTS);
}

describe("Sandbox files", () => {
    it("has upload and download and none of the old byte helpers", async () => {
        const f = (await sandbox()).files as unknown as Record<string, unknown>;
        expect(typeof f.upload).toBe("function");
        expect(typeof f.download).toBe("function");
        for (const name of ["write", "writeArchive", "read", "readText", "readArchive"]) expect(f[name]).toBeUndefined();
    });


    beforeEach(() => {
        delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        delete process.env.DIGITALOCEAN_API_URL;
    });
    afterEach(() => {
        nock.cleanAll();
    });

    it("list maps entries and sends depth", async () => {
        const sb = await sandbox();
        api()
            .get(`/v2/sandboxes/${ID}/files/list`)
            .query({ path: "/workspace", depth: "2" })
            .reply(200, {
                entries: [
                    entry(),
                    entry({ name: "d", type: "FILE_ENTRY_TYPE_DIRECTORY", path: "/workspace/d", size: undefined, mode: 493 }),
                    entry({ name: "l", type: "FILE_ENTRY_TYPE_SYMLINK", path: "/workspace/l", symlink_target: "/workspace/hello.txt" }),
                    { name: "odd", path: "/workspace/odd" },
                ],
            });
        const entries = await sb.files.list("/workspace", { depth: 2 });
        expect(entries.map((e) => e.type)).toEqual(["file", "directory", "symlink", "unspecified"]);
        expect(entries[0]).toEqual({
            name: "hello.txt",
            type: "file",
            path: "/workspace/hello.txt",
            size: 12,
            mode: 420,
            permissions: "-rw-r--r--",
            owner: "user",
            group: "user",
            modifiedTime: new Date("2026-03-25T12:00:00Z"),
            symlinkTarget: undefined,
        });
        expect(entries[1].size).toBe(0);
        expect(entries[2].symlinkTarget).toBe("/workspace/hello.txt");
        expect(entries[3].mode).toBe(0);
    });

    it("list returns [] for an empty directory", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/files/list`).query({ path: "/empty" }).reply(200, {});
        expect(await sb.files.list("/empty")).toEqual([]);
    });

    it("getInfo returns the entry and raises NotFoundError when missing", async () => {
        const sb = await sandbox();
        api()
            .get(`/v2/sandboxes/${ID}/files/info`)
            .query({ path: "/workspace/hello.txt" })
            .reply(200, { entry: entry({ size: "9007199254740991" }) });
        expect((await sb.files.getInfo("/workspace/hello.txt")).size).toBe(9007199254740991);
        api().get(`/v2/sandboxes/${ID}/files/info`).query({ path: "/nope" }).reply(404, { id: "not_found", message: "no such file" });
        await expect(sb.files.getInfo("/nope")).rejects.toBeInstanceOf(NotFoundError);
    });

    it("exists reads true, and {} as false", async () => {
        const sb = await sandbox();
        api().get(`/v2/sandboxes/${ID}/files/exists`).query({ path: "/a" }).reply(200, { exists: true });
        api().get(`/v2/sandboxes/${ID}/files/exists`).query({ path: "/b" }).reply(200, {});
        expect(await sb.files.exists("/a")).toBe(true);
        expect(await sb.files.exists("/b")).toBe(false);
    });

    it("makeDir reads created, and an omitted created as false", async () => {
        const sb = await sandbox();
        const dir = entry({ name: "out", type: "FILE_ENTRY_TYPE_DIRECTORY", path: "/workspace/out", size: "0", mode: 493 });
        api().post(`/v2/sandboxes/${ID}/files/make-directory`, { path: "/workspace/out" }).reply(200, { created: true, entry: dir });
        api().post(`/v2/sandboxes/${ID}/files/make-directory`, { path: "/workspace/out" }).reply(200, { entry: dir });
        const first = await sb.files.makeDir("/workspace/out");
        expect(first.created).toBe(true);
        expect(first.entry.type).toBe("directory");
        expect((await sb.files.makeDir("/workspace/out")).created).toBe(false);
    });

    it("move sends source and destination and returns the new entry", async () => {
        const sb = await sandbox();
        api()
            .post(`/v2/sandboxes/${ID}/files/move`, { source: "/workspace/old.txt", destination: "/workspace/new.txt" })
            .reply(200, { entry: entry({ name: "new.txt", path: "/workspace/new.txt" }) });
        const moved = await sb.files.move("/workspace/old.txt", "/workspace/new.txt");
        expect(moved.path).toBe("/workspace/new.txt");
    });

    it("remove posts the path", async () => {
        const sb = await sandbox();
        api().post(`/v2/sandboxes/${ID}/files/remove`, { path: "/workspace/old.txt" }).reply(200, {});
        await expect(sb.files.remove("/workspace/old.txt")).resolves.toBeUndefined();
        expect(nock.isDone()).toBe(true);
    });

    it("validates paths and options before sending", async () => {
        const sb = await sandbox();
        const f = sb.files;
        await expect(f.upload("", new Uint8Array())).rejects.toThrow(/files.upload: `path` is required/);
        await expect(f.download(" ", new Writable())).rejects.toThrow(/files.download: `path` is required/);
        await expect(f.list("")).rejects.toThrow(/path/);
        await expect(f.list("/a", { depth: -1 })).rejects.toThrow(/depth/);
        await expect(f.list("/a", { depth: 1.5 })).rejects.toThrow(/depth/);
        await expect(f.getInfo("")).rejects.toThrow(/path/);
        await expect(f.exists("")).rejects.toThrow(/path/);
        await expect(f.makeDir("")).rejects.toThrow(/path/);
        await expect(f.move("", "/b")).rejects.toThrow(/source/);
        await expect(f.move("/a", "")).rejects.toThrow(/destination/);
        await expect(f.remove("")).rejects.toThrow(SandboxError);
        await expect(f.list("/a", { recursive: true } as never)).rejects.toThrow(/unsupported option recursive/);
        await expect(f.upload("/a", new Uint8Array(), { mode: 1 } as never)).rejects.toThrow(/unsupported option mode/);
        await expect(f.download("/a", new Writable(), { mode: 1 } as never)).rejects.toThrow(/unsupported option mode/);
        expect(nock.pendingMocks()).toEqual([]);
    });
});
