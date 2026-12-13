// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  makeKey,
  getMemCache,
  setMemCache,
  invalidateCache,
  invalidatePath,
  clearMemCache,
  getMemCacheMeta,
  getStaleMemCache,
  singleFlight
} from "./requestCache";

describe("makeKey", () => {
  it("参数按 key 排序，顺序不同也命中同一条缓存", () => {
    expect(makeKey("/search", { b: 2, a: 1 })).toBe("/search?a=1&b=2");
    expect(makeKey("/search", { a: 1, b: 2 })).toBe("/search?a=1&b=2");
  });

  it("剥离时间戳/随机参数，否则每次请求 key 都变、缓存永不命中", () => {
    expect(makeKey("/setting", { t: 123, lang: "CN" })).toBe("/setting?lang=CN");
    expect(makeKey("/album", { id: 7, retry: 3, v: "x", _: 1, ts: 2, stamp: 3, time: 4 })).toBe("/album?id=7");
  });

  it("没有有效参数时只返回路径", () => {
    expect(makeKey("/latest", {})).toBe("/latest");
    expect(makeKey("/latest", { t: 1 })).toBe("/latest");
  });
});

describe("内存缓存 TTL", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("TTL 内命中；过期后 getMemCache 返回 null（条目保留给 stale 读）", () => {
    setMemCache("t1", { a: 1 }, 1000);
    expect(getMemCache<{ a: number }>("t1")).toEqual({ a: 1 });
    vi.advanceTimersByTime(999);
    expect(getMemCache<{ a: number }>("t1")).toEqual({ a: 1 });
    vi.advanceTimersByTime(1);
    expect(getMemCache("t1")).toBeNull();
    expect(getMemCache("t1")).toBeNull();
  });

  it("未写入的 key 返回 null", () => {
    expect(getMemCache("t1-missing")).toBeNull();
  });

  it("invalidateCache 立即失效", () => {
    setMemCache("t1-inv", "v", 60_000);
    invalidateCache("t1-inv");
    expect(getMemCache("t1-inv")).toBeNull();
  });

  /**
   * 购买后必须能强制重取详情：/album 有 30s 缓存，写操作后若不清它，
   * 紧接着的重拉会命中"购买前"的快照 → UI 永远切不到已解锁态（真机反馈）。
   */
  it("invalidatePath 按路径前缀清掉该接口的全部缓存（含带参 key）", () => {
    setMemCache(makeKey("album", { id: 70001 }), { purchased: false }, 30_000);
    setMemCache(makeKey("album", { id: 70002 }), { purchased: true }, 30_000);
    expect(invalidatePath("album")).toBe(2);
    expect(getMemCache(makeKey("album", { id: 70001 }))).toBeNull();
    expect(getMemCache(makeKey("album", { id: 70002 }))).toBeNull();
  });

  it("invalidatePath 不做模糊匹配，避免误伤同前缀的其它接口", () => {
    setMemCache(makeKey("albumDownload", { id: 1 }), "keep", 30_000);
    setMemCache("albumExtra", "keep", 30_000);
    expect(invalidatePath("album")).toBe(0);
    expect(getMemCache(makeKey("albumDownload", { id: 1 }))).toBe("keep");
    expect(getMemCache("albumExtra")).toBe("keep");
  });

  it("invalidatePath 对不存在的路径返回 0（不抛错）", () => {
    expect(invalidatePath("nothing-here")).toBe(0);
  });

  it("超过 50 条时淘汰最早写入的一条（独立模块实例）", async () => {
    vi.resetModules();
    const m = await import("./requestCache");
    for (let i = 0; i < 51; i++) m.setMemCache("cap" + i, i, 60_000);
    expect(m.getMemCache("cap0")).toBeNull();
    expect(m.getMemCache("cap1")).toBe(1);
    expect(m.getMemCache("cap50")).toBe(50);
  });

  it("上限淘汰连元数据/过期数据一起清（stale 也不该读到被淘汰的条目）", async () => {
    vi.resetModules();
    const m = await import("./requestCache");
    for (let i = 0; i < 50; i++) m.setMemCache("capm" + i, i, 60_000, { etag: '"e' + i + '"' });
    m.setMemCache("capm-extra", 99, 60_000, { etag: '"extra"' });
    expect(m.getMemCache("capm0")).toBeNull();
    expect(m.getMemCacheMeta("capm0")).toBeNull();
    expect(m.getStaleMemCache("capm0")).toBeNull();
    expect(m.getMemCacheMeta("capm1")?.etag).toBe('"e1"');
  });

  it("过期条目仍占名额，超上限照样按写入顺序淘汰（不会因过期而无限堆积）", async () => {
    vi.resetModules();
    const m = await import("./requestCache");
    for (let i = 0; i < 50; i++) m.setMemCache("caps" + i, i, 1000);
    vi.advanceTimersByTime(1000);
    expect(m.getStaleMemCache("caps0")?.fresh).toBe(false);
    m.setMemCache("caps-new", 1, 1000);
    expect(m.getStaleMemCache("caps0")).toBeNull();
    expect(m.getStaleMemCache("caps1")?.data).toBe(1);
  });
});

