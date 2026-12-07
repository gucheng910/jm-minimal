/**
 * 派生调色：给定底色 / 表面色 / 强调色三个种子，按对比度约束派生全套语义令牌。
 *
 * 为什么是「派生」而不是让用户逐个填十几个色值：自由取色器最大的风险不是难看，是
 * 打出读不了的界面（这也是 themeScale 当年坚持「精选强调色」的原因）。派生把自由度
 * 收敛在三个种子上，其余令牌由算法从种子推出，并强制对比度下限——用户怎么配，
 * 都不会配出看不见的字。种子本身仍可任意：底色/表面/强调色三个取色器。
 *
 * 本文件是纯函数（无 DOM、无存储），派生结果由 core/appearance.ts 注入为 CSS 变量。
 */

export interface Hsl { h: number; s: number; l: number }

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** 规范化 hex：接受 #rgb / #rrggbb / 无 # 前缀，统一输出小写 #rrggbb；非法返回 null */
export function normalizeHex(input: string): string | null {
  if (!input) return null;
  let t = String(input).trim().toLowerCase();
  if (t.startsWith("#")) t = t.slice(1);
  if (/^[0-9a-f]{3}$/.test(t)) t = t.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}$/.test(t)) return null;
  return "#" + t;
}

function rgbOf(hex: string): [number, number, number] | null {
  const n = normalizeHex(hex);
  if (!n) return null;
  return [parseInt(n.slice(1, 3), 16), parseInt(n.slice(3, 5), 16), parseInt(n.slice(5, 7), 16)];
}

export function hexToHsl(hex: string): Hsl | null {
  const rgb = rgbOf(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s: s * 100, l: l * 100 };
}

