import { beforeEach, describe, expect, it } from "vitest";
import {
  ENDPOINT_TRUST_TTL_MS,
  LATENCY_RING_SIZE,
  EndpointRegistry,
  cooldownMsFor,
  decayPenalty,
  p90Of,
  scoreOfHealth
} from "./endpoints";

/**
 * 端点健康表：**这套打分的唯一目的是"别再给刚坏过的端点发请求"**。
 *
 * 用例围绕行为而不是内部常数：
 *   · 第 1 次失败只降分、不冷却；第 2 次起指数退避、封顶 5 分钟；
 *   · 失败惩罚随时间衰减（60s 后每 2 分钟一档、最多 5 档）；
 *   · 成功即清冷却、恢复信任窗口；
 *   · p90 只看最近 16 次成功耗时；
 *   · kind 之间互不影响；时钟全部由假 now() 驱动。
 */
const T0 = 1_700_000_000_000;

let clock = T0;
let reg: EndpointRegistry;

beforeEach(() => {
  clock = T0;
  reg = new EndpointRegistry({ now: () => clock });
});

describe("endpoints：评分", () => {
  it("新端点 100 分；成功 +3、失败 -4；成功次数封顶 10 次", () => {
    expect(reg.score("a.test", "api")).toBe(100);
    reg.recordSuccess("a.test", "api");
    expect(reg.score("a.test", "api")).toBe(103);
    for (let i = 0; i < 20; i++) reg.recordSuccess("a.test", "api");
    expect(reg.score("a.test", "api")).toBe(130);
    reg.recordFailure("b.test", "api", "e");
    expect(reg.score("b.test", "api")).toBe(100 - 4 - 30);
  });

  it("失败惩罚 60s 后每 2 分钟右移一档，最多 5 档", () => {
    reg.recordFailure("a.test", "api", "e1", T0);
    const at = (since: number) => reg.score("a.test", "api", T0 + since);
    expect(at(0)).toBe(100 - 4 - 30);
    expect(at(60_000)).toBe(100 - 4 - 30);
    expect(at(60_000 + 120_000)).toBe(100 - (4 >> 1) - (30 >> 1));
    expect(at(60_000 + 120_000 * 5)).toBe(100 - (4 >> 5) - (30 >> 5));
    expect(at(60_000 + 120_000 * 9)).toBe(100 - (4 >> 5) - (30 >> 5));
  });

  it("延迟越高分数越低（EWMA 每 200ms 扣 1 分，封顶 30）", () => {
    reg.recordSuccess("fast.test", "api", 50);
    reg.recordSuccess("slow.test", "api", 60_000);
    expect(reg.score("fast.test", "api")).toBeGreaterThan(reg.score("slow.test", "api"));
    expect(reg.score("slow.test", "api")).toBe(100 + 3 - 30);
  });

  it("scoreOfHealth 纯函数：无档案 100、冷却 -1000", () => {
    expect(scoreOfHealth(undefined, T0)).toBe(100);
    expect(scoreOfHealth(null, T0)).toBe(100);
    reg.recordFailure("a.test", "api", "e1", T0);
    reg.recordFailure("a.test", "api", "e2", T0);
    expect(scoreOfHealth(reg.get("a.test", "api"), T0)).toBe(-1000);
  });
});

