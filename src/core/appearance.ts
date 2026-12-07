/**
 * 全局外观（配色预设 / 自定义三色 / 字体栈 / 背景）—— 与 themeScale（圆角/字号/疏密/强调色）正交的另一层。
 *
 * 纪律与 themeScale 同族：默认值 = 现状（presetId=paper 且无背景/字体改动时 apply 什么都不写，
 * 没配过的用户 DOM 与改造前逐字一致）；自定义配色一律经 core/palette 派生并保证对比度下限，
 * 用户自由选种子色但配不出看不见的字。
 *
 * 背景图片存 IndexedDB（core/bgImageStore），配置里只存引用 id；低配机不启用图片背景。
 */
import { UI_KEYS } from "./constants";
import { derivePalette, hexToRgba, normalizeHex, shiftLightness } from "./palette";
import { getBgImage } from "./bgImageStore";
import { isLowFx } from "./lowfx";

export type BgKind = "none" | "color" | "image";

export interface BgSpec {
  kind: BgKind;
  /** kind=color 时的底色 */
  color: string;
  /** kind=image 时的 IndexedDB 图片 id */
  imageId: string | null;
  /** 图片之上的蒙版不透明度 0..0.85（保证文字对比，档位由 UI 给） */
  dim: number;
}

export type FontStackId = "sans" | "serif" | "rounded";

export interface AppearanceConfig {
  version: number;
  /** 预设 id（"paper" = 现状默认）；"custom" 表示用 custom 三色派生 */
  presetId: string;
  custom: { bg: string; surface: string; accent: string } | null;
  fontStack: FontStackId;
  appBg: BgSpec;
  readerBg: BgSpec;
}

export const APPEARANCE_VERSION = 1;

const defaultBg = (color: string): BgSpec => ({ kind: "none", color, imageId: null, dim: 0.45 });

export const DEFAULT_APPEARANCE: AppearanceConfig = {
  version: APPEARANCE_VERSION,
  presetId: "paper",
  custom: null,
  fontStack: "sans",
  appBg: defaultBg("#F2F0E5"),
  readerBg: defaultBg("#100F0F"),
};

export interface AppearancePreset {
  id: string;
  label: string;
  hint: string;
  light: { bg: string; surface: string; accent: string };
  dark: { bg: string; surface: string; accent: string };
}

export const APPEARANCE_PRESETS: ReadonlyArray<AppearancePreset> = [
  {
    id: "paper", label: "纸墨（原版）", hint: "暖纸底 + 墨色强调，和现在一致",
    light: { bg: "#f2f0e5", surface: "#fbf9f2", accent: "#100f0f" },
    dark: { bg: "#100f0f", surface: "#211f1d", accent: "#cecdc3" },
  },
  {
    id: "oled", label: "深夜纯黑", hint: "暗色模式纯黑省电，亮色同纸墨",
    light: { bg: "#f2f0e5", surface: "#fbf9f2", accent: "#100f0f" },
    dark: { bg: "#000000", surface: "#0a0a0a", accent: "#e8e6df" },
  },
  {
    id: "warm", label: "暖黄护眼", hint: "全站偏暖，降低晚间刺眼感",
    light: { bg: "#f7ecd2", surface: "#fff6e0", accent: "#6b4f1d" },
    dark: { bg: "#171106", surface: "#221a0c", accent: "#e8d9b0" },
  },
  {
    id: "navy", label: "海军蓝", hint: "冷色工具感，亮暗都偏蓝灰",
    light: { bg: "#eef1f6", surface: "#ffffff", accent: "#2b4c9b" },
    dark: { bg: "#0b1220", surface: "#131c2e", accent: "#9db8e8" },
  },
  {
    id: "sakura", label: "樱粉", hint: "浅粉底 + 玫瑰强调，轻柔不艳",
    light: { bg: "#fbf0f2", surface: "#fff7f9", accent: "#b23a48" },
    dark: { bg: "#1d0f14", surface: "#29161e", accent: "#f2a7b8" },
  },
  {
    id: "mint", label: "薄荷", hint: "青绿底白卡，清爽的阅读环境",
    light: { bg: "#eff5f0", surface: "#ffffff", accent: "#1f7a5c" },
    dark: { bg: "#0c1712", surface: "#122019", accent: "#7fd1ae" },
  },
];

export function presetById(id: string): AppearancePreset | null {
  return APPEARANCE_PRESETS.find((p) => p.id === id) ?? null;
}

/** 字体栈三档（只切系统字体栈，不下载任何字体文件——离线与包体双保） */
export const FONT_STACKS: Record<FontStackId, string | null> = {
  sans: null,
  serif: '"Songti SC","STSong","SimSun","Noto Serif CJK SC","Source Han Serif SC",serif',
  rounded: '"PingFang SC","Hiragino Maru Gothic ProN","Microsoft YaHei",sans-serif',
};

