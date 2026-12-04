import { describe, expect, it } from "vitest";
import { RATIO_MAX, RATIO_MIN, chapterEstimate, pageWindow, ratioPct } from "./readerWindow";

describe("ratioPct：每页占位比例（--jm-ar）", () => {
  it("普通页：1200×1800 → 150", () => {
    expect(ratioPct(1200, 1800)).toBe(150);
  });

  it("条漫长条页必须收（旧实现 400% 上限会整页丢弃 → 占位盒塌陷 → 卡页）", () => {
    expect(ratioPct(800, 8000)).toBe(1000);
    expect(ratioPct(720, 12000)).toBe(1666.7);
    // 正好落在旧上限之外、新上限之内
    expect(ratioPct(300, 2400)).toBe(800);
  });

  it("横向跨页也必须收（旧实现 60% 下限会丢）", () => {
    expect(ratioPct(1600, 900)).toBe(56.3);
    expect(ratioPct(2000, 1000)).toBe(50);
  });

  it("坏数据返回 null：尺寸缺失 / 0 / 负 / 超出合理区间", () => {
    expect(ratioPct(0, 1200)).toBeNull();
    expect(ratioPct(1200, 0)).toBeNull();
    expect(ratioPct(-100, 1200)).toBeNull();
    expect(ratioPct(undefined, 1200)).toBeNull();
    expect(ratioPct(Number.NaN, 1200)).toBeNull();
    expect(ratioPct(1200, 1200 * (RATIO_MAX / 100) + 10)).toBeNull();
    expect(ratioPct(1200, 1200 * (RATIO_MIN / 100) - 10)).toBeNull();
  });
});

describe("pageWindow：连续模式的渲染窗口", () => {
  it("中间页：前后各取 ahead / behind", () => {
    expect(pageWindow(10, 40, 4, 2)).toEqual({ from: 8, to: 14 });
  });

  it("第一页不能有负下标", () => {
    expect(pageWindow(0, 40, 4, 2)).toEqual({ from: 0, to: 4 });
  });

  it("最后一页不能越界（越界会让尾部一页都不挂）", () => {
    expect(pageWindow(39, 40, 4, 2)).toEqual({ from: 37, to: 39 });
  });

  it("空章节返回空区间", () => {
    expect(pageWindow(0, 0, 4, 2)).toEqual({ from: 0, to: -1 });
  });

  it("下标出界（跳页输入/页码漂移）夹回两端，不抛异常", () => {
    expect(pageWindow(99, 40, 4, 2)).toEqual({ from: 37, to: 39 });
    expect(pageWindow(-5, 40, 4, 2)).toEqual({ from: 0, to: 4 });
  });

  it("低配窗口更小，但窗口里永远包含当前页", () => {
    const w = pageWindow(20, 40, 2, 1);
    expect(w).toEqual({ from: 19, to: 22 });
    expect(20).toBeGreaterThanOrEqual(w.from);
    expect(20).toBeLessThanOrEqual(w.to);
  });
});

describe("chapterEstimate：还没挂过的页用什么比例撑高", () => {
  it("常规页：最后一页直接采用（与改造前一致）", () => {
    expect(chapterEstimate(139.5, [140, 150, 133])).toBe(133);
  });

  it("单张超长页（条漫中的一张）不许带偏整章估算", () => {
    expect(chapterEstimate(139.5, [140, 150, 900])).toBe(139.5);
  });

  it("单张横向跨页也不许带偏", () => {
    expect(chapterEstimate(140, [140, 145, 56])).toBe(140);
  });

  it("条漫成章（连续三页都在同一档非常规比例）→ 采纳中位数", () => {
    expect(chapterEstimate(139.5, [1180, 1250, 1200])).toBe(1200);
    expect(chapterEstimate(139.5, [55, 50, 52])).toBe(52);
  });

  it("非常规但三页不一致 → 保持原估算", () => {
    expect(chapterEstimate(139.5, [500, 900, 1400])).toBe(139.5);
  });

  it("没有样本 → 保持原值", () => {
    expect(chapterEstimate(139.5, [])).toBe(139.5);
  });
});
