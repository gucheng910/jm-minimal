import { describe, expect, it } from "vitest";
import {
  countAppearanceModified,
  normalizeAppearance,
  resetAppearance,
  DEFAULT_APPEARANCE,
} from "./appearance";

describe("normalizeAppearance：脏数据回落默认，绝不抛", () => {
  it("null / 非对象 / 空对象 → 默认", () => {
    expect(normalizeAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance("junk")).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance({})).toEqual(DEFAULT_APPEARANCE);
  });

  it("未知预设 id 回落 paper；custom 三色不齐则丢弃", () => {
    expect(normalizeAppearance({ presetId: "nope" }).presetId).toBe("paper");
    expect(normalizeAppearance({ presetId: "custom", custom: { bg: "#fff" } }).custom).toBeNull();
    const ok = normalizeAppearance({ presetId: "custom", custom: { bg: "#FFF", surface: "#eee", accent: "#123456" } });
    expect(ok.presetId).toBe("custom");
    expect(ok.custom).toEqual({ bg: "#ffffff", surface: "#eeeeee", accent: "#123456" });
  });

  it("背景规格钳位：kind 白名单、dim 夹在 0..0.85", () => {
    const c = normalizeAppearance({ appBg: { kind: "image", color: "red", imageId: "bg1", dim: 99 } });
    expect(c.appBg.kind).toBe("image");
    expect(c.appBg.color).toBe("#F2F0E5");
    expect(c.appBg.dim).toBe(0.85);
    const c2 = normalizeAppearance({ readerBg: { kind: "weird", dim: -1 } });
    expect(c2.readerBg.kind).toBe("none");
    expect(c2.readerBg.dim).toBe(0);
  });

  it("countAppearanceModified 与 reset", () => {
    expect(countAppearanceModified(DEFAULT_APPEARANCE)).toBe(0);
    const modified = normalizeAppearance({ presetId: "navy", fontStack: "serif", appBg: { kind: "color", color: "#123456" } });
    expect(countAppearanceModified(modified)).toBe(3);
    expect(countAppearanceModified(resetAppearance())).toBe(0);
  });
});
