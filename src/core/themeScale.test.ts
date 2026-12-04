// @vitest-environment jsdom
/**
 * 全局外观层（core/themeScale）。
 *
 * 与 detailStyle / readerStyle 是同一套纪律，测试点也就同一组：
 *   · **默认 = 改造前的行为**，且默认下 DOM 里**没有**任何 `data-scale-*` / `data-accent`
 *     （红线：没配过的用户与改造前逐字一致）；
 *   · **脏数据单轴自愈**（坏的那一轴回默认，好的那一轴要保住）；
 *   · **导入导出**只碰外观键 —— 一个恶意/错误的包不能写任意 localStorage key。
 */
import { afterEach, describe, expect, it } from "vitest";
import { UI_KEYS } from "./constants";
import {
  ACCENT_OPTIONS,
  DEFAULT_THEME_SCALE,
  DENSITY_OPTIONS,
  FONT_OPTIONS,
  RADIUS_OPTIONS,
  THEME_BUNDLE_KEYS,
  THEME_PRESETS,
  THEME_SCALE_VERSION,
  applyThemePreset,
  applyThemeScale,
  countThemeScaleModified,
  exportThemeBundle,
  importThemeBundle,
  isThemeScaleKeyDefault,
  isThemeScaleModified,
  loadThemeScale,
  matchThemePreset,
  normalizeThemeScale,
  resetThemeScale,
  resetThemeScaleKey,
  saveThemeScale,
  setThemeScale
} from "./themeScale";

const ATTRS = ["data-scale-radius", "data-scale-font", "data-scale-density", "data-accent"];

afterEach(() => {
  localStorage.clear();
  // 属性挂在 <html> 上，不清会漏给下一个用例
  applyThemeScale(DEFAULT_THEME_SCALE);
});

describe("⓪ 默认 = 改造前（红线）", () => {
  it("四个轴的默认值就是现有界面的取值", () => {
    expect(DEFAULT_THEME_SCALE).toEqual({
      version: THEME_SCALE_VERSION,
      radius: "default",
      fontSize: "default",
      density: "default",
      accent: "ink"
    });
    expect(THEME_SCALE_VERSION).toBe(1);
  });

  it("默认配置不写任何 DOM 属性（属性不存在 = 与改造前一致）", () => {
    for (const a of ATTRS) document.documentElement.setAttribute(a, "stale");
    applyThemeScale(DEFAULT_THEME_SCALE);
    for (const a of ATTRS) expect(document.documentElement.hasAttribute(a)).toBe(false);
  });

  it("默认配置算作「未改动」", () => {
    expect(isThemeScaleModified(DEFAULT_THEME_SCALE)).toBe(false);
    expect(countThemeScaleModified(DEFAULT_THEME_SCALE)).toBe(0);
    expect(matchThemePreset(DEFAULT_THEME_SCALE)).toBe("default");
  });

  it("没有存过 / 存了坏 JSON → 一律回默认，不抛", () => {
    expect(loadThemeScale()).toEqual(DEFAULT_THEME_SCALE);
    localStorage.setItem(UI_KEYS.themeScale, "{不是JSON");
    expect(loadThemeScale()).toEqual(DEFAULT_THEME_SCALE);
  });
});

describe("① 归一化：坏的那一轴回默认，好的保住", () => {
  it("完全不是对象 → 回默认", () => {
    for (const bad of [null, undefined, "round", 42, []]) {
      expect(normalizeThemeScale(bad)).toEqual(DEFAULT_THEME_SCALE);
    }
  });

  it("单轴非法值只影响它自己", () => {
    const cfg = normalizeThemeScale({ radius: "超大", fontSize: "lg", density: "compact", accent: "neon" });
    expect(cfg).toEqual({
      version: THEME_SCALE_VERSION,
      radius: "default",     // 非法 → 回默认
      fontSize: "lg",        // 合法 → 保住
      density: "compact",
      accent: "ink"          // 非法 → 回默认
    });
  });

  it("近似值不算数（空串 / 大小写 / 数字都回默认）", () => {
    expect(normalizeThemeScale({ radius: "" }).radius).toBe("default");
    expect(normalizeThemeScale({ fontSize: "LG" }).fontSize).toBe("default");
    expect(normalizeThemeScale({ accent: 1 }).accent).toBe("ink");
  });

  it("归一化结果永远带当前版本号（旧数据升级）", () => {
    expect(normalizeThemeScale({ version: 0, radius: "round" }).version).toBe(THEME_SCALE_VERSION);
  });
});

