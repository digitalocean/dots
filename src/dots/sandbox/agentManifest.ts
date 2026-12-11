/**
 * Maps an agent manifest (or `agent` options) onto the body of `POST /v2/sandboxes`: the `agent` object plus the
 * create fields (`template`, `size_slug`, `env_vars`, `network`, `workspace_id`, `ingress_ports`). A manifest key
 * with no home in that body raises {@link UnsupportedError}: nothing is dropped silently.
 */

import { parse as parseYaml } from "yaml";
import type { Manifest } from "../harnessRuntime/session.js";
import { SandboxError, UnsupportedError } from "./errors.js";
import { Secret } from "./spec.js";
import type { Egress } from "./spec.js";

/** The manifest keys that make up the create body's `agent` object. */
const AGENT_KEYS = ["harness", "model", "permissions", "secrets", "framework", "inputs", "runtime_config", "openai_session_id", "system_prompt", "skills", "tools"];
/** The manifest keys that are create fields, and the create option each one sets. */
const CREATE_KEYS: Record<string, string> = {
    template: "template",
    size_slug: "size",
    env_vars: "envVars",
    network: "network",
    workspace_id: "workspaceId",
    ingress_ports: "ingressPorts",
};
const MODEL_ENV = "HARNESS_INFERENCE_MODEL";

/** A manifest as an object. YAML text is parsed (JSON text is YAML too). */
export function manifestObject(manifest: Manifest): Record<string, unknown> {
    let value: unknown = manifest;
    if (typeof manifest === "string") {
        try {
            value = parseYaml(manifest);
        } catch (err) {
            throw new SandboxError(`Sandbox.create: the manifest is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
        }
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new SandboxError("Sandbox.create: the manifest must be a mapping");
    return value as Record<string, unknown>;
}

/** The create options a manifest sets, in the shape `Sandbox.create` takes. */
export interface ManifestCreate {
    agent: Record<string, unknown>;
    create: {
        template?: string;
        size?: string;
        envVars?: Record<string, string>;
        network?: Record<string, unknown>;
        allowInternetAccess?: boolean;
        workspaceId?: string;
        ingressPorts?: number[];
    };
}

const camel = (k: string): string => k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

/** Splits a manifest into the `agent` object and the create fields. Throws for a key that has no home. */
export function splitManifest(manifest: Record<string, unknown>): ManifestCreate {
    const agent: Record<string, unknown> = {};
    const create: Record<string, unknown> = {};
    let egress: unknown;
    let env: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(manifest)) {
        if (value === undefined) continue;
        if (AGENT_KEYS.includes(key)) agent[key] = value;
        else if (key in CREATE_KEYS) create[CREATE_KEYS[key]!] = value;
        else if (key === "env") env = value as Record<string, unknown>;
        else if (key === "egress") egress = value;
        else {
            throw new UnsupportedError(
                `Sandbox.create: the manifest key \`${key}\` has no equivalent in the sandbox create body, so it cannot be sent. Remove it from the manifest`,
            );
        }
    }
    if (env !== undefined) {
        if (create.envVars !== undefined) throw new SandboxError("Sandbox.create: the manifest has both `env` and `env_vars`");
        const { [MODEL_ENV]: model, ...rest } = env;
        if (model !== undefined) {
            if (agent.model !== undefined) throw new SandboxError(`Sandbox.create: the manifest sets \`model\` and \`env.${MODEL_ENV}\`: pass one`);
            agent.model = model;
        }
        if (Object.keys(rest).length) create.envVars = rest;
    }
    if (egress !== undefined) {
        if (create.network !== undefined) throw new SandboxError("Sandbox.create: the manifest has both `egress` and `network`");
        Object.assign(create, egressToCreate(egressFromManifest(egress), "Sandbox.create"));
    }
    if (create.network && typeof create.network === "object") create.network = camelKeys(create.network as Record<string, unknown>);
    return { agent, create: create as ManifestCreate["create"] };
}

function egressFromManifest(e: unknown): Egress {
    if (e && typeof e === "object" && !Array.isArray(e)) {
        const o = e as Record<string, unknown>;
        return { allowHosts: o.allow_hosts as string[] | undefined, allowIps: o.allow_ips as string[] | undefined };
    }
    return e as Egress;
}

function camelKeys(o: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [camel(k), v]));
}

/** @internal `egress` as the create fields it sets: `allowInternetAccess` and/or `network`. */
export function egressToCreate(e: Egress, where: string): { allowInternetAccess?: boolean; network?: { allowHosts?: string[]; allowIps?: string[] } } {
    const hosts = (list: unknown): string[] => {
        if (!Array.isArray(list) || list.some((h) => typeof h !== "string" || !h.trim())) throw new SandboxError(`${where}: egress hosts must be non-empty strings`);
        return list as string[];
    };
    if (e === "none") return { allowInternetAccess: false };
    if (e === "unrestricted") return { allowInternetAccess: true };
    if (Array.isArray(e)) return e.length ? { network: { allowHosts: hosts(e) } } : { allowInternetAccess: false };
    if (e && typeof e === "object") {
        if (e.allow !== undefined && e.allowHosts !== undefined) throw new SandboxError(`${where}: egress takes \`allow\` or \`allowHosts\`, not both`);
        const allowHosts = e.allowHosts ?? e.allow;
        if (allowHosts === undefined && e.allowIps === undefined) throw new SandboxError(`${where}: egress needs \`allowHosts\` or \`allowIps\``);
        return {
            network: {
                ...(allowHosts !== undefined ? { allowHosts: hosts(allowHosts) } : {}),
                ...(e.allowIps !== undefined ? { allowIps: hosts(e.allowIps) } : {}),
            },
        };
    }
    throw new SandboxError(`${where}: egress must be a host list, "none", "unrestricted" or { allowHosts, allowIps }`);
}

/** @internal Secrets as the agent's `secrets` map. A `Secret` with a `url` is bound to it; one bound to `hosts` is refused. */
export function secretsToAgent(secrets: Record<string, string | Secret>, where: string): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [name, s] of Object.entries(secrets)) {
        if (s instanceof Secret) {
            if (s.options.hosts?.length) {
                throw new UnsupportedError(`${where}: a secret bound to \`hosts\` (\`${name}\`) is not supported: bind it to a \`url\` instead`);
            }
            out[name] = { value: s.value, ...(s.options.url ? { url: s.options.url } : {}) };
        } else if (typeof s === "string") {
            out[name] = { value: s };
        } else {
            throw new SandboxError(`${where}: secret \`${name}\` must be a string or a Secret`);
        }
    }
    return out;
}

/** Keys whose value is a free-form map, kept as it is. */
const FREE_FORM = new Set(["secrets", "match", "runtime_config", "metadata", "defaults", "schema"]);

/**
 * The `agent` object (snake_case, as in a manifest) as the generated `Sandbox_agent` model. Known objects get
 * camelCase keys; free-form maps (`secrets`, `match`, ...) go in as additional data, which serializes as is.
 */
export function agentToModel(value: unknown, key?: string): unknown {
    if (Array.isArray(value)) return value.map((v) => agentToModel(v, key));
    if (value === null || typeof value !== "object") return value;
    if (key !== undefined && FREE_FORM.has(key)) return { additionalData: value };
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k === "default" ? "defaultEscaped" : camel(k), agentToModel(v, k)]),
    );
}
