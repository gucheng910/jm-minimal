import { UI_KEYS } from "./constants";

/**
 * 全局外观层（v3.18）：圆角 / 字号 / 疏密三个**全局刻度** + 一个**强调色**。
 *
 * ── 为什么要单独一层 ────────────────────────────────────────────
 * 改版前全站只有**一个**可配的主题维度（深/浅），而圆角、字号、间距、强调色全都写死在
 * `index.css` 里：85 个自定义控件里有 12 个是连续值，且全部挤在详情页 ——
 * 用户能调"这一页的封面多大"，却调不了"整个界面字大一点"。
 *
 * ── 三条纪律（与 detailStyle / readerStyle 同族）────────────────────
 *  1. **默认值 = 改造前的行为**，且默认下 `applyThemeScale` 把属性**删掉** ⇒
 *     没配过的用户 DOM 与改造前逐字一致（红线，有单测钉住）。
 *  2. 档位走 `data-*` 属性 + CSS 里**逐档写字面量**，不用 `var()` 传数字
 *     （compat 包目标是 WebView 57，`var()` 传数字行为不确定）。
 *  3. 令牌全部是**长度值**（px）而不是无单位数字 —— `var()` 传长度在老内核上是安全的，
 *     这也是这一层能直接改 `--fs-*` / `--r-*` 的前提。
 *
 * ── 与 CoreUiPage 的关系 ────────────────────────────────────────
 * 「自定义 UI」编辑器管的是**单个页面/区块**的结构与观感；这一层管的是**全局**的
 * 三个刻度与一个色。两者正交：全局字号放大后，详情页里"标题字号"那根滑块仍然是在
 * 全局基准上的再放大（CSS 变量天然相乘）。
 */

// ────────────────────────────────────────────────
// 轴 1-3：圆角 / 字号 / 疏密
// ────────────────────────────────────────────────
/** 全局圆角：锐利 ↔ 默认（= 现状）↔ 圆润 */
export type RadiusScale = "sharp" | "default" | "round";
/** 全局字号：小 ↔ 默认（= 现状）↔ 大 */
export type FontScale = "sm" | "default" | "lg";
/** 全局疏密：只动**页面级留白**（外壳内边距、分组间距），不动组件内边距 */
export type DensityScale = "compact" | "default" | "roomy";

/**
 * 强调色（6 套，精选而非取色器）。
 *
 * 为什么不给自由取色器：这套界面的气质来自"暖中性 + 单一墨色强调"。
 * 让用户随便挑一个颜色，很容易把橙色（已被明确赶出界面，只留在图标与启动图）、
 * 高饱和荧光色或低对比的灰粉配回来。给 6 个**在浅/暗两套底上都验过对比度**的色，
 * 怎么选都不会破坏整体观感 —— 这是"能自定义但怎么配都好看"的落地方式。
 */
export type AccentId = "ink" | "blue" | "green" | "red" | "purple" | "amber";

export interface ThemeScaleConfig {
  version: number;
  radius: RadiusScale;
  fontSize: FontScale;
  density: DensityScale;
  accent: AccentId;
}

export const THEME_SCALE_VERSION = 1;

export const DEFAULT_THEME_SCALE: ThemeScaleConfig = {
  version: THEME_SCALE_VERSION,
  radius: "default",
  fontSize: "default",
  density: "default",
  accent: "ink"
};

export interface ScaleOption<T extends string> {
  value: T;
  label: string;
  hint: string;
}

export const RADIUS_OPTIONS: ReadonlyArray<ScaleOption<RadiusScale>> = [
  { value: "sharp", label: "锐利", hint: "圆角收到 0–8px，界面更硬朗、更像工具" },
  { value: "default", label: "默认", hint: "与现在一致（4/8/12/16/20）" },
  { value: "round", label: "圆润", hint: "圆角放大一档（6/12/18/24/28），更柔和" }
];

