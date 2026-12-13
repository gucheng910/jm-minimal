/**
 * 网络诊断聚合：设置页那屏数字与可复制文本的依据。
 * 这些断言钉住的是「口径」：延迟只算成功样本、hedge 单独计数、失败不计入 p90。
 */
import { describe, expect, it } from "vitest";
import { formatDiagText, percentileOf, summarizeNetMetrics } from "./diag";
import type { NetMetric } from "./metrics";

function m(over: Partial<NetMetric>): NetMetric {
  return { ts: 1000, kind: "api", host: "a.test", ok: true, ms: 100, ...over };
}

describe("percentileOf", () => {
  it("空数组 0、单样本原值、线性插值", () => {
    expect(percentileOf([], 0.5)).toBe(0);
    expect(percentileOf([100], 0.9)).toBe(100);
    expect(percentileOf([100, 200, 300, 400], 0.5)).toBe(250);
    expect(percentileOf([100, 200, 300, 400], 0.9)).toBe(370);
  });
});

describe("summarizeNetMetrics", () => {
  it("空样本全 0（设置页不能出现 NaN）", () => {
    const s = summarizeNetMetrics([]);
    expect(s.total).toBe(0);
    expect(s.avgMs).toBe(0);
    expect(s.p90Ms).toBe(0);
    expect(s.hosts).toEqual([]);
  });

  it("★ 口径：失败样本的 ms（通常是超时预算）不进延迟统计", () => {
    const s = summarizeNetMetrics([
      m({ ts: 100, ms: 100 }),
      m({ ts: 200, ms: 300 }),
      m({ ts: 300, ok: false, ms: 5000, err: "timeout" }),
      m({ ts: 400, host: "b.test", ms: 200, via: "hedge" }),
      m({ ts: 500, host: "b.test", kind: "image", ms: 50 })
    ]);
    expect(s.total).toBe(5);
    expect(s.success).toBe(4);
    expect(s.failure).toBe(1);
    expect(s.hedge).toBe(1);
    expect(s.avgMs).toBe(163);            // (100+300+200+50)/4 = 162.5 → 163
    expect(s.p50Ms).toBe(150);
    expect(s.p90Ms).toBe(270);
    expect(s.firstTs).toBe(100);
    expect(s.lastTs).toBe(500);
  });

  it("按线路聚合：按次数降序、失败只影响 okRate、保留最近错误", () => {
    const s = summarizeNetMetrics([
      m({ ts: 1, host: "a.test", ms: 100 }),
      m({ ts: 2, host: "a.test", ms: 300 }),
      m({ ts: 3, host: "a.test", ok: false, err: "timeout" }),
      m({ ts: 4, host: "b.test", ms: 200 })
    ]);
    expect(s.hosts.map((h) => h.host)).toEqual(["a.test", "b.test"]);
    expect(s.hosts[0]).toMatchObject({ count: 3, success: 2, failure: 1, lastErr: "timeout" });
    expect(s.hosts[0].okRate).toBeCloseTo(2 / 3, 5);
    expect(s.hosts[0].avgMs).toBe(200);
  });

  it("最慢 5 条只挑成功样本；最近失败新的在前", () => {
    const s = summarizeNetMetrics([
      m({ ts: 1, ms: 10 }),
      m({ ts: 2, ms: 9000, ok: false, err: "e1" }),
      m({ ts: 3, ms: 300 }),
      m({ ts: 4, ms: 500 }),
      m({ ts: 5, ok: false, err: "e2" }),
      m({ ts: 6, ms: 700 }),
      m({ ts: 7, ms: 800 }),
      m({ ts: 8, ms: 600 })
    ]);
    expect(s.slowest.map((x) => x.ms)).toEqual([800, 700, 600, 500, 300]);
    expect(s.errors.map((x) => x.ts)).toEqual([5, 2]);
    expect(s.byKind[0]).toMatchObject({ kind: "api", count: 8, failure: 2 });
  });
});

describe("formatDiagText", () => {
  it("包含版本/协议/当前线路/汇总，且能直接粘出来", () => {
    const s = summarizeNetMetrics([
      m({ ts: 1000, ms: 120 }),
      m({ ts: 2000, host: "b.test", ms: 900, via: "hedge" })
    ]);
    const text = formatDiagText(s, { apiBase: "https://www.cdngwc.net/", online: true, effectiveType: "4g", version: "2.4.6", protocol: "2.1.15", now: 1690000000000 });
    expect(text).toContain("客户端 2.4.6（协议 2.1.15）");
    expect(text).toContain("当前线路 www.cdngwc.net");
    expect(text).toContain("网络 在线/4g");
    expect(text).toContain("样本 2 条");
    expect(text).toContain("hedge 1");
    expect(text).toContain("b.test");
  });
});
