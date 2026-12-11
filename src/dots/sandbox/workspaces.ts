/**
 * Persistent workspaces: `/v2/sandboxes/workspaces`.
 *
 * A workspace is a durable disk that outlives any one sandbox. Create one, pass its id as `workspaceId`
 * to `Sandbox.create`, and the data under `/workspace` is kept after the sandbox is deleted.
 *
 * ```ts
 * const ws = await Workspace.create({ sizeLimitGib: 1, name: "my-data" });
 * const sandbox = await Sandbox.create({ workspaceId: ws.workspaceId });
 * await sandbox.kill();
 * await ws.waitUntilAvailable();
 * for await (const w of Workspace.list({ state: "WORKSPACE_STATE_AVAILABLE" })) console.log(w.name);
 * await ws.delete();
 * ```
 */

import type { Workspace2 as WorkspaceModel, Workspace_state2 } from "../models/index.js";
import { randomUUID } from "node:crypto";
import { connect, idempotencyHeaders, rejectUnknownOptions, type ClientOptions, type Connection } from "./config.js";
import { call, NotFoundError, required, SandboxError, SandboxTimeoutError } from "./errors.js";
import { Pages } from "./pages.js";

/** The state of a workspace. */
export type WorkspaceState = Workspace_state2;

/** A workspace record as the API last returned it. */
export interface WorkspaceInfo {
    workspaceId: string;
    /** The name given at creation, if any. */
    name?: string;
    /** The size limit in GiB. */
    sizeLimitGib: number;
    state: WorkspaceState;
    /** The sandbox the workspace is attached to. Unset when it is not attached. */
    attachedSandboxId?: string;
    /** The last time the workspace data was saved. */
    lastSavedAt?: Date;
    createdAt?: Date;
}

export interface WorkspaceCreateOptions extends ClientOptions {
    /** The size limit in GiB: a whole number from 1 to 100. */
    sizeLimitGib: number;
    /** An optional label. */
    name?: string;
    /**
     * Makes a retried call safe: within 24 hours the same key and options return the first result, and the same
     * key with different options fails with an `InvalidRequestError` (422). Up to 255 printable ASCII characters.
     * Defaults to a new random UUID per call, sent again on every retry of that call.
     */
    idempotencyKey?: string;
}

export interface WorkspaceListOptions extends ClientOptions {
    /** Return only workspaces in this state. */
    state?: WorkspaceState;
    /** Page size. */
    pageSize?: number;
    /** Resume after the `nextToken` of an earlier page. */
    nextToken?: string;
}

export interface WorkspaceWaitOptions {
    /** Defaults to 5 minutes. */
    timeoutMs?: number;
    /** Defaults to 2 s. */
    pollIntervalMs?: number;
}

const CREATE_KEYS = ["sizeLimitGib", "name", "idempotencyKey"];
const LIST_KEYS = ["state", "pageSize", "nextToken"];

export function toWorkspaceInfo(m: WorkspaceModel | null | undefined): WorkspaceInfo {
    if (!m?.workspaceId) throw new SandboxError("the API response did not include the workspace");
    return {
        workspaceId: m.workspaceId,
        name: m.name || undefined,
        sizeLimitGib: m.sizeLimitGib ?? 0,
        state: m.state ?? "WORKSPACE_STATE_UNSPECIFIED",
        attachedSandboxId: m.attachedSandboxId || undefined,
        lastSavedAt: m.lastSavedAt ?? undefined,
        createdAt: m.createdAt ?? undefined,
    };
}

export class Workspace {
    /** The record as last returned by the API. Call {@link refresh} to update it. */
    info: WorkspaceInfo;

    private constructor(
        private readonly conn: Connection,
        info: WorkspaceInfo,
    ) {
        this.info = info;
    }

    get workspaceId(): string {
        return this.info.workspaceId;
    }
    get name(): string | undefined {
        return this.info.name;
    }
    get sizeLimitGib(): number {
        return this.info.sizeLimitGib;
    }
    get state(): WorkspaceState {
        return this.info.state;
    }
    get attachedSandboxId(): string | undefined {
        return this.info.attachedSandboxId;
    }