describe("② 编辑：值没变就是原引用", () => {
  it("setThemeScale 同值 → 返回原对象", () => {
    const cfg = resetThemeScale();
    expect(setThemeScale(cfg, "radius", "default")).toBe(cfg);
  });

  it("setThemeScale 改值 → 新对象，其它轴不动", () => {
    const cfg = resetThemeScale();
    const next = setThemeScale(cfg, "accent", "blue");
    expect(next).not.toBe(cfg);
    expect(next.accent).toBe("blue");
    expect(next.radius).toBe("default");
    expect(cfg.accent).toBe("ink");   // 不改原对象（React 需要新引用）
  });

  it("单项复位只把那一轴拉回默认", () => {
    const cfg = setThemeScale(setThemeScale(resetThemeScale(), "radius", "round"), "fontSize", "lg");
    const back = resetThemeScaleKey(cfg, "radius");
    expect(back.radius).toBe("default");
    expect(back.fontSize).toBe("lg");
    expect(isThemeScaleKeyDefault(back, "radius")).toBe(true);
    expect(isThemeScaleKeyDefault(back, "fontSize")).toBe(false);
  });

  it("countThemeScaleModified 数的是「改了几轴」", () => {
    let cfg = resetThemeScale();
    cfg = setThemeScale(cfg, "radius", "sharp");
    cfg = setThemeScale(cfg, "density", "compact");
    expect(countThemeScaleModified(cfg)).toBe(2);
    expect(isThemeScaleModified(cfg)).toBe(true);
  });
});

describe("③ 应用到 DOM：非默认才写属性", () => {
  it("每一轴写成对应的 data-* 属性", () => {
    applyThemeScale({ version: 1, radius: "round", fontSize: "lg", density: "compact", accent: "purple" });
    const el = document.documentElement;
    expect(el.getAttribute("data-scale-radius")).toBe("round");
    expect(el.getAttribute("data-scale-font")).toBe("lg");
    expect(el.getAttribute("data-scale-density")).toBe("compact");
    expect(el.getAttribute("data-accent")).toBe("purple");
  });

  it("逐轴退回默认时，只有那一轴的属性消失（其余留在 DOM 上）", () => {
    applyThemeScale({ version: 1, radius: "round", fontSize: "lg", density: "default", accent: "blue" });
    expect(document.documentElement.hasAttribute("data-scale-density")).toBe(false);
    expect(document.documentElement.getAttribute("data-scale-font")).toBe("lg");
    expect(document.documentElement.getAttribute("data-accent")).toBe("blue");
  });
});

describe("④ 持久化往返", () => {
  it("save → load 原样回来", () => {
    const cfg = { version: 1, radius: "sharp", fontSize: "sm", density: "roomy", accent: "amber" } as const;
    saveThemeScale(cfg);
    expect(loadThemeScale()).toEqual(cfg);
  });

  it("落盘的是归一化后的值（脏值写进去也读得回来）", () => {
    localStorage.setItem(UI_KEYS.themeScale, JSON.stringify({ radius: "乱写", accent: "green" }));
    expect(loadThemeScale()).toEqual({ ...DEFAULT_THEME_SCALE, accent: "green" });
  });
});