export const FONT_STACK_OPTIONS: ReadonlyArray<{ value: FontStackId; label: string; hint: string }> = [
  { value: "sans", label: "系统无衬线", hint: "与现在一致" },
  { value: "serif", label: "衬线", hint: "宋体类栈，长文更有书卷气" },
  { value: "rounded", label: "圆体", hint: "圆润字形，轻量亲切（跟随系统圆体栈）" },
];

export const BG_DIM_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0.25, label: "浅" },
  { value: 0.45, label: "适中" },
  { value: 0.65, label: "深" },
];

function normalizeBg(raw: unknown, defaultColor: string): BgSpec {
  const d = defaultBg(defaultColor);
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Partial<BgSpec>;
  const kind: BgKind = r.kind === "color" || r.kind === "image" ? r.kind : "none";
  const color = normalizeHex(String(r.color ?? "")) || defaultColor;
  const imageId = typeof r.imageId === "string" && r.imageId ? r.imageId : null;
  const dimRaw = typeof r.dim === "number" && Number.isFinite(r.dim) ? r.dim : 0.45;
  const dim = Math.min(0.85, Math.max(0, dimRaw));
  return { kind, color, imageId, dim };
}

export function normalizeAppearance(raw: unknown): AppearanceConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_APPEARANCE };
  const r = raw as Partial<AppearanceConfig>;
  const presetId = typeof r.presetId === "string" && (r.presetId === "custom" || presetById(r.presetId)) ? r.presetId : "paper";
  let custom: AppearanceConfig["custom"] = null;
  if (r.custom && typeof r.custom === "object") {
    const c = r.custom as Partial<{ bg: string; surface: string; accent: string }>;
    const bg = normalizeHex(String(c.bg ?? ""));
    const surface = normalizeHex(String(c.surface ?? ""));
    const accent = normalizeHex(String(c.accent ?? ""));
    if (bg && surface && accent) custom = { bg, surface, accent };
  }
  const fontStack: FontStackId = r.fontStack === "serif" || r.fontStack === "rounded" ? r.fontStack : "sans";
  return {
    version: APPEARANCE_VERSION,
    presetId,
    custom,
    fontStack,
    appBg: normalizeBg(r.appBg, "#F2F0E5"),
    readerBg: normalizeBg(r.readerBg, "#100F0F"),
  };
}

