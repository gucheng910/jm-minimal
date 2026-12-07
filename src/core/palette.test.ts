import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  derivePalette,
  ensureContrast,
  hexToHsl,
  hslToHex,
  mixHex,
  normalizeHex,
  shiftLightness,
} from "./palette";

describe("normalizeHex / HSL 往返", () => {
  it("接受 #rgb、#rrggbb 与无 # 前缀，统一小写长式", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("#A1B2C3")).toBe("#a1b2c3");
    expect(normalizeHex("a1b2c3")).toBe("#a1b2c3");
    expect(normalizeHex("#ab")).toBeNull();
    expect(normalizeHex("red")).toBeNull();
    expect(normalizeHex("")).toBeNull();
  });

  it("hex→hsl→hex 往返误差 ≤1（通道级）", () => {
    for (const hex of ["#f2f0e5", "#100f0f", "#7c3aed", "#1f7a5c", "#b23a48"]) {
      const hsl = hexToHsl(hex) as { h: number; s: number; l: number };
      const back = hslToHex(hsl.h, hsl.s, hsl.l);
      const d = (i: number) => Math.abs(parseInt(hex.slice(i, i + 2), 16) - parseInt(back.slice(i, i + 2), 16));
      expect(Math.max(d(1), d(3), d(5))).toBeLessThanOrEqual(1);
    }
  });
});

describe("contrastRatio / ensureContrast", () => {
  it("黑白对比 21、同色为 1", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 0);
    expect(contrastRatio("#808080", "#808080")).toBe(1);
  });

  it("已达标原样返回，不达标往远离背景明度的方向推到达标", () => {
    const good = "#171512";
    expect(ensureContrast(good, "#f2f0e5", 4.5)).toBe(good);
    const fixed = ensureContrast("#9a958a", "#f2f0e5", 4.5);
    expect(contrastRatio(fixed, "#f2f0e5")).toBeGreaterThanOrEqual(4.5);
    const fixedOnDark = ensureContrast("#5a564e", "#100f0f", 4.5);
    expect(contrastRatio(fixedOnDark, "#100f0f")).toBeGreaterThanOrEqual(4.5);
  });

  it("shiftLightness 与 mixHex 基本性质", () => {
    expect(hexToHsl(shiftLightness("#808080", 20))?.l).toBeGreaterThan(50);
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixHex("#000000", "#ffffff", 0)).toBe("#000000");
  });
});

describe("derivePalette：种子任意、承诺不破", () => {
  const seeds = [
    { bg: "#f2f0e5", surface: "#fbf9f2", accent: "#100f0f" },
    { bg: "#ffffff", surface: "#ffffff", accent: "#ff00ff" },
    { bg: "#efe6d0", surface: "#fff6e0", accent: "#6b4f1d" },
    { bg: "#0b1220", surface: "#131c2e", accent: "#9db8e8" },
    { bg: "#b8b8b8", surface: "#c6c6c6", accent: "#00ff00" },
  ];

  for (const dark of [false, true]) {
    it(dark ? "暗色模式种子承诺" : "亮色模式种子承诺", () => {
      for (const seed of seeds) {
        const p = derivePalette(seed, dark);
        expect(contrastRatio(p.ink, p.bg), JSON.stringify(seed)).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(p.ink, p.surface), JSON.stringify(seed)).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(p.ink2, p.bg), JSON.stringify(seed)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(p.brand, p.bg), JSON.stringify(seed)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(p.btnInk, p.brand), JSON.stringify(seed)).toBeGreaterThanOrEqual(4.5);
        expect(p.brandSoft.startsWith("rgba(")).toBe(true);
        expect(p.glass.startsWith("rgba(")).toBe(true);
      }
    });
  }

  it("中灰底色（7:1 物理不可达）：取可达最大值且 ≥4.5（诚实降级，不假报达标）", () => {
    const p = derivePalette({ bg: "#808080", surface: "#8a8a8a", accent: "#00ff00" }, false);
    expect(contrastRatio(p.ink, p.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.brand, p.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(p.btnInk, p.brand)).toBeGreaterThanOrEqual(4.5);
  });

  it("非法种子回落默认底色且不抛错", () => {
    const p = derivePalette({ bg: "not-a-color", surface: "", accent: "zzz" }, false);
    expect(p.bg).toBe("#f2f0e5");
    expect(contrastRatio(p.ink, p.bg)).toBeGreaterThanOrEqual(7);
    const d = derivePalette({ bg: "", surface: "", accent: "" }, true);
    expect(d.bg).toBe("#100f0f");
  });

  it("表面色与底色几乎同色时自动拉开（卡片能浮起来）", () => {
    const p = derivePalette({ bg: "#808080", surface: "#828282", accent: "#333333" }, false);
    expect(contrastRatio(p.bg, p.surface)).toBeGreaterThanOrEqual(1.06);
  });
});
