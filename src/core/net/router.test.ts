import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointRegistry } from "./endpoints";
import { HEDGE_DELAY_DEFAULT_MS, HEDGE_DELAY_MAX_MS, HEDGE_DELAY_MIN_MS, Router } from "./router";

/**
 * 路由层：pick / 熔断 / hedge。
 *
 * 时间全部假时钟（注入 now()），hedge 的定时用 vitest fake timers 推进；
 * 另外监听 unhandledRejection —— hedge 的落败线路必须被吞掉，不许漏成未处理拒绝。
 */
const T0 = 1_700_000_000_000;

let clock = T0;
let reg: EndpointRegistry;
let router: Router;

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});

afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

beforeEach(() => {
  vi.useFakeTimers();
  clock = T0;
  reg = new EndpointRegistry({ now: () => clock });
  router = new Router(reg, { now: () => clock });
});

afterEach(async () => {
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(unhandled).toHaveLength(0);
  unhandled.length = 0;
});

describe("router：pick / 熔断", () => {
  it("pick 选非冷却里分数最高的；exclude 生效；全排除 → null", () => {
    reg.seed(["a.test", "b.test", "c.test"], "api");
    reg.recordSuccess("b.test", "api", 50, T0);
    expect(router.pick("api")).toBe("b.test");
    expect(router.pick("api", ["b.test"])).not.toBe("b.test");
    expect(router.pick("api", ["a.test", "b.test", "c.test"])).toBeNull();
  });

  it("全都在冷却时 pick 给分数最高那条兜底（不返回 null）", () => {
    for (const host of ["a.test", "b.test"]) {
      reg.recordFailure(host, "api", "e1", T0);
      reg.recordFailure(host, "api", "e2", T0);
    }
    expect(router.isOpen("a.test", "api")).toBe(true);
    expect(router.pick("api")).not.toBeNull();
  });

  it("pickBackup 只考虑未冷却端点，没有可用备份 → null", () => {
    reg.seed(["p.test", "dead.test", "alive.test"], "api");
    reg.recordFailure("dead.test", "api", "e1", T0);
    reg.recordFailure("dead.test", "api", "e2", T0);
    reg.recordSuccess("alive.test", "api", 80, T0);
    expect(router.pickBackup("api", ["p.test"])).toBe("alive.test");
    expect(router.pickBackup("api", ["p.test", "alive.test"])).toBeNull();
  });

  it("isOpen = 冷却中；冷却到点自动恢复", () => {
    reg.recordFailure("h.test", "api", "e1", T0);
    reg.recordFailure("h.test", "api", "e2", T0);
    expect(router.isOpen("h.test", "api")).toBe(true);
    clock = T0 + 1000;
    expect(router.isOpen("h.test", "api")).toBe(false);
  });

  it("markSuccess/markFailure 走 router 的假时钟记账", () => {
    router.markSuccess("h.test", "api", 120);
    expect(reg.get("h.test", "api")!.successCount).toBe(1);
    expect(reg.get("h.test", "api")!.lastSuccessAt).toBe(T0);
    router.markFailure("h.test", "api", "boom");
    router.markFailure("h.test", "api", "boom");
    expect(reg.isCoolingDown("h.test", "api", T0)).toBe(true);
    expect(reg.get("h.test", "api")!.lastError).toBe("boom");
  });
});

describe("router：hedgeDelayMs", () => {
  it("无样本默认 600ms；有 p90 用 clamp(p90*1.5, 400, 2500)（慢网只抓异常）", () => {
    expect(HEDGE_DELAY_DEFAULT_MS).toBe(600);
    expect(router.hedgeDelayMs("unknown.test", "api")).toBe(600);

    reg.recordSuccess("fast.test", "api", 100, T0);
    expect(router.hedgeDelayMs("fast.test", "api")).toBe(HEDGE_DELAY_MIN_MS);

    reg.recordSuccess("slow.test", "api", 400, T0);
    expect(router.hedgeDelayMs("slow.test", "api")).toBe(600);

    reg.recordSuccess("very-slow.test", "api", 3000, T0);
    expect(router.hedgeDelayMs("very-slow.test", "api")).toBe(HEDGE_DELAY_MAX_MS);
  });
});

describe("router：runWithHedge 三态", () => {
  it("主线路先成功 → via primary，备份不发", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const calls: string[] = [];
    const result = await router.runWithHedge(
      async (host) => {
        calls.push(host);
        return "data:" + host;
      },
      { kind: "api", hosts: ["p.test", "b.test"], hedgeDelayMs: 50 }
    );
    expect(result).toEqual({ result: "data:p.test", host: "p.test", via: "primary" });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(["p.test"]);
    expect(reg.get("p.test", "api")!.successCount).toBe(1);
  });

  it("主线路挂住 → hedgeDelay 后发备份，备份先成功 → via hedge", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const primary = deferred<string>();
    const backup = deferred<string>();
    const pending = router.runWithHedge(
      (host) => (host === "p.test" ? primary.promise : backup.promise),
      { kind: "api", hosts: ["p.test", "b.test"], hedgeDelayMs: 50 }
    );
    await vi.advanceTimersByTimeAsync(50); // 定时器到点 → 备份发出
    backup.resolve("backup-data");
    const result = await pending;
    expect(result).toEqual({ result: "backup-data", host: "b.test", via: "hedge" });
    // 落败的主线路随后失败：必须被吞掉（afterEach 的 unhandledRejection 断言会抓漏）
    primary.reject(new Error("primary-late"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("主线路快速失败 → 立刻补发备份（不等 hedgeDelay）", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const result = await router.runWithHedge(
      async (host) => {
        if (host === "p.test") throw new Error("conn refused");
        return "backup-ok";
      },
      { kind: "api", hosts: ["p.test", "b.test"], hedgeDelayMs: 5000 }
    );
    expect(result).toEqual({ result: "backup-ok", host: "b.test", via: "hedge" });
    expect(reg.get("p.test", "api")!.consecutiveFailures).toBe(1);
    expect(reg.get("b.test", "api")!.successCount).toBe(1);
  });

  it("双败 → 抛主线路错误（备份错误不覆盖）", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const pending = router.runWithHedge(
      async (host) => {
        throw new Error(host === "p.test" ? "primary-dead" : "backup-dead");
      },
      { kind: "api", hosts: ["p.test", "b.test"], hedgeDelayMs: 50 }
    );
    await expect(pending).rejects.toThrow("primary-dead");
  });

  it("没有备份时只等主线路；候选为空 → 抛 no endpoint", async () => {
    reg.seed(["only.test"], "api");
    const result = await router.runWithHedge(async () => "solo", { kind: "api", hosts: ["only.test"] });
    expect(result.via).toBe("primary");
    await expect(router.runWithHedge(async () => "x", { kind: "api", hosts: [] })).rejects.toThrow(/no endpoint/);
  });

  it("exclude 的线路不会被选为主线路", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const result = await router.runWithHedge(async (host) => host, {
      kind: "api",
      hosts: ["p.test", "b.test"],
      exclude: ["p.test"],
      hedgeDelayMs: 5000
    });
    expect(result.host).toBe("b.test");
    expect(result.via).toBe("primary");
  });

  it("record:false 时不动健康表", async () => {
    reg.seed(["p.test", "b.test"], "api");
    const result = await router.runWithHedge(async () => "ok", {
      kind: "api",
      hosts: ["p.test", "b.test"],
      hedgeDelayMs: 5000,
      record: false
    });
    expect(result.via).toBe("primary");
    expect(reg.get("p.test", "api")!.successCount).toBe(0);
  });
});
