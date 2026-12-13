/**
 * 网络诊断聚合（纯逻辑：不 import React / DOM）。
 *
 * 设置页「网络诊断」用的就是这一份：把 core/net/metrics 的环形样本压成
 * 一屏能看懂的数字，并生成可复制的文本（用户在慢的时候截图/粘贴给我们）。
 * 只读快照，不参与任何请求或缓存逻辑。
 */
import type { EndpointKind } from "./endpoints";
import type { NetMetric } from "./metrics";

/** 单条线路的聚合（延迟只算成功样本：失败样本的 ms 通常是超时预算本身） */
export interface HostDiag {
  host: string;
  count: number;
  success: number;
  failure: number;
  /** 0~1；count 为 0 时是 0 */
  okRate: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  lastErr: string;
  lastTs: number;
}

export interface KindDiag {
  kind: EndpointKind;
  count: number;
  failure: number;
}

export interface DiagSummary {
  total: number;
  success: number;
  failure: number;
  /** via === "hedge" 的样本数（主线路没按时回包、备份顶上） */
  hedge: number;
  /** 以下延迟只统计成功样本 */
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  hosts: HostDiag[];
  byKind: KindDiag[];
  /** 成功样本里最慢的 5 条（ms 降序） */
  slowest: NetMetric[];
  /** 最近 5 条失败（新的在前） */
  errors: NetMetric[];
  firstTs: number;
  lastTs: number;
}

/** 线性插值分位数（空数组返回 0；单样本直接返回它） */
export function percentileOf(sortedAsc: number[], p: number): number {
  const n = sortedAsc.length;
  if (n === 0) return 0;
  if (n === 1) return sortedAsc[0];
  const idx = (n - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return Math.round(sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo));
}

/** 把样本压成诊断摘要（样本顺序不影响结果） */
export function summarizeNetMetrics(samples: NetMetric[]): DiagSummary {
  const total = samples.length;
  const latencies: number[] = [];
  const hostMap = new Map<string, { count: number; success: number; failure: number; lat: number[]; lastErr: string; lastTs: number }>();
  const kindMap = new Map<EndpointKind, { count: number; failure: number }>();
  let success = 0;
  let failure = 0;
  let hedge = 0;
  let firstTs = 0;
  let lastTs = 0;
  for (const s of samples) {
    if (!firstTs || s.ts < firstTs) firstTs = s.ts;
    if (s.ts > lastTs) lastTs = s.ts;
    if (s.via === "hedge") hedge += 1;
    if (s.ok) {
      success += 1;
      if (Number.isFinite(s.ms) && s.ms >= 0) latencies.push(s.ms);
    } else {
      failure += 1;
    }
    let h = hostMap.get(s.host);
    if (!h) { h = { count: 0, success: 0, failure: 0, lat: [], lastErr: "", lastTs: 0 }; hostMap.set(s.host, h); }
    h.count += 1;
    if (s.ts >= h.lastTs) { h.lastTs = s.ts; if (!s.ok && s.err) h.lastErr = s.err; }
    if (s.ok) { h.success += 1; if (Number.isFinite(s.ms) && s.ms >= 0) h.lat.push(s.ms); } else h.failure += 1;
    let k = kindMap.get(s.kind);
    if (!k) { k = { count: 0, failure: 0 }; kindMap.set(s.kind, k); }
    k.count += 1;
    if (!s.ok) k.failure += 1;
  }
  const sortedLat = [...latencies].sort((a, b) => a - b);
  const hosts: HostDiag[] = [...hostMap.entries()].map(([host, h]) => {
    const lat = [...h.lat].sort((a, b) => a - b);
    return {
      host,
      count: h.count,
      success: h.success,
      failure: h.failure,
      okRate: h.count === 0 ? 0 : h.success / h.count,
      avgMs: lat.length === 0 ? 0 : Math.round(lat.reduce((a, b) => a + b, 0) / lat.length),
      p50Ms: percentileOf(lat, 0.5),
      p90Ms: percentileOf(lat, 0.9),
      lastErr: h.lastErr,
      lastTs: h.lastTs
    };
  }).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
  const byKind: KindDiag[] = [...kindMap.entries()]
    .map(([kind, k]) => ({ kind, count: k.count, failure: k.failure }))
    .sort((a, b) => b.count - a.count);
  const slowest = samples.filter((s) => s.ok).slice().sort((a, b) => b.ms - a.ms).slice(0, 5);
  const errors = samples.filter((s) => !s.ok).slice(-5).reverse();
  return {
    total,
    success,
    failure,
    hedge,
    avgMs: latencies.length === 0 ? 0 : Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    p50Ms: percentileOf(sortedLat, 0.5),
    p90Ms: percentileOf(sortedLat, 0.9),
    hosts,
    byKind,
    slowest,
    errors,
    firstTs,
    lastTs
  };
}

function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

export interface DiagContext {
  apiBase: string;
  online: boolean;
  /** navigator.connection.effectiveType（老内核可能没有） */
  effectiveType?: string;
  version: string;
  protocol: string;
  /** 生成文本的时刻，默认 Date.now() */
  now?: number;
}

/** 生成可粘贴的诊断文本（用户贴给我们，比截图更准） */
export function formatDiagText(s: DiagSummary, ctx: DiagContext): string {
  const host = String(ctx.apiBase || "").replace(/^https?:\/\//, "").replace(/\/$/, "") || "(未初始化)";
  const net = (ctx.online ? "在线" : "离线") + (ctx.effectiveType ? "/" + ctx.effectiveType : "");
  const span = s.firstTs && s.lastTs ? Math.max(1, Math.round((s.lastTs - s.firstTs) / 1000)) + "s" : "-";
  const lines: string[] = [];
  lines.push("JM 网络诊断 · " + clock(ctx.now ?? Date.now()));
  lines.push("客户端 " + ctx.version + "（协议 " + ctx.protocol + "）· 当前线路 " + host + " · 网络 " + net);
  lines.push("样本 " + s.total + " 条（跨度 " + span + "）：成功 " + s.success + " / 失败 " + s.failure + " / hedge " + s.hedge);
  lines.push("延迟（成功）：avg " + s.avgMs + "ms · p50 " + s.p50Ms + "ms · p90 " + s.p90Ms + "ms");
  if (s.byKind.length > 0) lines.push("按类型：" + s.byKind.map((k) => k.kind + " " + k.count + (k.failure ? "(失败" + k.failure + ")" : "")).join(" · "));
  if (s.hosts.length > 0) {
    lines.push("按线路：");
    for (const h of s.hosts) {
      lines.push("  " + h.host + "  " + h.count + "次  ok " + Math.round(h.okRate * 100) + "%  avg " + h.avgMs + "  p50 " + h.p50Ms + "  p90 " + h.p90Ms + (h.lastErr ? "  最近错误: " + h.lastErr.slice(0, 60) : ""));
    }
  }
  if (s.slowest.length > 0) {
    lines.push("最慢 " + s.slowest.length + " 条：");
    for (const m of s.slowest) lines.push("  " + Math.round(m.ms) + "ms " + m.kind + " " + m.host + " " + clock(m.ts) + (m.via === "hedge" ? " (hedge)" : ""));
  }
  if (s.errors.length > 0) {
    lines.push("最近失败：");
    for (const m of s.errors) lines.push("  " + clock(m.ts) + " " + m.kind + " " + m.host + " " + String(m.err || "").slice(0, 80));
  }
  return lines.join("\n");
}
