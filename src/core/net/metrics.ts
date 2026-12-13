/**
 * 网络请求指标：环形缓冲 + 只读调试口。
 *
 * 目的：网络层的"为什么这次慢/为什么切了线路"在真机上很难复现，留一只能现场翻的最近 200 条样本，
 * 并通过 window.__jmNet（只读）给 e2e 驱动和排障用；不占持久化空间，不参与业务逻辑。
 *
 * 纯逻辑：不 import api.ts / React / DOM；record 的 ts 由调用方给（测试可注入假时间）。
 */

import { p90Of } from "./endpoints";
import type { EndpointKind } from "./endpoints";

/** 样本来自哪一路（与 router 的 HedgeVia 同值）：主线路 / hedge 备份 */
export type MetricVia = "primary" | "hedge";

export interface NetMetric {
  ts: number;
  kind: EndpointKind;
  host: string;
  ok: boolean;
  ms: number;
  err?: string;
  via?: MetricVia;
}

/** byHost() 的聚合结果（延迟统计只算成功样本，失败样本的 ms 通常是超时预算本身） */
export interface HostNetStats {
  host: string;
  count: number;
  success: number;
  failure: number;
  avgMs: number;
  p90Ms: number;
}

/** 默认容量：200 条（约等于现场翻车时的一次复现窗口） */
export const DEFAULT_METRICS_CAPACITY = 200;

/** 固定容量的环形缓冲：写满后覆盖最旧样本，内存占用恒定 */
export class NetMetrics {
  private readonly capacity: number;
  private readonly buf: (NetMetric | undefined)[];
  private start = 0;
  private count = 0;

  constructor(capacity: number = DEFAULT_METRICS_CAPACITY) {
    const n = Math.floor(capacity);
    this.capacity = Number.isFinite(n) && n > 0 ? n : DEFAULT_METRICS_CAPACITY;
    this.buf = new Array<NetMetric | undefined>(this.capacity);
  }

  /** 写一条样本（最旧的被覆盖） */
  record(sample: NetMetric): void {
    const item: NetMetric = {
      ts: sample.ts,
      kind: sample.kind,
      host: sample.host,
      ok: !!sample.ok,
      ms: sample.ms
    };
    if (sample.err) item.err = String(sample.err).slice(0, 200);
    if (sample.via) item.via = sample.via;
    if (this.count < this.capacity) {
      this.buf[(this.start + this.count) % this.capacity] = item;
      this.count += 1;
    } else {
      this.buf[this.start] = item;
      this.start = (this.start + 1) % this.capacity;
    }
  }

  /** 全部样本，按时间从旧到新（副本） */
  snapshot(): NetMetric[] {
    const out: NetMetric[] = [];
    for (let i = 0; i < this.count; i++) {
      const item = this.buf[(this.start + i) % this.capacity];
      if (item) out.push({ ...item });
    }
    return out;
  }

  /** 最近 n 条，新的在前（副本） */
  recent(n: number): NetMetric[] {
    const limit = Math.max(0, Math.min(this.count, Math.floor(n) || 0));
    const out: NetMetric[] = [];
    for (let i = 1; i <= limit; i++) {
      const item = this.buf[(this.start + this.count - i) % this.capacity];
      if (item) out.push({ ...item });
    }
    return out;
  }

  /** 按 host 聚合（count/success/failure + 成功样本的 avg/p90） */
  byHost(): Record<string, HostNetStats> {
    const groups = new Map<string, { count: number; success: number; failure: number; latencies: number[] }>();
    for (const item of this.snapshot()) {
      let g = groups.get(item.host);
      if (!g) {
        g = { count: 0, success: 0, failure: 0, latencies: [] };
        groups.set(item.host, g);
      }
      g.count += 1;
      if (item.ok) {
        g.success += 1;
        if (Number.isFinite(item.ms) && item.ms >= 0) g.latencies.push(item.ms);
      } else {
        g.failure += 1;
      }
    }
    const out: Record<string, HostNetStats> = {};
    for (const [host, g] of groups) {
      const total = g.latencies.reduce((sum, ms) => sum + ms, 0);
      out[host] = {
        host,
        count: g.count,
        success: g.success,
        failure: g.failure,
        avgMs: g.latencies.length === 0 ? 0 : Math.round(total / g.latencies.length),
        p90Ms: p90Of(g.latencies) ?? 0
      };
    }
    return out;
  }

  /** 清空（重置网络状态/测试用） */
  reset(): void {
    this.buf.fill(undefined);
    this.start = 0;
    this.count = 0;
  }
}

/** 进程内共享的指标单例（模块级 record/snapshot/recent/byHost/reset 都走它） */
export const netMetrics = new NetMetrics();

export function record(sample: NetMetric): void {
  netMetrics.record(sample);
}

export function snapshot(): NetMetric[] {
  return netMetrics.snapshot();
}

export function recent(n: number): NetMetric[] {
  return netMetrics.recent(n);
}

export function byHost(): Record<string, HostNetStats> {
  return netMetrics.byHost();
}

export function reset(): void {
  netMetrics.reset();
}

// 现场调试口：只读（不暴露 record），SSR/测试环境没有 window 时静默跳过。
// e2e 驱动（tools/e2e/driver-net.js）靠 window.__jmNet.snapshot() 断言 via:'hedge' 样本。
try {
  if (typeof window !== "undefined") {
    (window as Window & { __jmNet?: unknown }).__jmNet = Object.freeze({ snapshot, recent, reset });
  }
} catch {
  /* 只读 window / 非浏览器环境：不装调试口 */
}
