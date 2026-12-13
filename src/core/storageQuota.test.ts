// @vitest-environment jsdom
// storageQuota 单测：重点是「拿不到就 null、绝不抛」的各条降级路径，以及三态阈值与展示格式的边界。
// 真实浏览器里 navigator.storage.estimate() 的行为不可控，这里逐个分支伪造。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessQuota, ESTIMATE_TIMEOUT_MS, formatBytes, QUOTA_TIGHT_FACTOR, QUOTA_TIGHT_RATIO, queryStorage
} from "./storageQuota";

const originalStorage = Object.getOwnPropertyDescriptor(navigator, "storage");

/** 钉住 navigator.storage：undefined = 整个 storage 不存在；{} = 有 storage 但没有 estimate */
function mockStorage(value: Record<string, unknown> | undefined): void {
  Object.defineProperty(navigator, "storage", { value, configurable: true, writable: true });
}

afterEach(() => {
  if (originalStorage) Object.defineProperty(navigator, "storage", originalStorage);
  else delete (navigator as { storage?: unknown }).storage;
  vi.useRealTimers();
});

describe("queryStorage", () => {
  it("正常返回 usage / quota", async () => {
    mockStorage({ estimate: async () => ({ usage: 3 * 1024 * 1024, quota: 100 * 1024 * 1024 }) });
    await expect(queryStorage()).resolves.toEqual({ usage: 3 * 1024 * 1024, quota: 100 * 1024 * 1024 });
  });

  it("环境没有 navigator.storage → null（老 WebView / 非浏览器）", async () => {
    mockStorage(undefined);
    await expect(queryStorage()).resolves.toBeNull();
  });

  it("有 storage 但没有 estimate 方法 → null", async () => {
    mockStorage({});
    await expect(queryStorage()).resolves.toBeNull();
  });

  it("estimate 同步抛错 → null（绝不把异常抛给调用方）", async () => {
    mockStorage({ estimate: () => { throw new Error("SecurityError"); } });
    await expect(queryStorage()).resolves.toBeNull();
  });

  it("estimate 返回 rejected Promise → null", async () => {
    mockStorage({ estimate: () => Promise.reject(new Error("denied")) });
    await expect(queryStorage()).resolves.toBeNull();
  });

  it("estimate 一直不 resolve：超时返回 null", async () => {
    vi.useFakeTimers();
    mockStorage({ estimate: () => new Promise<never>(() => { /* 永远不 settle */ }) });
    const pending = queryStorage();
    await vi.advanceTimersByTimeAsync(ESTIMATE_TIMEOUT_MS + 1);
    await expect(pending).resolves.toBeNull();
  });

  it("返回值不是有限数字 → null", async () => {
    mockStorage({ estimate: async () => ({ usage: Number.NaN, quota: 1 }) });
    await expect(queryStorage()).resolves.toBeNull();
    mockStorage({ estimate: async () => ({}) });
    await expect(queryStorage()).resolves.toBeNull();
  });

  it("负数 usage 夹到 0，quota 照原样", async () => {
    mockStorage({ estimate: async () => ({ usage: -5, quota: 2048 }) });
    await expect(queryStorage()).resolves.toEqual({ usage: 0, quota: 2048 });
  });
});

describe("formatBytes", () => {
  it("0 / B 档", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
  });

  it("KB / MB / GB / TB 逐级进位，1 位小数且去掉 .0", () => {
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2 MB");
    expect(formatBytes(12.5 * 1024 * 1024)).toBe("12.5 MB");
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3 GB");
    expect(formatBytes(1024 * 1024 * 1024 * 1024 * 2)).toBe("2 TB");
  });

  it("非法值 → 破折号（界面宁可少一段，也不显示 NaN）", () => {
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("assessQuota", () => {
  it("ok：剩余 ≥ 需求 × 紧阈值倍数，且用量占比不高", () => {
    expect(assessQuota(10, 100, 10)).toBe("ok");
    expect(assessQuota(0, 0, 10)).toBe("ok"); // 配额未知：放行
    expect(assessQuota(0, 100, 0)).toBe("ok"); // 没有需求：放行
    expect(assessQuota(Number.NaN, 100, 10)).toBe("ok"); // usage 不可信按 0 算
  });

  it("tight：够用但余量薄（剩余 < 需求 × 倍数）", () => {
    const need = 10;
    // 剩余 19 < 10 * QUOTA_TIGHT_FACTOR：紧
    expect(assessQuota(100 - need * QUOTA_TIGHT_FACTOR + 1, 100, need)).toBe("tight");
    // 正好装下（剩余 == 需求）也归 tight，不是 insufficient
    expect(assessQuota(90, 100, 10)).toBe("tight");
  });

  it("tight：用量已过配额比例线（即使本次需求很小）", () => {
    const used = Math.ceil(100 * QUOTA_TIGHT_RATIO);
    expect(assessQuota(used, 100, 1)).toBe("tight");
  });

  it("insufficient：剩余连本次需求都不到", () => {
    expect(assessQuota(95, 100, 10)).toBe("insufficient");
    expect(assessQuota(100, 100, 1)).toBe("insufficient");
    expect(assessQuota(120, 100, 1)).toBe("insufficient"); // usage 超配额
  });
});
