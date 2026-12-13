// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_METRICS_CAPACITY,
  NetMetrics,
  byHost,
  netMetrics,
  recent,
  record,
  reset,
  snapshot
} from "./metrics";
import type { NetMetric } from "./metrics";

/**
 * 网络指标：环形缓冲（默认 200 条）+ 只读调试口 window.__jmNet。
 * 环形用例覆盖：写满覆盖最旧、recent 新的在前、reset、byHost 聚合、窗口钩子只读。
 */
function sample(index: number, over: Partial<NetMetric> = {}): NetMetric {
  return { ts: index, kind: "api", host: "a.test", ok: true, ms: 100, ...over };
}

beforeEach(() => {
  reset();
});

describe("metrics：环形缓冲", () => {
  it("默认 200 条：写满后覆盖最旧，snapshot 旧→新", () => {
    expect(DEFAULT_METRICS_CAPACITY).toBe(200);
    for (let i = 0; i < 205; i++) record(sample(i));
    const snap = snapshot();
    expect(snap).toHaveLength(200);
    expect(snap[0].ts).toBe(5);
    expect(snap[199].ts).toBe(204);
    expect(recent(3).map((item) => item.ts)).toEqual([204, 203, 202]);
    expect(recent(0)).toEqual([]);
    expect(recent(999)).toHaveLength(200);
  });

  it("小容量也按环形覆盖", () => {
    const metrics = new NetMetrics(3);
    for (let i = 0; i < 5; i++) metrics.record(sample(i));
    expect(metrics.snapshot().map((item) => item.ts)).toEqual([2, 3, 4]);
    expect(metrics.recent(2).map((item) => item.ts)).toEqual([4, 3]);
    metrics.reset();
    expect(metrics.snapshot()).toEqual([]);
    expect(metrics.recent(5)).toEqual([]);
  });

  it("reset 清空；snapshot/recent 返回副本", () => {
    record(sample(1));
    snapshot()[0].ts = 999;
    expect(snapshot()[0].ts).toBe(1);
    reset();
    expect(snapshot()).toEqual([]);
    expect(netMetrics.snapshot()).toEqual([]);
  });
});

describe("metrics：聚合与字段", () => {
  it("via/err 会保留在样本里（hedge 观测用）", () => {
    record(sample(1, { via: "hedge" }));
    record({ ts: 2, kind: "api", host: "a.test", ok: false, ms: 12000, err: "netstub fail" });
    const snap = snapshot();
    expect(snap[0].via).toBe("hedge");
    expect(snap[1].err).toBe("netstub fail");
  });

  it("byHost 聚合：成功/失败计数 + 成功样本的 avg/p90", () => {
    record(sample(1, { host: "a.test", ms: 100 }));
    record(sample(2, { host: "a.test", ms: 300 }));
    record(sample(3, { host: "a.test", ok: false, ms: 15000, err: "timeout" }));
    record(sample(4, { host: "b.test", ms: 50, via: "hedge" }));
    const stats = byHost();
    expect(stats["a.test"]).toEqual({ host: "a.test", count: 3, success: 2, failure: 1, avgMs: 200, p90Ms: 300 });
    expect(stats["b.test"]).toEqual({ host: "b.test", count: 1, success: 1, failure: 0, avgMs: 50, p90Ms: 50 });
  });
});

describe("metrics：window.__jmNet 调试口", () => {
  it("挂只读调试口（无 record），snapshot/recent/reset 可用", () => {
    const dbg = (window as unknown as {
      __jmNet?: { snapshot: () => NetMetric[]; recent: (n: number) => NetMetric[]; reset: () => void };
    }).__jmNet;
    if (!dbg) throw new Error("window.__jmNet 未挂载");
    expect(Object.isFrozen(dbg)).toBe(true);
    expect((dbg as unknown as Record<string, unknown>).record).toBeUndefined();
    record(sample(1));
    expect(dbg.snapshot()).toHaveLength(1);
    expect(dbg.recent(1)[0].ts).toBe(1);
    dbg.reset();
    expect(snapshot()).toEqual([]);
  });
});