describe("⑤ 预设", () => {
  it("每个预设都能被自己的配置命中（不打勾的按钮说明表里写错了）", () => {
    for (const p of THEME_PRESETS) {
      const cfg = applyThemePreset(p);
      expect(matchThemePreset(cfg)).toBe(p.id);
      expect(isThemeScaleModified(cfg)).toBe(p.id !== "default");
    }
  });

  it("预设 id 不重复、且第一个就是全默认", () => {
    expect(new Set(THEME_PRESETS.map((p) => p.id)).size).toBe(THEME_PRESETS.length);
    expect(THEME_PRESETS[0].id).toBe("default");
    expect(applyThemePreset(THEME_PRESETS[0])).toEqual(DEFAULT_THEME_SCALE);
  });

  it("微调过就不属于任何预设", () => {
    const cfg = setThemeScale(applyThemePreset(THEME_PRESETS[1]), "accent", "red");
    expect(matchThemePreset(cfg)).toBeNull();
  });

  it("每个轴至少两档、默认档在选项表里（否则面板上没有一个按钮是高亮的）", () => {
    for (const opt of [RADIUS_OPTIONS, FONT_OPTIONS, DENSITY_OPTIONS, ACCENT_OPTIONS]) {
      expect(opt.length).toBeGreaterThanOrEqual(2);
    }
    expect(RADIUS_OPTIONS.some((o) => o.value === "default")).toBe(true);
    expect(FONT_OPTIONS.some((o) => o.value === "default")).toBe(true);
    expect(DENSITY_OPTIONS.some((o) => o.value === "default")).toBe(true);
    expect(ACCENT_OPTIONS.some((o) => o.value === "ink")).toBe(true);
  });
});

describe("⑥ 导入导出：只搬外观，不搬数据与凭据", () => {
  it("导出的键全在白名单里，且不含阅读记录与线路配置", () => {
    localStorage.setItem(UI_KEYS.history, "[\"看了什么\"]");
    localStorage.setItem(UI_KEYS.searchHistory, "[\"搜了什么\"]");
    localStorage.setItem(UI_KEYS.hostConfigCache, "{\"line\":1}");
    saveThemeScale({ ...DEFAULT_THEME_SCALE, accent: "blue" });
    const bundle = JSON.parse(exportThemeBundle()) as { kind: string; values: Record<string, string> };
    expect(bundle.kind).toBe("jmclient-ui");
    for (const k of Object.keys(bundle.values)) expect(THEME_BUNDLE_KEYS).toContain(k);
    expect(bundle.values[UI_KEYS.history]).toBeUndefined();
    expect(bundle.values[UI_KEYS.searchHistory]).toBeUndefined();
    expect(bundle.values[UI_KEYS.hostConfigCache]).toBeUndefined();
    expect(bundle.values[UI_KEYS.themeScale]).toBeTruthy();
  });

  it("导出 → 清空 → 导入：外观恢复", () => {
    const cfg = { version: 1, radius: "round", fontSize: "lg", density: "roomy", accent: "green" } as const;
    saveThemeScale(cfg);
    const dump = exportThemeBundle();
    localStorage.clear();
    expect(loadThemeScale()).toEqual(DEFAULT_THEME_SCALE);
    const r = importThemeBundle(dump);
    expect(r.ok).toBe(true);
    expect(loadThemeScale()).toEqual(cfg);
  });

  it("非本应用的包一律拒绝（kind 对不上 / 不是 JSON / 没有 values）", () => {
    expect(importThemeBundle("not json").ok).toBe(false);
    expect(importThemeBundle(JSON.stringify({ kind: "other", values: {} })).ok).toBe(false);
    expect(importThemeBundle(JSON.stringify({ kind: "jmclient-ui" })).ok).toBe(false);
    expect(importThemeBundle(JSON.stringify({ kind: "jmclient-ui", values: {} })).ok).toBe(false);
  });

  it("包里的未知键不会被写进 localStorage（白名单之外的键一律忽略）", () => {
    const evil = JSON.stringify({
      kind: "jmclient-ui",
      version: 1,
      values: {
        [UI_KEYS.themeScale]: JSON.stringify({ accent: "red" }),
        "jmclient.someEvilKey": "x",
        [UI_KEYS.history]: "[\"被塞进来的记录\"]"
      }
    });
    const r = importThemeBundle(evil);
    expect(r.ok).toBe(true);
    expect(localStorage.getItem("jmclient.someEvilKey")).toBeNull();
    // history 不在外观白名单里，即使包里带上了也不会被写
    expect(localStorage.getItem(UI_KEYS.history)).toBeNull();
    expect(loadThemeScale().accent).toBe("red");
  });
});
