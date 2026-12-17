/** Assemble E2B-shaped sandbox metrics from Insights PromQL. */

import type { DigitalOceanClient } from "../digitalOceanClient.js";
import { call, SandboxError } from "./errors.js";

/** Insights cell GetMetrics queries. Guest hostmetrics for this fleet live in mem1. */
export const DEFAULT_INSIGHTS_REGION = "mem1";

/**
 * Preview sandbox hosts (and other non-Insights edges) answer HTML for
 * `/v2/insights/*`. Rewrite that into a concrete next step.
 */
export const INSIGHTS_UNAVAILABLE =
    "host metrics require the Insights API on https://api.digitalocean.com " +
    "(token scopes insights:read or monitoring:read); " +
    "this API URL returned a non-JSON Insights response";

/** One E2B-shaped sandbox metrics sample. */
export interface Metric {
    timestampUnix: number;
    timestamp: Date;
    cpuCount: number;
    cpuUsedPct: number;
    memUsed: number;
    memTotal: number;
    memCache: number;
    diskUsed: number;
    diskTotal: number;
}

export interface GetMetricsOptions {
    start: Date;
    end: Date;
    /** PromQL step in seconds. Defaults to 30. */
    step?: number;
}

const METRICS = [
    ["cpu_count", "do.mars.system.cpu.logical.count"],
    ["cpu_util", "do.mars.system.cpu.utilization"],
    ["mem_usage", "do.mars.system.memory.usage"],
    ["mem_util", "do.mars.system.memory.utilization"],
    ["fs_usage", "do.mars.system.filesystem.usage"],
] as const;

export async function getMetrics(
    client: DigitalOceanClient,
    sandboxId: string,
    opts: GetMetricsOptions,
): Promise<Metric[]> {
    if (!opts.start || !opts.end) {
        throw new SandboxError("Sandbox.getMetrics: `start` and `end` are required");
    }
    if (opts.end.getTime() <= opts.start.getTime()) {
        throw new SandboxError("Sandbox.getMetrics: `end` must be after `start`");
    }
    if (!sandboxId) {
        throw new SandboxError("Sandbox.getMetrics: sandbox id is required");
    }
    const step = Math.max(1, Math.round(opts.step ?? 30));
    const start = String(Math.floor(opts.start.getTime() / 1000));
    const end = String(Math.floor(opts.end.getTime() / 1000));

    const entries = await Promise.all(
        METRICS.map(async ([key, name]) => {
            const query = `{__name__="${name}",sandbox_id="${sandboxId}"}`;
            try {
                const body = await call(() =>
                    client.v2.insights.query
                        .byRegion(DEFAULT_INSIGHTS_REGION)
                        .prom.api.v1.query_range.get({
                            queryParameters: { query, start, end, step: `${step}s` },
                        }),
                );
                return [key, body as PromBody | undefined] as const;
            } catch (err) {
                throw insightsError(err);
            }
        }),
    );
    return assemble(Object.fromEntries(entries));
}

function insightsError(err: unknown): unknown {
    if (!(err instanceof SandboxError)) return err;
    const text = err.message.toLowerCase();
    if (
        text.includes("text/html") ||
        text.includes("non-json") ||
        text.includes("unexpected") ||
        (text.includes("json") && text.includes("decode")) ||
        text.includes("does not have a factory registered")
    ) {
        return new SandboxError(INSIGHTS_UNAVAILABLE, err.status, err.code, err.requestId, err.retryAfter);
    }
    return err;
}

type PromBody = {
    data?: {
        result?: Array<{
            metric?: Record<string, string> | null;
            values?: Array<[number | string, string]> | null;
        }> | null;
    } | null;
};