export function loadAppearance(): AppearanceConfig {
  try {
    const raw = localStorage.getItem(UI_KEYS.appearance);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return normalizeAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(cfg: AppearanceConfig): void {
  try {
    localStorage.setItem(UI_KEYS.appearance, JSON.stringify(normalizeAppearance(cfg)));
  } catch { /* 隐私模式：本次会话内仍生效 */ }
}

export function resetAppearance(): AppearanceConfig {
  return { ...DEFAULT_APPEARANCE, appBg: defaultBg("#F2F0E5"), readerBg: defaultBg("#100F0F") };
}

/** 是否偏离默认（面板角标与「已改」圆点用） */
export function countAppearanceModified(cfg: AppearanceConfig): number {
  let n = 0;
  if (cfg.presetId !== "paper") n += 1;
  if (cfg.fontStack !== "sans") n += 1;
  if (cfg.appBg.kind !== "none") n += 1;
  if (cfg.readerBg.kind !== "none") n += 1;
  return n;
}

// ────────────────────────────────────────────────
// 应用到 DOM（CSS 变量注入 + 背景层）
// ────────────────────────────────────────────────

const PALETTE_VARS = [
  "--bg", "--bg-fade", "--surface", "--surface-2", "--ink", "--ink-2", "--ink-3",
  "--line", "--line-strong", "--brand", "--brand-deep", "--brand-soft",
  "--link", "--btn-ink", "--thumb-a", "--thumb-b", "--thumb-fill", "--glass",
] as const;

let appBgUrl: string | null = null;
let readerBgUrl: string | null = null;
let applySeq = 0;

async function loadBgUrl(spec: BgSpec): Promise<string | null> {
  if (spec.kind !== "image" || !spec.imageId) return null;
  if (isLowFx()) return null;
  try {
    const blob = await getBgImage(spec.imageId);
    return blob ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  }
}

function revokeAllBgUrls(): void {
  if (appBgUrl) { URL.revokeObjectURL(appBgUrl); appBgUrl = null; }
  if (readerBgUrl) { URL.revokeObjectURL(readerBgUrl); readerBgUrl = null; }
}

/**
 * 把外观写到 DOM：调色板变量（内联 style 覆盖 :root）、字体栈、两处背景层。
 * 默认配置下把所有本层写的变量/背景全部摘掉（与没配过逐字一致，红线）。
 * 主线题切换时由调用方在 data-theme 落定后重新调用本函数（暗/亮派生不同套）。
 */
export function applyAppearance(cfg: AppearanceConfig): void {
  if (typeof document === "undefined") return;
  const rootEl = document.documentElement;
  const seq = ++applySeq;
  const isDefault = cfg.presetId === "paper" && !cfg.custom && cfg.fontStack === "sans"
    && cfg.appBg.kind === "none" && cfg.readerBg.kind === "none";
  if (isDefault) {
    for (const v of PALETTE_VARS) rootEl.style.removeProperty(v);
    rootEl.style.removeProperty("--field-bg");
    rootEl.style.removeProperty("--font");
    rootEl.style.removeProperty("--reader-bg");
    rootEl.style.removeProperty("--reader-bg-shorthand");
    rootEl.style.backgroundImage = "";
    rootEl.style.backgroundSize = "";
    rootEl.style.backgroundPosition = "";
    rootEl.style.backgroundAttachment = "";
    revokeAllBgUrls();
    return;
  }
  const dark = rootEl.getAttribute("data-theme") === "dark";
  // 自定义三色只存一套「亮色种子」：暗色模式由它向下移明度生成暗种子（一个取色器喂亮暗两套）；
  // 预设两套各自写明，不走这个变换。
  const customSeed = cfg.custom;
  const seed = cfg.presetId === "custom" && customSeed
    ? dark
      ? {
          bg: shiftLightness(customSeed.bg, -78),
          surface: shiftLightness(customSeed.surface, -72),
          accent: shiftLightness(customSeed.accent, 25),
        }
      : customSeed
    : ((presetById(cfg.presetId) || APPEARANCE_PRESETS[0])[dark ? "dark" : "light"]);
  const pal = derivePalette(seed, dark);
  const set = (name: string, value: string) => { rootEl.style.setProperty(name, value); };
  set("--bg", pal.bg);
  set("--bg-fade", pal.bgFade);
  set("--surface", pal.surface);
  set("--surface-2", pal.surface2);
  set("--field-bg", pal.surface2);
  set("--ink", pal.ink);
  set("--ink-2", pal.ink2);
  set("--ink-3", pal.ink3);
  set("--line", pal.line);
  set("--line-strong", pal.lineStrong);
  set("--brand", pal.brand);
  set("--brand-deep", pal.brandDeep);
  set("--brand-soft", pal.brandSoft);
  set("--link", pal.link);
  set("--btn-ink", pal.btnInk);
  set("--thumb-a", pal.thumbA);
  set("--thumb-b", pal.thumbB);
  set("--thumb-fill", pal.thumbFill);
  set("--glass", pal.glass);

  const font = FONT_STACKS[cfg.fontStack];
  if (font) set("--font", font);
  else rootEl.style.removeProperty("--font");

  if (cfg.readerBg.kind === "color") set("--reader-bg", normalizeHex(cfg.readerBg.color) || pal.bg);
  else rootEl.style.removeProperty("--reader-bg");

  // 背景图片层（异步取 Blob；seq 守卫防止过期结果覆盖新配置）
  void (async () => {
    const [nextAppUrl, nextReaderUrl] = await Promise.all([
      loadBgUrl(cfg.appBg),
      cfg.readerBg.imageId && cfg.readerBg.imageId === cfg.appBg.imageId
        ? loadBgUrl(cfg.readerBg)
        : loadBgUrl(cfg.readerBg),
    ]);
    if (seq !== applySeq) {
      if (nextAppUrl && nextAppUrl !== appBgUrl) URL.revokeObjectURL(nextAppUrl);
      if (nextReaderUrl && nextReaderUrl !== readerBgUrl && nextReaderUrl !== nextAppUrl) URL.revokeObjectURL(nextReaderUrl);
      return;
    }
    if (appBgUrl && appBgUrl !== nextAppUrl) URL.revokeObjectURL(appBgUrl);
    if (readerBgUrl && readerBgUrl !== nextReaderUrl && readerBgUrl !== nextAppUrl) URL.revokeObjectURL(readerBgUrl);
    appBgUrl = nextAppUrl;
    readerBgUrl = nextReaderUrl;
    if (nextAppUrl) {
      const scrim = hexToRgba(pal.bg, cfg.appBg.dim);
      rootEl.style.backgroundImage = "linear-gradient(" + scrim + "," + scrim + "), url(" + nextAppUrl + ")";
      rootEl.style.backgroundSize = "cover, cover";
      rootEl.style.backgroundPosition = "center";
      rootEl.style.backgroundAttachment = "fixed";
    } else {
      rootEl.style.backgroundImage = "";
      rootEl.style.backgroundSize = "";
      rootEl.style.backgroundPosition = "";
      rootEl.style.backgroundAttachment = "";
    }
    if (nextReaderUrl) {
      const scrim = hexToRgba("#000000", cfg.readerBg.dim);
      rootEl.style.setProperty("--reader-bg-shorthand", "linear-gradient(" + scrim + "," + scrim + "), url(" + nextReaderUrl + ") center / cover");
    } else {
      rootEl.style.removeProperty("--reader-bg-shorthand");
    }
  })();
}
