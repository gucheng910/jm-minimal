import { describe, expect, it } from "vitest";
import {
  FAVORITE_BATCH,
  FAVORITE_PAGE_SIZE,
  favoriteBatchPlan,
  favoriteHasMore,
  mergeFavoritePage,
  parseFavoriteFolders
} from "./favoritesPage";

const album = (id: number) => ({ id, name: "a" + id }) as unknown as { id: number; name: string };

describe("parseFavoriteFolders：收藏夹列表", () => {
  it("标准响应：取 FID / name", () => {
    expect(parseFavoriteFolders([{ FID: "123", name: "画集" }, { fid: "456", fname: "单行本" }]))
      .toEqual([{ fid: "123", name: "画集" }, { fid: "456", name: "单行本" }]);
  });

  it("跳过脏数据：非对象 / 缺字段 / FID=0 / 重复 FID", () => {
    expect(parseFavoriteFolders([null, 1, "x", {}, { FID: "", name: "n" }, { FID: "0", name: "默认" },
      { FID: "7", name: "A" }, { FID: "7", name: "重复" }]))
      .toEqual([{ fid: "7", name: "A" }]);
  });

  it("不是数组 → 空列表（不抛）", () => {
    expect(parseFavoriteFolders(undefined)).toEqual([]);
    expect(parseFavoriteFolders({})).toEqual([]);
  });
});

describe("mergeFavoritePage：翻页合并", () => {
  it("按 id 去重、保持顺序", () => {
    const merged = mergeFavoritePage([album(1), album(2)], [album(2), album(3)]);
    expect(merged.map((x) => x.id)).toEqual([1, 2, 3]);
  });

  it("空页不改变列表", () => {
    expect(mergeFavoritePage([album(1)], []).map((x) => x.id)).toEqual([1]);
  });
});

describe("favoriteHasMore：还有没有下一页", () => {
  it("total 可信：按 total 判", () => {
    expect(favoriteHasMore(20, 87, 20)).toBe(true);
    expect(favoriteHasMore(87, 87, 20)).toBe(false);
  });

  it("total 缺失/为 0：满页就继续", () => {
    expect(favoriteHasMore(20, 0, FAVORITE_PAGE_SIZE)).toBe(true);
    expect(favoriteHasMore(30, Number.NaN, 10)).toBe(false);
  });

  it("本页没有数据 → 一定没有下一页（防死循环）", () => {
    expect(favoriteHasMore(20, 87, 0)).toBe(false);
  });
});

describe("favoriteBatchPlan：一次触发要取哪几页", () => {
  it("total=2000 第 1 次：从第 1 页起并发取一批（3 页），不越过剩余量", () => {
    expect(FAVORITE_BATCH).toBe(3);
    expect(favoriteBatchPlan(0, 2000, 0)).toEqual({ pages: [1, 2, 3] });
    expect(favoriteBatchPlan(60, 2000, 20)).toEqual({ pages: [4, 5, 6] });
    // 只剩最后一页：只取第 100 页
    expect(favoriteBatchPlan(1980, 2000, 20)).toEqual({ pages: [100] });
  });

  it("尾页不足 20 条 → 到底，不再取页", () => {
    // total 未知时只认上一页长度；total 可信时这条尾页同样是尽头
    expect(favoriteBatchPlan(40, 0, 5)).toEqual({ pages: [] });
    expect(favoriteBatchPlan(1985, 2000, 5)).toEqual({ pages: [] });
  });

  it("total 未知（0 / NaN）+ 上一页满 20 条 → 继续取下一批", () => {
    expect(favoriteBatchPlan(20, 0, FAVORITE_PAGE_SIZE)).toEqual({ pages: [2, 3, 4] });
    expect(favoriteBatchPlan(20, Number.NaN, FAVORITE_PAGE_SIZE)).toEqual({ pages: [2, 3, 4] });
  });

  it("已到底：total 可信且已取满 → 空计划", () => {
    expect(favoriteBatchPlan(2000, 2000, 20)).toEqual({ pages: [] });
    expect(favoriteBatchPlan(60, 60, 20)).toEqual({ pages: [] });
  });

  it("total=0 且上一页是空页 → 到底（空收藏夹不会无限翻页）", () => {
    expect(favoriteBatchPlan(20, 0, 0)).toEqual({ pages: [] });
  });

  it("batch 参数可调，但同样受剩余量约束", () => {
    expect(favoriteBatchPlan(0, 2000, 0, 5)).toEqual({ pages: [1, 2, 3, 4, 5] });
    expect(favoriteBatchPlan(1980, 2000, 20, 5)).toEqual({ pages: [100] });
  });

  it("2000 本全量模拟：100 页每页只取 1 次，共 34 批（改前是 100 次串行往返）", () => {
    const TOTAL = 2000;
    let loaded = 0;
    let knownTotal = 0; // 首批回包才带回 total
    let lastPageLen = 0;
    let nextPage = 1;
    const requested: number[] = [];
    let batches = 0;
    while (nextPage <= TOTAL / FAVORITE_PAGE_SIZE) {
      const consumed = (nextPage - 1) * FAVORITE_PAGE_SIZE;
      const { pages } = favoriteBatchPlan(consumed, knownTotal, lastPageLen);
      if (pages.length === 0) break;
      batches += 1;
      for (const p of pages) {
        requested.push(p);
        loaded += Math.min(FAVORITE_PAGE_SIZE, TOTAL - (p - 1) * FAVORITE_PAGE_SIZE);
      }
      knownTotal = TOTAL;
      lastPageLen = Math.min(FAVORITE_PAGE_SIZE, TOTAL - (pages[pages.length - 1] - 1) * FAVORITE_PAGE_SIZE);
      nextPage = pages[pages.length - 1] + 1;
    }
    expect(loaded).toBe(TOTAL);
    expect(requested).toHaveLength(100); // 每页恰好一次，没有重复页码
    expect(new Set(requested).size).toBe(100);
    expect(batches).toBe(34); // 100 页按每批 3 页 = 34 个往返周期
  });
});