export function hslToHex(h: number, s: number, l: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = clamp(s, 0, 100) / 100;
  const ll = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0, g = 0, b = 0;
  if (hh < 60) { r = c; g = x; }
  else if (hh < 120) { r = x; g = c; }
  else if (hh < 180) { g = c; b = x; }
  else if (hh < 240) { g = x; b = c; }
  else if (hh < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const to2 = (v: number) => clamp(Math.round((v + m) * 255), 0, 255).toString(16).padStart(2, "0");
  return "#" + to2(r) + to2(g) + to2(b);
}

/** 沿明度平移（正提亮、负压暗），色相饱和度不变 */
export function shiftLightness(hex: string, deltaL: number): string {
  const hsl = hexToHsl(hex);
  if (!hsl) return normalizeHex(hex) || "#000000";
  return hslToHex(hsl.h, hsl.s, clamp(hsl.l + deltaL, 0, 100));
}

/** WCAG 相对亮度（0=纯黑，1=纯白） */
export function relativeLuminance(hex: string): number {
  const rgb = rgbOf(hex);
  if (!rgb) return 0;
  const f = (v: number) => {
    const t = v / 255;
    return t <= 0.03928 ? t / 12.92 : Math.pow((t + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
}

/** WCAG 对比度（1..21） */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * 把前景色调到与背景达到 minRatio：往「远离背景明度」的方向逐步推，
 * 已达标则原样返回。推到黑/白仍不到（理论上不可能，黑白两极必达标）则返回极值色。
 */
export function ensureContrast(fg: string, bg: string, minRatio: number): string {
  const fgN = normalizeHex(fg);
  const bgN = normalizeHex(bg);
  if (!fgN) return "#000000";
  if (!bgN) return fgN;
  if (contrastRatio(fgN, bgN) >= minRatio) return fgN;
  const hsl = hexToHsl(fgN) as Hsl;
  const preferred = relativeLuminance(bgN) > 0.35 ? -1 : 1;
  const tryDir = (dir: number): string | null => {
    let l = hsl.l;
    for (let i = 0; i < 60; i++) {
      l = clamp(l + dir * 2.5, 0, 100);
      const cand = hslToHex(hsl.h, hsl.s, l);
      if (contrastRatio(cand, bgN) >= minRatio) return cand;
      if (l === 0 || l === 100) break;
    }
    return null;
  };
  // 首选方向走不通（中灰底+高阈值时另一侧也可能够不着）→ 反方向再试；仍不行取黑白中可达更高的一极
  // （物理上限：任何颜色在中灰上都达不到 7:1，此时保「可达最大值」而不是假装达标）
  return tryDir(preferred) ?? tryDir(-preferred)
    ?? (contrastRatio("#000000", bgN) >= contrastRatio("#ffffff", bgN) ? "#000000" : "#ffffff");
}

/** 按比例向目标色混合（RGB 线性插值），t=0 为原色、t=1 为目标色 */
export function mixHex(a: string, b: string, t: number): string {
  const ra = rgbOf(a);
  const rb = rgbOf(b);
  const base = ra ? normalizeHex(a) as string : "#000000";
  if (!ra || !rb) return base;
  const k = clamp(t, 0, 1);
  const hex2 = (i: number) => clamp(Math.round(ra[i] + (rb[i] - ra[i]) * k), 0, 255).toString(16).padStart(2, "0");
  return "#" + hex2(0) + hex2(1) + hex2(2);
}

export function hexToRgba(hex: string, alpha: number): string {
  const rgb = rgbOf(hex);
  if (!rgb) return "rgba(0,0,0," + clamp(alpha, 0, 1) + ")";
  return "rgba(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + "," + clamp(alpha, 0, 1) + ")";
}

/** 派生出的全套语义令牌（与 index.css 的 :root / [data-theme=dark] 语义同名） */
export interface DerivedPalette {
  bg: string;
  /** 底色全透明版（供分类栏渐隐等需要「底色淡出」的场景，替代硬编码 rgba） */
  bgFade: string;
  surface: string;
  surface2: string;
  ink: string;
  ink2: string;
  ink3: string;
  line: string;
  lineStrong: string;
  brand: string;
  brandDeep: string;
  brandSoft: string;
  link: string;
  btnInk: string;
  thumbA: string;
  thumbB: string;
  thumbFill: string;
  glass: string;
}

/**
 * 由三个种子派生全套令牌。dark 表示目标模式（决定 ink 的默认明暗与派生方向）；
 * 调用方应在亮/暗各派生一次并随 data-theme 切换注入对应那套。
 * 对比度承诺（单测钉住）：ink 对 bg/surface ≥7、ink2 对 bg ≥4.5、brand 对 bg ≥4.5、btnInk 对 brand ≥4.5。
 */
export function derivePalette(seed: { bg: string; surface: string; accent: string }, dark: boolean): DerivedPalette {
  const bg = normalizeHex(seed.bg) || (dark ? "#100f0f" : "#f2f0e5");
  let surface = normalizeHex(seed.surface) || bg;
  // 表面色与底色几乎同色时自动拉开一档，保证卡片能浮起来（种子给得太近也兜住）
  if (contrastRatio(bg, surface) < 1.06) surface = shiftLightness(bg, dark ? 5 : 4);
  const bgHsl = hexToHsl(bg) as Hsl;
  const inkBase = hslToHex(bgHsl.h, Math.min(bgHsl.s, 28), dark ? 86 : 13);
  const ink = ensureContrast(ensureContrast(inkBase, bg, 7), surface, 7);
  const ink2 = ensureContrast(mixHex(ink, bg, 0.32), bg, 4.5);
  const ink3 = ensureContrast(mixHex(ink, bg, 0.52), bg, 3.2);
  const line = mixHex(bg, ink, 0.14);
  const lineStrong = mixHex(bg, ink, 0.24);
  const accentN = normalizeHex(seed.accent) || ink;
  const brand = ensureContrast(accentN, bg, 4.5);
  const brandDeep = ensureContrast(shiftLightness(brand, dark ? 6 : -6), bg, 4.5);
  const link = ensureContrast(shiftLightness(accentN, dark ? 18 : -2), bg, 4.5);
  const btnInk = ensureContrast(
    contrastRatio("#f5f1e6", brand) >= contrastRatio("#171512", brand) ? "#f5f1e6" : "#171512",
    brand,
    4.5,
  );
  let surface2 = shiftLightness(surface, dark ? 4 : -3.5);
  if (contrastRatio(surface, surface2) < 1.05) surface2 = mixHex(surface, ink, dark ? 0.1 : 0.08);
  return {
    bg,
    bgFade: hexToRgba(bg, 0),
    surface,
    surface2,
    ink,
    ink2,
    ink3,
    line,
    lineStrong,
    brand,
    brandDeep,
    brandSoft: hexToRgba(brand, 0.14),
    link,
    btnInk,
    thumbA: mixHex(surface, bg, 0.5),
    thumbB: mixHex(bg, ink, 0.08),
    thumbFill: surface2,
    glass: hexToRgba(surface, 0.88),
  };
}