describe("endpoints：冷却指数退避", () => {
  it("cooldownMsFor：第 1 次不冷却，第 2 次起 1s/2s/4s…封顶 300s", () => {
    expect(cooldownMsFor(0)).toBe(0);
    expect(cooldownMsFor(1)).toBe(0);
    expect(cooldownMsFor(2)).toBe(1000);
    expect(cooldownMsFor(3)).toBe(2000);
    expect(cooldownMsFor(4)).toBe(4000);
    expect(cooldownMsFor(30)).toBe(300_000);
    expect(cooldownMsFor(999)).toBe(300_000);
  });

  it("第 1 次失败只降分不冷却；第 2 次起按退避冷却", () => {
    reg.recordFailure("h.test", "api", "e1", T0);
    expect(reg.isCoolingDown("h.test", "api", T0)).toBe(false);
    expect(reg.score("h.test", "api", T0)).toBeLessThan(100);

    reg.recordFailure("h.test", "api", "e2", T0);
    expect(reg.isCoolingDown("h.test", "api", T0)).toBe(true);
    expect(reg.isCoolingDown("h.test", "api", T0 + 999)).toBe(true);
    expect(reg.isCoolingDown("h.test", "api", T0 + 1000)).toBe(false); // 1s 后解除

    reg.recordFailure("h.test", "api", "e3", T0 + 2000); // 连败第 3 次 → 2s
    expect(reg.isCoolingDown("h.test", "api", T0 + 2000 + 1999)).toBe(true);
    expect(reg.isCoolingDown("h.test", "api", T0 + 4000)).toBe(false);

    reg.recordFailure("h.test", "api", "e4", T0 + 5000); // 连败第 4 次 → 4s
    expect(reg.isCoolingDown("h.test", "api", T0 + 5000 + 3999)).toBe(true);
    expect(reg.isCoolingDown("h.test", "api", T0 + 9000)).toBe(false);
  });

  it("连败够多时退避封顶 5 分钟（不会无限增长）", () => {
    for (let i = 0; i < 30; i++) reg.recordFailure("h.test", "api", "e" + i, T0);
    expect(reg.isCoolingDown("h.test", "api", T0 + 300_000 - 1)).toBe(true);
    expect(reg.isCoolingDown("h.test", "api", T0 + 300_000)).toBe(false);
  });

  it("decayPenalty 纯函数：<=60s 不衰减，之后每 2 分钟一档、最多 5 档", () => {
    expect(decayPenalty(0, 999_999)).toBe(0);
    expect(decayPenalty(80, 0)).toBe(80);
    expect(decayPenalty(80, 60_000)).toBe(80);
    expect(decayPenalty(80, 60_000 + 120_000)).toBe(40);
    expect(decayPenalty(80, 60_000 + 120_000 * 5)).toBe(2);
    expect(decayPenalty(80, 60_000 + 120_000 * 20)).toBe(2);
  });
});

describe("endpoints：成功恢复与信任窗口", () => {
  it("成功会清掉冷却与失败计数，并刷新信任窗口", () => {
    reg.recordFailure("h.test", "api", "e1", T0);
    reg.recordFailure("h.test", "api", "e2", T0);
    expect(reg.isCoolingDown("h.test", "api", T0)).toBe(true);
    reg.recordSuccess("h.test", "api", 120, T0 + 500);
    expect(reg.isCoolingDown("h.test", "api", T0 + 500)).toBe(false);
    const health = reg.get("h.test", "api")!;
    expect(health.consecutiveFailures).toBe(0);
    expect(health.failureCount).toBe(0);
    expect(health.lastLatencyMs).toBe(120);
    expect(reg.score("h.test", "api", T0 + 500)).toBe(103);
    expect(health.trustUntil).toBe(T0 + 500 + ENDPOINT_TRUST_TTL_MS);
  });

  it("canTrust：没成功过不信；窗口内信；冷却中即使成功过也不信", () => {
    expect(reg.canTrust("h.test", "api", T0)).toBe(false);
    reg.recordSuccess("h.test", "api", 90, T0);
    expect(reg.canTrust("h.test", "api", T0 + 1000)).toBe(true);
    expect(reg.canTrust("h.test", "api", T0 + ENDPOINT_TRUST_TTL_MS)).toBe(true);
    expect(reg.canTrust("h.test", "api", T0 + ENDPOINT_TRUST_TTL_MS + 1)).toBe(false);
    reg.recordFailure("h.test", "api", "e1", T0 + 10);
    reg.recordFailure("h.test", "api", "e2", T0 + 20);
    expect(reg.canTrust("h.test", "api", T0 + 30)).toBe(false);
  });

  it("成功清冷却后能重新被选中", () => {
    reg.seed(["a.test", "b.test"], "api");
    reg.recordFailure("a.test", "api", "e1", T0);
    reg.recordFailure("a.test", "api", "e2", T0);
    expect(reg.best(["a.test", "b.test"], "api", T0)).toBe("b.test");
    reg.recordSuccess("a.test", "api", 80, T0 + 1000);
    expect(reg.best(["a.test", "b.test"], "api", T0 + 1000)).toBe("a.test");
  });
});

