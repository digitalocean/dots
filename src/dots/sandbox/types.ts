import type { Sandbox as SandboxModel, Sandbox_state } from "../models/index.js";

/** The state of a sandbox. */
export type SandboxState = Sandbox_state;

/** A sandbox record as the API last returned it. */
export interface SandboxInfo {
    sandboxId: string;
    template: string;
    state: SandboxState;
    /** The name given at create, unique in your team among live sandboxes. */
    name?: string;
    /** The key-value labels given at create. Empty when there are none. */
    labels: Record<string, string>;
    sizeSlug?: string;
    createdAt?: Date;
    /** The snapshot the sandbox was started from, if any. */
    restoredFromSnapshotId?: string;
    /** The persistent workspace attached to the sandbox, if any. */
    workspaceId?: string;
}

import { SandboxError } from "./errors.js";

export function toInfo(model: SandboxModel | null | undefined): SandboxInfo {
    if (!model?.sandboxId) throw new SandboxError("the API response did not include the sandbox");
    return {
        sandboxId: model.sandboxId,
        template: model.template ?? "",
        state: model.state ?? "SANDBOX_STATE_UNSPECIFIED",
        ...nameAndLabels(model),
        sizeSlug: model.sizeSlug ?? undefined,
        createdAt: model.createdAt ?? undefined,
        restoredFromSnapshotId: model.restoredFromSnapshotId ?? undefined,
        workspaceId: model.workspaceId ?? undefined,
    };
}

/**
 * Reads `name` and `labels` from a generated sandbox model. The generated models do not declare them yet, so
 * Kiota keeps them as raw JSON in `additionalData`; a regenerated model that declares them is read too.
 */
export function nameAndLabels(model: object | null | undefined): { name?: string; labels: Record<string, string> } {
    const m = (model ?? {}) as {
        name?: string | null;
        labels?: { additionalData?: Record<string, unknown> } | Record<string, unknown> | null;
        additionalData?: Record<string, unknown>;
    };
    const extra = m.additionalData ?? {};
    const name = m.name ?? extra.name;
    const rawLabels = (m.labels ?? extra.labels) as Record<string, unknown> | null | undefined;
    const source = (rawLabels && "additionalData" in rawLabels ? rawLabels.additionalData : rawLabels) as Record<string, unknown> | undefined;
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(source ?? {})) {
        if (typeof v === "string") labels[k] = v;
    }
    return { name: typeof name === "string" && name ? name : undefined, labels };
}
