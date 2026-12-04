import type { ClientOptions } from "./config.js";
import {
    Sandbox,
    type SandboxCreateOptions,
    type SandboxListOptions,
    type SandboxPaginator,
} from "./sandbox.js";
import type { GetMetricsOptions, Metric } from "./metrics.js";
import { Snapshot, type SnapshotCreateOptions, type SnapshotListOptions } from "./snapshots.js";
import { Template, type Pages, type TemplateCreateOptions, type TemplateListOptions } from "./templates.js";
import type { SandboxInfo } from "./types.js";
import { Workspace, type WorkspaceCreateOptions, type WorkspaceListOptions } from "./workspaces.js";

/**
 * Binds connection options once. Per-call options win.
 *
 * ```ts
 * const client = new SandboxClient({ token: process.env.DIGITALOCEAN_ACCESS_TOKEN });
 * const sandbox = await client.Sandbox.create({ template: "coding-base" });
 * ```
 */
export class SandboxClient {
    readonly Sandbox: {
        create(opts?: SandboxCreateOptions): Promise<Sandbox>;
        get(sandboxId: string, opts?: ClientOptions): Promise<Sandbox>;
        connect(sandboxId: string, opts?: ClientOptions): Promise<Sandbox>;
        list(opts?: SandboxListOptions): SandboxPaginator;
        kill(sandboxId: string, opts?: ClientOptions): Promise<boolean>;
        pause(sandboxId: string, opts?: ClientOptions): Promise<SandboxInfo>;
        getMetrics(sandboxId: string, opts: GetMetricsOptions & ClientOptions): Promise<Metric[]>;
    };

    readonly Template: {
        create(opts: TemplateCreateOptions): Promise<Template>;
        get(templateId: string, opts?: ClientOptions): Promise<Template>;
        list(opts?: TemplateListOptions): Pages<Template>;
        delete(templateId: string, opts?: ClientOptions): Promise<boolean>;
    };

    readonly Snapshot: {
        create(sandboxId: string, opts?: SnapshotCreateOptions & ClientOptions): Promise<Snapshot>;
        get(snapshotId: string, opts?: ClientOptions): Promise<Snapshot>;
        list(opts?: SnapshotListOptions): Pages<Snapshot>;
        delete(snapshotId: string, opts?: ClientOptions): Promise<boolean>;
    };

    readonly Workspace: {
        create(opts: WorkspaceCreateOptions): Promise<Workspace>;
        get(workspaceId: string, opts?: ClientOptions): Promise<Workspace>;
        list(opts?: WorkspaceListOptions): Pages<Workspace>;
        delete(workspaceId: string, opts?: ClientOptions): Promise<boolean>;
    };

    constructor(opts: ClientOptions = {}) {
        this.Sandbox = {
            create: (o) => Sandbox.create(bind(opts, o)),
            get: (id, o) => Sandbox.get(id, bind(opts, o)),
            connect: (id, o) => Sandbox.connect(id, bind(opts, o)),
            list: (o) => Sandbox.list(bind(opts, o)),
            kill: (id, o) => Sandbox.kill(id, bind(opts, o)),
            pause: (id, o) => Sandbox.pause(id, bind(opts, o)),
            getMetrics: (id, o) => Sandbox.getMetrics(id, bind(opts, o)),
        };
        this.Template = {
            create: (o) => Template.create(bind(opts, o)),
            get: (id, o) => Template.get(id, bind(opts, o)),
            list: (o) => Template.list(bind(opts, o)),
            delete: (id, o) => Template.delete(id, bind(opts, o)),
        };
        this.Snapshot = {
            create: (id, o) => Snapshot.create(id, bind(opts, o)),
            get: (id, o) => Snapshot.get(id, bind(opts, o)),
            list: (o) => Snapshot.list(bind(opts, o)),
            delete: (id, o) => Snapshot.delete(id, bind(opts, o)),
        };
        this.Workspace = {
            create: (o) => Workspace.create(bind(opts, o)),
            get: (id, o) => Workspace.get(id, bind(opts, o)),
            list: (o) => Workspace.list(bind(opts, o)),
            delete: (id, o) => Workspace.delete(id, bind(opts, o)),
        };
    }
}

/** The bound options with the per-call ones on top. A per-call `undefined` keeps the bound value. */
function bind<T extends object>(bound: ClientOptions, perCall: T | undefined): T {
    const out: Record<string, unknown> = { ...bound };
    for (const [key, value] of Object.entries(perCall ?? {})) if (value !== undefined) out[key] = value;
    return out as T;
}