export function assemble(results: Record<string, PromBody | undefined>): Metric[] {
    const byTs = new Map<number, Metric>();
    const ensure = (ts: number): Metric => {
        let m = byTs.get(ts);
        if (!m) {
            m = {
                timestampUnix: ts,
                timestamp: new Date(ts * 1000),
                cpuCount: 0,
                cpuUsedPct: 0,
                memUsed: 0,
                memTotal: 0,
                memCache: 0,
                diskUsed: 0,
                diskTotal: 0,
            };
            byTs.set(ts, m);
        }
        return m;
    };

    for (const [, ts, value] of samples(results.cpu_count)) {
        const m = ensure(ts);
        if (!m.cpuCount) m.cpuCount = Math.round(value);
    }

    const cpu = new Map<number, { idleSum: number; idleN: number; allSum: number; allN: number; hasState: boolean }>();
    for (const [metric, ts, value] of samples(results.cpu_util)) {
        const acc = cpu.get(ts) ?? { idleSum: 0, idleN: 0, allSum: 0, allN: 0, hasState: false };
        const state = label(metric, "system_state", "state");
        if (state) {
            acc.hasState = true;
            if (state === "idle") {
                acc.idleSum += value;
                acc.idleN++;
            }
        }
        acc.allSum += value;
        acc.allN++;
        cpu.set(ts, acc);
    }
    for (const [ts, acc] of cpu) {
        const m = ensure(ts);
        if (acc.hasState && acc.idleN > 0) m.cpuUsedPct = clamp((1 - acc.idleSum / acc.idleN) * 100);
        else if (acc.allN > 0) m.cpuUsedPct = clamp((acc.allSum / acc.allN) * 100);
    }

    const mem = new Map<number, { used: number; cached: number; total: number; hasState: boolean; any: number }>();
    for (const [metric, ts, value] of samples(results.mem_usage)) {
        const acc = mem.get(ts) ?? { used: 0, cached: 0, total: 0, hasState: false, any: 0 };
        const state = label(metric, "system_state", "state");
        if (state) {
            acc.hasState = true;
            acc.total += value;
            if (state === "used") acc.used = value;
            else if (state === "cached" || state === "buff_cache" || state === "slab_reclaimable") acc.cached += value;
        } else {
            acc.any = value;
        }
        mem.set(ts, acc);
    }
    const memUtil = new Map<number, number>();
    for (const [metric, ts, value] of samples(results.mem_util)) {
        const state = label(metric, "system_state", "state");
        if (!state || state === "used") memUtil.set(ts, value);
    }
    for (const [ts, acc] of mem) {
        const m = ensure(ts);
        if (acc.hasState) {
            m.memUsed = Math.round(acc.used);
            m.memCache = Math.round(acc.cached);
            m.memTotal = Math.round(acc.total);
        } else {
            m.memUsed = Math.round(acc.any);
            const u = memUtil.get(ts);
            if (u && u > 0) m.memTotal = Math.round(acc.any / u);
        }
    }

    const rootDisk = new Map<number, { used: number; free: number }>();
    const otherDisk = new Map<number, { used: number; free: number }>();
    for (const [metric, ts, value] of samples(results.fs_usage)) {
        const mount = label(metric, "filesystem_mountpoint", "mountpoint");
        const state = label(metric, "system_state", "state");
        const dest = mount === "/" || mount === "" ? rootDisk : otherDisk;
        const acc = dest.get(ts) ?? { used: 0, free: 0 };
        if (state === "used") acc.used = value;
        else if (state === "free") acc.free = value;
        else if (!state && !acc.used) acc.used = value;
        dest.set(ts, acc);
    }
    const applyDisk = (src: Map<number, { used: number; free: number }>) => {
        for (const [ts, acc] of src) {
            const m = ensure(ts);
            if (m.diskUsed || m.diskTotal) continue;
            m.diskUsed = Math.round(acc.used);
            if (acc.used + acc.free > 0) m.diskTotal = Math.round(acc.used + acc.free);
        }
    };
    applyDisk(rootDisk);
    applyDisk(otherDisk);

    return [...byTs.values()].sort((a, b) => a.timestampUnix - b.timestampUnix);
}

function* samples(body: PromBody | undefined): Generator<[Record<string, string>, number, number]> {
    for (const series of body?.data?.result ?? []) {
        const metric = series.metric ?? {};
        for (const pair of series.values ?? []) {
            if (!Array.isArray(pair) || pair.length !== 2) continue;
            const ts = Math.round(Number(pair[0]));
            const value = Number(pair[1]);
            if (!Number.isFinite(ts) || !Number.isFinite(value)) continue;
            yield [metric, ts, value];
        }
    }
}

function label(metric: Record<string, string>, ...keys: string[]): string {
    for (const key of keys) {
        if (metric[key]) return metric[key];
    }
    return "";
}

function clamp(v: number): number {
    return Math.max(0, Math.min(100, v));
}