export const FONT_OPTIONS: ReadonlyArray<ScaleOption<FontScale>> = [
  { value: "sm", label: "小", hint: "每档收 1–2px，一屏能多放一行" },
  { value: "default", label: "默认", hint: "与现在一致（11/12/13/14/15/16/20）" },
  { value: "lg", label: "大", hint: "每档放 1–2px，长文与老花眼更省力" }
];

export const DENSITY_OPTIONS: ReadonlyArray<ScaleOption<DensityScale>> = [
  { value: "compact", label: "紧凑", hint: "页面左右留白 20 → 12px，分组间距 16 → 12px" },
  { value: "default", label: "默认", hint: "与现在一致（左右 20px / 分组 16px）" },
  { value: "roomy", label: "宽松", hint: "页面左右留白 20 → 24px，分组间距 16 → 24px" }
];

export const ACCENT_OPTIONS: ReadonlyArray<{ value: AccentId; label: string; hint: string }> = [
  { value: "ink", label: "墨色", hint: "与现在一致：选中与主操作只用墨色" },
  { value: "blue", label: "靛蓝", hint: "冷静、偏工具感（链接色同族）" },
  { value: "green", label: "苔绿", hint: "克制、低饱和，与纸色最贴" },
  { value: "red", label: "砖红", hint: "最醒目的一档，用在主按钮上会很有存在感" },
  { value: "purple", label: "藕紫", hint: "偏文雅，适合长文阅读" },
  { value: "amber", label: "琥珀", hint: "暖色，与纸色底同调（注意：不是品牌橙）" }
];

// ────────────────────────────────────────────────
// 预设（第 3 步：一键套用）
// ────────────────────────────────────────────────
export interface ThemePreset {
  id: string;
  label: string;
  hint: string;
  cfg: Pick<ThemeScaleConfig, "radius" | "fontSize" | "density" | "accent">;
}

export const THEME_PRESETS: ReadonlyArray<ThemePreset> = [
  {
    id: "default",
    label: "默认",
    hint: "纸色底 + 墨色强调 + 标准圆角字号",
    cfg: { radius: "default", fontSize: "default", density: "default", accent: "ink" }
  },
  {
    id: "compact",
    label: "紧凑",
    hint: "小字 + 紧凑留白 + 锐利圆角：一屏装下最多信息",
    cfg: { radius: "sharp", fontSize: "sm", density: "compact", accent: "ink" }
  },
  {
    id: "soft",
    label: "圆润",
    hint: "大圆角 + 标准字号：更柔和、更有「应用感」",
    cfg: { radius: "round", fontSize: "default", density: "default", accent: "ink" }
  },
  {
    id: "large",
    label: "大字",
    hint: "字号放大一档 + 宽松留白：长文与老花眼友好",
    cfg: { radius: "default", fontSize: "lg", density: "roomy", accent: "ink" }
  },
  {
    id: "night",
    label: "夜间",
    hint: "藕紫强调 + 圆润 + 标准字号（深色模式请另外打开）",
    cfg: { radius: "round", fontSize: "default", density: "default", accent: "purple" }
  }
];

// ────────────────────────────────────────────────
// 归一化 / 查询 / 编辑
// ────────────────────────────────────────────────
function pick<T extends string>(v: unknown, allowed: ReadonlyArray<T>, dflt: T): T {
  return typeof v === "string" && (allowed as ReadonlyArray<string>).indexOf(v) >= 0 ? (v as T) : dflt;
}

export function normalizeThemeScale(raw: unknown): ThemeScaleConfig {
  const src = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Partial<ThemeScaleConfig>;
  return {
    version: THEME_SCALE_VERSION,
    radius: pick(src.radius, RADIUS_OPTIONS.map((o) => o.value), DEFAULT_THEME_SCALE.radius),
    fontSize: pick(src.fontSize, FONT_OPTIONS.map((o) => o.value), DEFAULT_THEME_SCALE.fontSize),
    density: pick(src.density, DENSITY_OPTIONS.map((o) => o.value), DEFAULT_THEME_SCALE.density),
    accent: pick(src.accent, ACCENT_OPTIONS.map((o) => o.value), DEFAULT_THEME_SCALE.accent)
  };
}

