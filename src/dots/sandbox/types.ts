import type { Sandbox as SandboxModel, Sandbox_agent, Sandbox_state } from "../models/index.js";

/** The state of a sandbox. */
export type SandboxState = Sandbox_state;

/** One permission rule of an agent. */
export interface SandboxAgentPermissionRule {
    tool: string;
    action: string;
    match?: Record<string, string>;
    /** `strict` or `best-effort`. */
    enforcement?: string;
}

/** An agent skill, as the API returns it. */
export interface SandboxAgentSkill {
    name: string;
    description?: string;
    instructions?: string;
    license?: string;
    metadata?: Record<string, string>;
    allowedTools?: string[];
}

/** An MCP tool server or catalog ref of an agent. `auth.secret` names a secret; its value is never returned. */
export interface SandboxAgentTool {
    name: string;
    url?: string;
    tools?: string[];
    preloadTools?: string[];
    auth?: { header?: string; secret?: string };
}

/**
 * The managed coding agent of a sandbox, as `GET /v2/sandboxes` returns it. Read-only. The API never returns the
 * agent's `secrets` or `runtime_config`, so neither is here.
 */
export interface SandboxAgentInfo {
    /** `claude-code`, `opencode`, `codex`, and so on. */
    harness: string;
    model?: string;
    permissions?: { default?: string; rules: SandboxAgentPermissionRule[] };
    framework?: { repo?: string; repoSha?: string; subdir?: string; object?: string };
    inputs?: { promptKey?: string; defaults?: Record<string, unknown>; schema?: Record<string, unknown> };
    openaiSessionId?: string;
    systemPrompt?: string;
    skills?: SandboxAgentSkill[];
    tools?: SandboxAgentTool[];
}

/** A sandbox record as the API last returned it. */
export interface SandboxInfo {
    sandboxId: string;
    template: string;
    state: SandboxState;
    sizeSlug?: string;
    createdAt?: Date;
    /** The snapshot the sandbox was started from, if any. */
    restoredFromSnapshotId?: string;
    /** The persistent workspace attached to the sandbox, if any. */
    workspaceId?: string;
    /** The managed agent, when the sandbox was created with one. Absent for a bare sandbox. Never holds secrets. */
    agent?: SandboxAgentInfo;
    /** Optional lifetime of the sandbox in seconds before it is deleted. */
    maxTimeoutSeconds?: number;
    /** When the sandbox will be deleted, running or paused. */
    expiresAt?: Date;
}

import { SandboxError } from "./errors.js";

export function toInfo(model: SandboxModel | null | undefined): SandboxInfo {
    if (!model?.sandboxId) throw new SandboxError("the API response did not include the sandbox");
    return {
        sandboxId: model.sandboxId,
        template: model.template ?? "",
        state: model.state ?? "SANDBOX_STATE_UNSPECIFIED",
        sizeSlug: model.sizeSlug ?? undefined,
        createdAt: model.createdAt ?? undefined,
        restoredFromSnapshotId: model.restoredFromSnapshotId ?? undefined,
        workspaceId: model.workspaceId ?? undefined,
        agent: model.agent ? toAgentInfo(model.agent) : undefined,
        maxTimeoutSeconds: model.maxTimeoutSeconds ?? undefined,
        expiresAt: model.expiresAt ?? undefined,
    };
}

const clean = <T>(v: T | null | undefined): T | undefined => v ?? undefined;
const dict = (v: { additionalData?: Record<string, unknown> } | null | undefined): Record<string, unknown> | undefined =>
    v ? { ...(v.additionalData ?? {}) } : undefined;

function toAgentInfo(a: Sandbox_agent): SandboxAgentInfo {
    return {
        harness: a.harness ?? "",
        model: clean(a.model),
        permissions: a.permissions
            ? {
                  default: clean(a.permissions.defaultEscaped),
                  rules: (a.permissions.rules ?? []).map((r) => ({
                      tool: r.tool ?? "",
                      action: r.action ?? "",
                      match: r.match ? ({ ...(r.match.additionalData ?? {}) } as Record<string, string>) : undefined,
                      enforcement: clean(r.enforcement),
                  })),
              }
            : undefined,
        framework: a.framework
            ? { repo: clean(a.framework.repo), repoSha: clean(a.framework.repoSha), subdir: clean(a.framework.subdir), object: clean(a.framework.object) }
            : undefined,
        inputs: a.inputs
            ? { promptKey: clean(a.inputs.promptKey), defaults: dict(a.inputs.defaults), schema: dict(a.inputs.schema) }
            : undefined,
        openaiSessionId: clean(a.openaiSessionId),
        systemPrompt: clean(a.systemPrompt),
        skills: a.skills?.map((k) => ({
            name: k.name ?? "",
            description: clean(k.description),
            instructions: clean(k.instructions),
            license: clean(k.license),
            metadata: k.metadata ? ({ ...(k.metadata.additionalData ?? {}) } as Record<string, string>) : undefined,
            allowedTools: clean(k.allowedTools),
        })),
        tools: a.tools?.map((t) => ({
            name: t.name ?? "",
            url: clean(t.url),
            tools: clean(t.tools),
            preloadTools: clean(t.preloadTools),
            auth: t.auth ? { header: clean(t.auth.header), secret: clean(t.auth.secret) } : undefined,
        })),
    };
}
