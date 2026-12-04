import { describe, expect, it } from "vitest";
import {
  PAID_READ_NOTICE, READ_FAIL_NOTICE, emptyReadVerdict, prefetchReadId, resolveReadTarget
} from "./readFlow";
import type { AlbumDetail } from "./types";

const base = { id: 100, name: "测试" } as unknown as AlbumDetail;

describe("emptyReadVerdict：空正文时该说什么（不许把所有失败都说成「要付费」）", () => {
  it("付费未购 → 才是付费提示", () => {
    const d = { ...base, price: 30, purchased: false } as unknown as AlbumDetail;
    expect(emptyReadVerdict(d)).toEqual({ kind: "paid", message: PAID_READ_NOTICE });
  });

  it("免费作品取不到正文 → 说失败，不说付费（旧实现谎报付费的正是这一格）", () => {
    expect(emptyReadVerdict(base)).toEqual({ kind: "failed", message: READ_FAIL_NOTICE });
  });

  it("已购（purchased=\"0\" / 空串）取不到正文 → 说失败，不要求再买一次", () => {
    for (const purchased of ["0", "", "1", 1, true]) {
      const d = { ...base, price: 30, purchased } as unknown as AlbumDetail;
      expect(emptyReadVerdict(d).kind).toBe("failed");
    }
  });

  it("详情还没到（乐观快照没有 price/purchased）→ 不许判付费", () => {
    expect(emptyReadVerdict({ id: 1 } as unknown as AlbumDetail).kind).toBe("failed");
    expect(emptyReadVerdict(null).kind).toBe("failed");
  });
});

const seriesOf = (id: number | string, chapters: Array<{ id: number | string; name?: string; sort?: number | string }>) =>
  ({ id, series: chapters } as unknown as AlbumDetail);

describe("resolveReadTarget：点「立即阅读」到底读哪一话", () => {
  it("单本（没有目录）→ 就是它自己", () => {
    expect(resolveReadTarget(base)).toEqual({ id: "100", picked: false, chapter: null });
  });

  it("话级详情（id 就在目录里）→ 读这一话，不改详情", () => {
    const d = seriesOf(101, [{ id: 101, name: "第1话" }, { id: 102, name: "第2话" }]);
    expect(resolveReadTarget(d)).toEqual({ id: "101", picked: false, chapter: null });
  });

  it("书级详情（id 不在目录里）→ 落到第 1 话，并标记 picked", () => {
    const d = seriesOf(900, [{ id: 101, name: "第1话", sort: 1 }, { id: 102, name: "第2话", sort: 2 }]);
    const t = resolveReadTarget(d)!;
    expect(t.id).toBe("101");
    expect(t.picked).toBe(true);
    expect(t.chapter).toMatchObject({ id: 101 });
  });

  it("书级详情 + 足迹里有上次读到的话 → 接着那一话", () => {
    const d = seriesOf(900, [{ id: 101, sort: 1 }, { id: 102, sort: 2 }, { id: 103, sort: 3 }]);
    expect(resolveReadTarget(d, "102")!.id).toBe("102");
  });

  it("足迹里那一话已不在目录里（下架/换 id）→ 回第 1 话，不许返回空", () => {
    const d = seriesOf(900, [{ id: 101, sort: 1 }, { id: 102, sort: 2 }]);
    expect(resolveReadTarget(d, "999")!.id).toBe("101");
  });

  it("目录整本倒序（新话在前）→ 第 1 话是列表末项", () => {
    const d = seriesOf(900, [{ id: 103, sort: 3 }, { id: 102, sort: 2 }, { id: 101, sort: 1 }]);
    expect(resolveReadTarget(d)!.id).toBe("101");
  });

  it("话号缺失/全相等 → 按服务端给的顺序取首项", () => {
    expect(resolveReadTarget(seriesOf(900, [{ id: 201 }, { id: 202 }]))!.id).toBe("201");
    // 实测 id=1159383 的 48 话 sort 全是 1
    expect(resolveReadTarget(seriesOf(900, [{ id: 301, sort: 1 }, { id: 302, sort: 1 }]))!.id).toBe("301");
  });

  it("没有 id → null（调用方据此不切屏）", () => {
    expect(resolveReadTarget(null)).toBeNull();
    expect(resolveReadTarget({} as unknown as AlbumDetail)).toBeNull();
  });
});

describe("prefetchReadId：详情页要不要顺手预取正文", () => {
  it("免费单本 → 预取它自己", () => {
    expect(prefetchReadId({ ...base, series: [] } as unknown as AlbumDetail)).toBe("100");
  });

  it("付费未购 → 不预取（只会拿到空 images）", () => {
    expect(prefetchReadId({ ...base, price: 30, purchased: 0 } as unknown as AlbumDetail)).toBeNull();
  });

  it("已购付费 → 预取", () => {
    expect(prefetchReadId({ ...base, price: 30, purchased: "0" } as unknown as AlbumDetail)).toBe("100");
  });

  it("连载的书级详情 → 预取「点阅读会读的那一话」，不是书 id", () => {
    const d = seriesOf(900, [{ id: 101, sort: 1 }, { id: 102, sort: 2 }]);
    expect(prefetchReadId(d)).toBe("101");
    expect(prefetchReadId(d, "102")).toBe("102");
  });

  it("连载的话级详情 → 预取这一话", () => {
    expect(prefetchReadId(seriesOf(102, [{ id: 101 }, { id: 102 }]))).toBe("102");
  });

  it("没有 id 的残缺详情 → 不预取", () => {
    expect(prefetchReadId({} as unknown as AlbumDetail)).toBeNull();
    expect(prefetchReadId(null)).toBeNull();
    expect(prefetchReadId(undefined)).toBeNull();
  });
});