export function isThemeScaleModified(cfg: ThemeScaleConfig): boolean {
  return cfg.radius !== DEFAULT_THEME_SCALE.radius
    || cfg.fontSize !== DEFAULT_THEME_SCALE.fontSize
    || cfg.density !== DEFAULT_THEME_SCALE.density
    || cfg.accent !== DEFAULT_THEME_SCALE.accent;
}

export type ThemeScaleKey = "radius" | "fontSize" | "density" | "accent";

/** 某一项是否是默认值（面板据此决定要不要画「单项复位 ↺」） */
export function isThemeScaleKeyDefault(cfg: ThemeScaleConfig, key: ThemeScaleKey): boolean {
  return cfg[key] === DEFAULT_THEME_SCALE[key];
}

/** 改过几项（设置页那一行的「已改 N 项」；0 = 显示"默认"） */
export function countThemeScaleModified(cfg: ThemeScaleConfig): number {
  return (["radius", "fontSize", "density", "accent"] as ThemeScaleKey[])
    .filter((k) => cfg[k] !== DEFAULT_THEME_SCALE[k]).length;
}

export function setThemeScale<K extends ThemeScaleKey>(
  cfg: ThemeScaleConfig,
  key: K,
  value: ThemeScaleConfig[K]
): ThemeScaleConfig {
  if (cfg[key] === value) return cfg;   // 值没变 → 原引用（省一次重渲染 + 一次落盘）
  return { ...cfg, version: THEME_SCALE_VERSION, [key]: value };
}

export function resetThemeScaleKey(cfg: ThemeScaleConfig, key: ThemeScaleKey): ThemeScaleConfig {
  return setThemeScale(cfg, key, DEFAULT_THEME_SCALE[key] as ThemeScaleConfig[ThemeScaleKey]);
}

export function resetThemeScale(): ThemeScaleConfig {
  return { ...DEFAULT_THEME_SCALE };
}

/** 套用预设（只改四个外观键，不动 version 之外的任何东西） */
export function applyThemePreset(preset: ThemePreset): ThemeScaleConfig {
  return { ...DEFAULT_THEME_SCALE, ...preset.cfg, version: THEME_SCALE_VERSION };
}

/** 当前配置命中哪个预设（面板上给那个按钮打勾） */
export function matchThemePreset(cfg: ThemeScaleConfig): string | null {
  const hit = THEME_PRESETS.find((p) =>
    p.cfg.radius === cfg.radius && p.cfg.fontSize === cfg.fontSize
    && p.cfg.density === cfg.density && p.cfg.accent === cfg.accent);
  return hit ? hit.id : null;
}

// ────────────────────────────────────────────────
// 应用到 DOM
// ────────────────────────────────────────────────
/**
 * 把四个刻度写到 `<html>` 上。
 *
 * ⚠️ 默认值一律 `removeAttribute` —— "没配过"的状态就是**属性不存在**。这条与
 * `core/readerStyle.applyReaderStyle` 逐字同构，也是"默认零 DOM 差异"红线的实现方式。
 */
export function applyThemeScale(cfg: ThemeScaleConfig): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const set = (attr: string, value: string, dflt: string) => {
    if (value === dflt) root.removeAttribute(attr);
    else root.setAttribute(attr, value);
  };
  set("data-scale-radius", cfg.radius, DEFAULT_THEME_SCALE.radius);
  set("data-scale-font", cfg.fontSize, DEFAULT_THEME_SCALE.fontSize);
  set("data-scale-density", cfg.density, DEFAULT_THEME_SCALE.density);
  set("data-accent", cfg.accent, DEFAULT_THEME_SCALE.accent);
}

