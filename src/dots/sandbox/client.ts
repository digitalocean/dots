import type { TriggerHandle } from "../harnessRuntime/triggers.js";
import type { AgentSandbox } from "./agentSandbox.js";
import { regionUrl, type ClientOptions } from "./config.js";
import { SandboxError } from "./errors.js";
import {
    Sandbox,
    type AgentSandboxCreateOptions,
    type SandboxCreateOptions,
    type SandboxListOptions,
    type SandboxTriggerOptions,
    type SandboxPaginator,
} from "./sandbox.js";
import type { CronSchedule, WebhookSchedule, WebhookTriggerResult } from "./triggers.js";
import type { GetMetricsOptions, Metric } from "./metrics.js";
import { Snapshot, type SnapshotCreateOptions, type SnapshotListOptions } from "./snapshots.js";
import { Template, type Pages, type TemplateCreateOptions, type TemplateListOptions } from "./templates.js";
import type { SandboxInfo } from "./types.js";
import { Workspace, type WorkspaceCreateOptions, type WorkspaceListOptions } from "./workspaces.js";

/** Options of {@link SandboxClient}. */
export interface SandboxClientOptions extends ClientOptions {
    /**
     * The region every call through this client goes to, such as `ric1`. Sandboxes, snapshots, templates and
     * workspaces exist in one region, so use one client per region. Cannot be combined with `apiUrl`.
     */
    region?: string;
}

/**
 * Binds connection options once. Per-call options win.
 *
 * ```ts
 * const client = new SandboxClient({ region: "ric1" });
 * const sandbox = await client.Sandbox.create({ template: "coding-base" });
 * ```
 */
export class SandboxClient {
    readonly Sandbox: {
        create(opts?: SandboxCreateOptions): Promise<Sandbox>;
        create(opts: AgentSandboxCreateOptions): Promise<AgentSandbox>;
        trigger(opts: SandboxTriggerOptions & CronSchedule): Promise<TriggerHandle>;
        trigger(opts: SandboxTriggerOptions & WebhookSchedule): Promise<WebhookTriggerResult>;
        get(sandboxId: string, opts?: ClientOptions): Promise<Sandbox | AgentSandbox>;
        connect(sandboxId: string, opts?: ClientOptions): Promise<Sandbox | AgentSandbox>;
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

    /** The region the client was built with. */
    readonly region: string | undefined;

    constructor(options: SandboxClientOptions = {}) {
        const { region, ...opts } = options;
        if (region !== undefined) {
            if (opts.apiUrl !== undefined) throw new SandboxError("SandboxClient: pass `region` or `apiUrl`, not both");
            opts.apiUrl = regionUrl(region);
        }
        this.region = region;
        this.Sandbox = {
            create: ((o?: SandboxCreateOptions | AgentSandboxCreateOptions) =>
                Sandbox.create({ ...opts, ...o } as never)) as SandboxClient["Sandbox"]["create"],
            trigger: ((o: SandboxTriggerOptions & (CronSchedule | WebhookSchedule)) =>
                Sandbox.trigger({ ...opts, ...o } as never)) as SandboxClient["Sandbox"]["trigger"],
            get: (id, o) => Sandbox.get(id, { ...opts, ...o }),
            connect: (id, o) => Sandbox.connect(id, { ...opts, ...o }),
            list: ((o?: SandboxListOptions) =>
                Sandbox.list({ ...opts, ...o } as never)) as SandboxClient["Sandbox"]["list"],
            kill: (id, o) => Sandbox.kill(id, { ...opts, ...o }),
            pause: (id, o) => Sandbox.pause(id, { ...opts, ...o }),
            getMetrics: (id, o) => Sandbox.getMetrics(id, { ...opts, ...o }),
        };
        this.Template = {
            create: (o) => Template.create({ ...opts, ...o }),
            get: (id, o) => Template.get(id, { ...opts, ...o }),
            list: (o) => Template.list({ ...opts, ...o }),
            delete: (id, o) => Template.delete(id, { ...opts, ...o }),
        };
        this.Snapshot = {
            create: (id, o) => Snapshot.create(id, { ...opts, ...o }),
            get: (id, o) => Snapshot.get(id, { ...opts, ...o }),
            list: (o) => Snapshot.list({ ...opts, ...o }),
            delete: (id, o) => Snapshot.delete(id, { ...opts, ...o }),
        };
        this.Workspace = {
            create: (o) => Workspace.create({ ...opts, ...o }),
            get: (id, o) => Workspace.get(id, { ...opts, ...o }),
            list: (o) => Workspace.list({ ...opts, ...o }),
            delete: (id, o) => Workspace.delete(id, { ...opts, ...o }),
        };
    }
}