describe("endpoints：延迟统计", () => {
  it("平均延迟是 EWMA（α=1/8）：一次慢只拉高一点", () => {
    reg.recordSuccess("h.test", "api", 100, T0);
    reg.recordSuccess("h.test", "api", 900, T0 + 1);
    const health = reg.get("h.test", "api")!;
    expect(health.lastLatencyMs).toBe(900);
    expect(health.avgLatencyMs).toBe(Math.round((900 + 100 * 7) / 8));
  });

  it("p90 取最近 16 次成功耗时的近邻秩；旧的被环形挤掉", () => {
    expect(LATENCY_RING_SIZE).toBe(16);
    for (let i = 1; i <= LATENCY_RING_SIZE; i++) reg.recordSuccess("p.test", "api", i * 100);
    expect(reg.get("p.test", "api")!.p90LatencyMs).toBe(1500);
    reg.recordSuccess("p.test", "api", 1700); // 100 被挤掉：样本 200…1700
    expect(reg.get("p.test", "api")!.p90LatencyMs).toBe(1600);
  });

  it("p90Of 纯函数：空 null、单样本原值、近邻秩", () => {
    expect(p90Of([])).toBeNull();
    expect(p90Of([100])).toBe(100);
    expect(p90Of([100, 200])).toBe(200);
    expect(p90Of([500, 100, 300, 200, 400, 600, 700, 800, 900, 1000])).toBe(900);
  });

  it("非法延迟（负数/Infinity）不参与统计", () => {
    reg.recordSuccess("h.test", "api", -5, T0);
    expect(reg.get("h.test", "api")!.lastLatencyMs).toBeNull();
    reg.recordSuccess("h.test", "api", Number.POSITIVE_INFINITY, T0 + 1);
    expect(reg.get("h.test", "api")!.lastLatencyMs).toBeNull();
  });
});

describe("endpoints：排序与候选", () => {
  it("order 好→坏、冷却排最后但不剔除；candidates 剔除冷却", () => {
    reg.seed(["ok.test", "worse.test", "new.test", "dead.test"], "api");
    reg.recordSuccess("ok.test", "api", 100, T0);
    reg.recordFailure("worse.test", "api", "e1", T0);
    reg.recordFailure("dead.test", "api", "e1", T0);
    reg.recordFailure("dead.test", "api", "e2", T0);

    const order = reg.order("api", T0);
    expect(order).toEqual(["ok.test", "new.test", "worse.test", "dead.test"]);
    expect(reg.candidates("api", T0).map((h) => h.host)).toEqual(["ok.test", "new.test", "worse.test"]);
  });

  it("rank 去重并按分数稳定排序；best 只在非冷却里挑", () => {
    reg.seed(["ok.test", "worse.test", "dead.test"], "api");
    reg.recordSuccess("ok.test", "api", 100, T0);
    reg.recordFailure("worse.test", "api", "e1", T0);
    reg.recordFailure("dead.test", "api", "e1", T0);
    reg.recordFailure("dead.test", "api", "e2", T0);

    expect(reg.rank(["worse.test", "ok.test", "ok.test", "new.test"], "api", T0)).toEqual(["ok.test", "new.test", "worse.test"]);
    expect(reg.best(["dead.test", "new.test"], "api", T0)).toBe("new.test");
    expect(reg.best(["dead.test"], "api", T0)).toBeNull();
    expect(reg.best([], "api", T0)).toBeNull();
  });
});

describe("endpoints：kind 隔离、档案与生命周期", () => {
  it("同一 host 的不同 kind 互不影响", () => {
    reg.recordFailure("same.test", "api", "e1", T0);
    reg.recordFailure("same.test", "api", "e2", T0);
    reg.recordSuccess("same.test", "image", 50, T0);
    expect(reg.isCoolingDown("same.test", "api", T0)).toBe(true);
    expect(reg.isCoolingDown("same.test", "image", T0)).toBe(false);
    expect(reg.entries("api")).toHaveLength(1);
    expect(reg.entries("image")).toHaveLength(1);
  });

  it("register/get 归一化 host 且返回副本", () => {
    const entry = reg.register("Copy.Test", "api");
    expect(entry.host).toBe("copy.test");
    entry.successCount = 99;
    expect(reg.get("COPY.test", "api")!.successCount).toBe(0);
    expect(reg.get("missing.test", "api")).toBeUndefined();
    expect(reg.entries("api")).toHaveLength(1);
  });

  it("snapshot 可按 kind 过滤；reset 只清指定 kind", () => {
    reg.register("x.test", "api");
    reg.seed(["y.test"], "image");
    expect(reg.snapshot()).toHaveLength(2);
    expect(reg.snapshot("api").map((h) => h.host)).toEqual(["x.test"]);
    reg.reset("api");
    expect(reg.snapshot("api")).toEqual([]);
    expect(reg.snapshot("image")).toHaveLength(1);
    reg.reset();
    expect(reg.snapshot()).toEqual([]);
  });

  it("不传 now 时用构造时注入的时钟", () => {
    reg.recordFailure("c.test", "api", "e1");
    reg.recordFailure("c.test", "api", "e2");
    expect(reg.isCoolingDown("c.test", "api")).toBe(true);
    clock = T0 + 1000;
    expect(reg.isCoolingDown("c.test", "api")).toBe(false);
  });
});