    /** Creates a workspace. Pass its id as `workspaceId` to `Sandbox.create` to use it. */
    static async create(opts: WorkspaceCreateOptions): Promise<Workspace> {
        rejectUnknownOptions(opts, CREATE_KEYS, "Workspace.create");
        const size = opts.sizeLimitGib;
        if (!Number.isInteger(size) || size < 1 || size > 100) {
            throw new SandboxError("Workspace.create: `sizeLimitGib` must be a whole number from 1 to 100");
        }
        const conn = connect(opts);
        const headers = idempotencyHeaders(opts.idempotencyKey ?? randomUUID());
        const res = await call(() => conn.client.v2.sandboxes.workspaces.post({ name: opts.name, sizeLimitGib: size }, { headers }));
        return new Workspace(conn, toWorkspaceInfo(res?.workspace));
    }

    /** Fetches a workspace by id. */
    static async get(workspaceId: string, opts: ClientOptions = {}): Promise<Workspace> {
        const conn = connect(opts);
        return new Workspace(conn, await fetchWorkspace(conn, workspaceId));
    }

    /** Lists your team's workspaces. Pass `state` to list only those in one state. */
    static list(opts: WorkspaceListOptions = {}): Pages<Workspace> {
        rejectUnknownOptions(opts, LIST_KEYS, "Workspace.list");
        const conn = connect(opts);
        return new Pages<Workspace>(async (token) => {
            const res = await call(() =>
                conn.client.v2.sandboxes.workspaces.get({
                    queryParameters: { state: opts.state, pageSize: opts.pageSize, pageToken: token },
                }),
            );
            return {
                items: (res?.workspaces ?? []).map((m) => new Workspace(conn, toWorkspaceInfo(m))),
                next: res?.nextPageToken,
            };
        }, opts.nextToken);
    }

    /** Deletes a workspace by id. Resolves `false` when it does not exist. Raises `ConflictError` while it is attached. */
    static async delete(workspaceId: string, opts: ClientOptions = {}): Promise<boolean> {
        return deleteWorkspace(connect(opts), workspaceId);
    }

    /** Reads the workspace again. */
    async refresh(): Promise<WorkspaceInfo> {
        this.info = await fetchWorkspace(this.conn, this.workspaceId);
        return this.info;
    }

    /** Deletes the workspace and its data. Resolves `false` when it is already gone. Raises `ConflictError` while it is attached. */
    async delete(): Promise<boolean> {
        return deleteWorkspace(this.conn, this.workspaceId);
    }

    /**
     * Reads the workspace, then polls until it is `AVAILABLE`. A workspace is `RELEASING` for a moment after its sandbox goes
     * away: wait before you reuse or delete it. Raises if it failed or the wait runs out.
     */
    async waitUntilAvailable(opts: WorkspaceWaitOptions = {}): Promise<this> {
        const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
        // Read first: a state held from before the sandbox went away is stale.
        await this.refresh();
        for (;;) {
            if (this.state === "WORKSPACE_STATE_AVAILABLE") return this;
            if (this.state === "WORKSPACE_STATE_FAILED") throw new SandboxError(`workspace ${this.workspaceId} failed`);
            if (Date.now() >= deadline) {
                throw new SandboxTimeoutError(
                    `workspace ${this.workspaceId} was not available in time (last state ${this.state})`,
                );
            }
            await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 2_000));
            await this.refresh();
        }
    }
}

async function fetchWorkspace(conn: Connection, workspaceId: string): Promise<WorkspaceInfo> {
    if (!workspaceId?.trim()) throw new SandboxError("`workspaceId` is required");
    const res = await call(() => conn.client.v2.sandboxes.workspaces.byWorkspace_id(workspaceId).get());
    return toWorkspaceInfo(required(res, "the workspace").workspace);
}

async function deleteWorkspace(conn: Connection, workspaceId: string): Promise<boolean> {
    if (!workspaceId?.trim()) throw new SandboxError("`workspaceId` is required");
    try {
        await call(() => conn.client.v2.sandboxes.workspaces.byWorkspace_id(workspaceId).delete());
        return true;
    } catch (err) {
        if (err instanceof NotFoundError) return false;
        throw err;
    }
}