// ────────────────────────────────────────────────
// 持久化
// ────────────────────────────────────────────────
export function loadThemeScale(): ThemeScaleConfig {
  try {
    const raw = localStorage.getItem(UI_KEYS.themeScale);
    if (!raw) return resetThemeScale();
    return normalizeThemeScale(JSON.parse(raw));
  } catch {
    // JSON 坏了 / 隐私模式禁用 localStorage → 回默认，绝不抛
    return resetThemeScale();
  }
}

export function saveThemeScale(cfg: ThemeScaleConfig): void {
  try {
    localStorage.setItem(UI_KEYS.themeScale, JSON.stringify(normalizeThemeScale(cfg)));
  } catch { /* 隐私模式：本次会话内仍生效 */ }
}

// ────────────────────────────────────────────────
// 导入 / 导出（第 3 步：把整套外观搬走）
// ────────────────────────────────────────────────
/**
 * 备份内容 = **7 个 UI 存储键的原始 JSON**（6 个既有层 + 本层）。
 *
 * 刻意只搬"外观类"的键：`history` / `searchHistory` / `hostConfigCache`（线路配置）
 * 这些是**数据与偏好**，导出外观时不该一并带走 —— 发给别人就等于泄露了阅读记录、
 * 还会把对方正在用的线路覆盖掉。
 */
export const THEME_BUNDLE_KEYS: ReadonlyArray<string> = [
  UI_KEYS.theme,
  UI_KEYS.detailLayout,
  UI_KEYS.detailStyle,
  UI_KEYS.listLayout,
  UI_KEYS.chromeLayout,
  UI_KEYS.readerStyle,
  UI_KEYS.themeScale,
  UI_KEYS.appearance
];

export interface ThemeBundle {
  kind: "jmclient-ui";
  version: number;
  exportedAt: string;
  values: Record<string, string>;
}

export function exportThemeBundle(): string {
  const values: Record<string, string> = {};
  for (const key of THEME_BUNDLE_KEYS) {
    try {
      const v = localStorage.getItem(key);
      if (v !== null) values[key] = v;
    } catch { /* ignore */ }
  }
  const bundle: ThemeBundle = {
    kind: "jmclient-ui",
    version: 1,
    exportedAt: new Date().toISOString(),
    values
  };
  return JSON.stringify(bundle, null, 2);
}

export interface ImportResult {
  ok: boolean;
  /** 成功时是写入了几个键；失败时是给人看的原因 */
  detail: string;
}

/**
 * 导入：只认本层导出的包（`kind` 必须对得上），逐键写回 localStorage。
 *
 * ⚠️ 不做"严格校验每一项"：这 6 个层**都在读取时自愈**（normalizeXxx），
 * 脏值进去只会被当成默认值 —— 与其在这里重写六份校验，不如相信那六层既有的不变量。
 * 但键名必须在我们自己的白名单里，绝不按包里的键名去写（否则一个恶意 JSON 就能写任意 key）。
 */
export function importThemeBundle(json: string): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, detail: "不是合法的 JSON" };
  }
  const bundle = parsed as Partial<ThemeBundle>;
  if (!bundle || bundle.kind !== "jmclient-ui" || typeof bundle.values !== "object" || !bundle.values) {
    return { ok: false, detail: "不是本应用导出的外观备份" };
  }
  let n = 0;
  for (const key of THEME_BUNDLE_KEYS) {
    const v = (bundle.values as Record<string, unknown>)[key];
    if (typeof v !== "string") continue;
    try {
      localStorage.setItem(key, v);
      n += 1;
    } catch { /* 隐私模式：跳过这一项 */ }
  }
  if (n === 0) return { ok: false, detail: "备份里没有可用的外观项" };
  return { ok: true, detail: "已恢复 " + n + " 项" };
}