describe("stale 读（SWR / 304 复用）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    clearMemCache();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("未过期时 fresh=true，返回同一份数据引用和时间信息", () => {
    const data = { a: 1 };
    setMemCache("st-fresh", data, 1000);
    const got = getStaleMemCache<{ a: number }>("st-fresh");
    expect(got).not.toBeNull();
    expect(got?.data).toBe(data);
    expect(got?.ts).toBe(Date.now());
    expect(got?.ttl).toBe(1000);
    expect(got?.fresh).toBe(true);
  });

  it("过期后 getMemCache=null，但数据不丢：fresh=false 仍读到", () => {
    setMemCache("st-old", { a: 1 }, 1000);
    vi.advanceTimersByTime(1000);
    expect(getMemCache("st-old")).toBeNull();
    const stale = getStaleMemCache<{ a: number }>("st-old");
    expect(stale?.fresh).toBe(false);
    expect(stale?.data).toEqual({ a: 1 });
  });

  it("从未写入 / 已失效的 key 返回 null", () => {
    expect(getStaleMemCache("st-missing")).toBeNull();
    setMemCache("st-inv", 1, 1000);
    invalidateCache("st-inv");
    expect(getStaleMemCache("st-inv")).toBeNull();
  });

  it("clearMemCache 之后 getMemCache / getMemCacheMeta / getStaleMemCache 全空", () => {
    setMemCache("cl-1", { a: 1 }, 60_000, { etag: '"e1"' });
    clearMemCache();
    expect(getMemCache("cl-1")).toBeNull();
    expect(getMemCacheMeta("cl-1")).toBeNull();
    expect(getStaleMemCache("cl-1")).toBeNull();
    expect(invalidatePath("cl")).toBe(0);
  });
});

describe("ETag / Last-Modified 元数据", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    clearMemCache();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("setMemCache 第四参数写元数据，getMemCacheMeta 带上写入时间返回", () => {
    setMemCache("etag-1", { a: 1 }, 30_000, { etag: 'W/"abc"', lastModified: "Wed, 01 Jan 2026 00:00:00 GMT" });
    expect(getMemCacheMeta("etag-1")).toEqual({
      etag: 'W/"abc"',
      lastModified: "Wed, 01 Jan 2026 00:00:00 GMT",
      ts: Date.now()
    });
  });

  it("老调用方式（不传 meta）的条目返回 null", () => {
    setMemCache("etag-none", 1, 30_000);
    expect(getMemCacheMeta("etag-none")).toBeNull();
  });

  it("数据过期后元数据仍保留（304 协商要用），覆盖数据时一起清", () => {
    setMemCache("etag-exp", 1, 1000, { etag: '"v1"' });
    vi.advanceTimersByTime(1000);
    expect(getMemCache("etag-exp")).toBeNull();
    expect(getMemCacheMeta("etag-exp")?.etag).toBe('"v1"');
    // 覆盖数据但没给新 meta：旧 ETag 必须一起清（否则会拿旧校验器问新数据）
    setMemCache("etag-exp", 2, 1000);
    expect(getMemCacheMeta("etag-exp")).toBeNull();
  });

  it("invalidateCache / invalidatePath 连元数据一起清", () => {
    setMemCache(makeKey("album", { id: 1 }), { a: 1 }, 30_000, { etag: '"a1"' });
    setMemCache(makeKey("album", { id: 2 }), { a: 2 }, 30_000, { etag: '"a2"' });
    setMemCache(makeKey("albumDownload", { id: 3 }), "keep", 30_000, { etag: '"d3"' });
    expect(invalidatePath("album")).toBe(2);
    expect(getMemCacheMeta(makeKey("album", { id: 1 }))).toBeNull();
    expect(getMemCacheMeta(makeKey("album", { id: 2 }))).toBeNull();
    expect(getMemCacheMeta(makeKey("albumDownload", { id: 3 }))?.etag).toBe('"d3"');
    invalidateCache(makeKey("albumDownload", { id: 3 }));
    expect(getMemCacheMeta(makeKey("albumDownload", { id: 3 }))).toBeNull();
  });
});

describe("singleFlight", () => {
  beforeEach(() => { clearMemCache(); });

  it("同 key 并发合流：只调一次 fn，两边拿到同一个 Promise / 同一结果引用", async () => {
    let calls = 0;
    let resolve!: (v: { v: number }) => void;
    const fn = () => {
      calls += 1;
      return new Promise<{ v: number }>((r) => { resolve = r; });
    };
    const p1 = singleFlight("sf-1", fn);
    const p2 = singleFlight("sf-1", fn);
    expect(calls).toBe(1);
    expect(p2).toBe(p1);
    const value = { v: 1 };
    resolve(value);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(value);
    expect(r2).toBe(value);
    expect(calls).toBe(1);
  });

  it("成功后从表里删掉，下一次调用重新执行", async () => {
    let calls = 0;
    const first = await singleFlight("sf-2", async () => { calls += 1; return calls; });
    const second = await singleFlight("sf-2", async () => { calls += 1; return calls; });
    expect([first, second]).toEqual([1, 2]);
  });

  it("失败后清理：并发方都收到同一个错误，下一次可重试", async () => {
    let calls = 0;
    const fail = () => {
      calls += 1;
      return Promise.reject(new Error("boom"));
    };
    const p1 = singleFlight("sf-3", fail);
    const p2 = singleFlight("sf-3", fail);
    expect(calls).toBe(1);
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");
    await expect(singleFlight("sf-3", async () => { calls += 1; return "ok"; })).resolves.toBe("ok");
    expect(calls).toBe(2);
  });

  it("fn 同步抛错也会清理（这个 key 不会永远卡住）", async () => {
    await expect(singleFlight("sf-4", () => { throw new Error("sync-boom"); })).rejects.toThrow("sync-boom");
    await expect(singleFlight("sf-4", async () => "recovered")).resolves.toBe("recovered");
  });

  it("不同 key 互不影响", async () => {
    const seen: string[] = [];
    const a = singleFlight("sf-a", async () => { seen.push("a"); return "A"; });
    const b = singleFlight("sf-b", async () => { seen.push("b"); return "B"; });
    expect(await a).toBe("A");
    expect(await b).toBe("B");
    expect(seen.sort()).toEqual(["a", "b"]);
  });
});
