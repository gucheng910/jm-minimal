// 设计令牌对比度审计（读 src/index.css 的真实取值，不再硬编码 —— 硬编码会随改版一起过期）
//   node scripts/contrast-warm.mjs
// 任何一条不达 WCAG AA 就 exit 1，改色时会被拦住（可挂进 CI）。
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");

/** 取某个选择器块里的令牌值（接受 #RGB 与 #RRGGBB，统一展开成 6 位） */
function token(name, scope = ":root") {
  const start = css.indexOf(scope + " {");
  if (start < 0) throw new Error("找不到作用域 " + scope);
  const block = css.slice(start, css.indexOf("\n}", start));
  const m = block.match(new RegExp("--" + name + ":\\s*#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})\\b"));
  if (!m) throw new Error("找不到令牌 --" + name + "（作用域 " + scope + "）");
  const hex = m[1];
  return "#" + (hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex);
}

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (h) => {
  const [r, g, b] = hex2rgb(h).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const l1 = lum(a), l2 = lum(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
};

const DARK = '[data-theme="dark"]';
let failed = 0;
function check(label, fg, bg, min) {
  const r = ratio(fg, bg);
  const ok = r >= min;
  if (!ok) failed += 1;
  console.log("  " + (ok ? "✓" : "✗") + " " + label.padEnd(36) + fg + " on " + bg + " = " + r.toFixed(2) + "  (需 ≥ " + min + ")");
}

const paper = token("bg");
const surface = token("surface");
console.log("=== 浅色（纸 " + paper + " / 卡 " + surface + "）===");
check("正文 --ink", token("ink"), paper, 7);
check("正文 --ink（卡片上）", token("ink"), surface, 7);
check("次级 --ink-2", token("ink-2"), paper, 4.5);
check("三级 --ink-3（.muted / 13px 元信息）", token("ink-3"), paper, 4.5);
check("三级 --ink-3（卡片上）", token("ink-3"), surface, 4.5);
check("链接 --link", token("link"), paper, 4.5);
check("成功 --ok on --ok-soft", token("ok"), token("ok-soft"), 4.5);
check("错误 --err on --err-soft", token("err"), token("err-soft"), 4.5);

const dpaper = token("bg", DARK);
const dsurf = token("surface", DARK);
console.log("=== 深色（底 " + dpaper + " / 卡 " + dsurf + "）===");
check("正文 --ink", token("ink", DARK), dpaper, 7);
check("次级 --ink-2", token("ink-2", DARK), dpaper, 4.5);
check("三级 --ink-3", token("ink-3", DARK), dpaper, 4.5);
check("链接 --link", token("link", DARK), dpaper, 4.5);

const rbg = token("reader-bg");
console.log("=== 阅读器（恒定深色 " + rbg + "）===");
check("次级文字 --reader-ink-2", token("reader-ink-2"), rbg, 4.5);
check("三级文字 --reader-ink-3", token("reader-ink-3"), rbg, 4.5);

console.log("=== 行宽参考（不参与判定）===");
console.log("  14px 正文，34 汉字 = " + Math.round(14 * 34) + "px；36 汉字 = " + Math.round(14 * 36) + "px；65ch(西文) ≈ " + Math.round(14 * 0.5 * 65) + "px");

// ──────────────────────────────────────────────────────────────
// 字面量色值审计（改版规范 §1.5.5）
//
// 上面那些检查只读 `:root` / 暗色块里的**令牌**；而改版前全站有 229 处硬编码色值，
// 一个都不在这套检查里 —— R1（价格文字近黑压近黑）、R2（封面占位亮米色压黑底）、
// B4（版本徽标看不见）都是这么漏进产品里的，全靠截图肉眼发现。
//
// 这里补上"规则级"检查：把每条规则里的 color / background(-color) 解析出来，
// 再按主题（浅色 = :root，暗色 = :root + 暗色块覆盖）算出对比度。
//
// 三条克制（避免把工具做成噪声源）：
//   · 只判定**同一条选择器自己同时声明了前景与背景**的组合 —— 这是高置信度的；
//     跨规则继承的情形受层叠影响（同特异性看源码顺序、不同特异性看权重），
//     静态算容易误判，只打印为"未判定"，不参与 exit code。
//   · 渐变 / 半透明背景：不猜最终像素，跳过（打印为未判定）。
//   · 只对**暗色**主题判定（浅色主题是设计基准，已有 token 检查覆盖）。
// ──────────────────────────────────────────────────────────────
const cssClean = css.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");

/** 递归切出所有普通规则（跳过 @keyframes 内部） */
function parseRules(text) {
  const out = [];
  let order = 0;
  (function walk(body) {
    let i = 0;
    while (i < body.length) {
      const brace = body.indexOf("{", i);
      if (brace < 0) break;
      const sel = body.slice(i, brace).trim();
      let depth = 1, j = brace + 1;
      while (j < body.length && depth > 0) {
        if (body[j] === "{") depth++;
        else if (body[j] === "}") depth--;
        j++;
      }
      const inner = body.slice(brace + 1, j - 1);
      if (/^@(media|supports|layer)/.test(sel)) walk(inner);
      else if (!/^@/.test(sel) && sel) out.push({ sel, body: inner, order: order++ });
      i = j;
    }
  })(text);
  return out;
}

/** 取 `名字 {` 那个块的声明文本（与上面的 token() 同一个定位法，但允许取整块） */
function blockText(name) {
  const start = cssClean.indexOf(name + " {");
  if (start < 0) return "";
  return cssClean.slice(start, cssClean.indexOf("\n}", start));
}

/** 令牌表：浅色 = :root；暗色 = :root 叠加暗色块（暗色块只写覆盖项） */
function tokenMap(extra) {
  const map = new Map();
  for (const blk of [blockText(":root"), extra ? blockText('[data-theme="dark"]') : ""]) {
    const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let m;
    while ((m = re.exec(blk))) map.set(m[1], m[2].trim());
  }
  return map;
}
const LIGHT_T = tokenMap(false);
const DARK_T = tokenMap(true);

const parseColor = (raw, depth = 0) => {
  if (!raw || depth > 4) return null;
  const v = String(raw).trim();
  // var(--x) 或 var(--x, fallback)；令牌可以套令牌（--field-bg: var(--surface)），所以递归解
  const vm = /^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i.exec(v);
  if (vm) {
    const hit = (DARK_T.get(vm[1]) || LIGHT_T.get(vm[1]) || "").trim();
    if (hit) {
      const got = parseColor(hit, depth + 1);
      if (got) return got;
    }
    return vm[2] ? parseColor(vm[2], depth + 1) : null;
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(v);
  if (rgb) return { r: +rgb[1], g: +rgb[2], b: +rgb[3], a: rgb[4] === undefined ? 1 : +rgb[4] };
  return null; // 渐变 / 关键字 / 系统色：不猜
};

const relLum = (c) => [c.r, c.g, c.b]
  .map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); })
  .reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
const relRatio = (a, b) => {
  const l1 = relLum(a), l2 = relLum(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
};
/** 半透明色按同主题的底色合成一次（只用于给 rgba 一个确定的落地值） */
const over = (fg, bg) => (fg.a >= 1 ? fg : {
  r: fg.r * fg.a + bg.r * (1 - fg.a),
  g: fg.g * fg.a + bg.g * (1 - fg.a),
  b: fg.b * fg.a + bg.b * (1 - fg.a),
  a: 1
});
const darkness = { r: 0x1C, g: 0x1B, b: 0x1A };

/** 权重：id=100 / class·属性·伪类=10 / 元素=1（够用来判"同一选择器谁压谁"） */
function specificity(sel) {
  const s = sel.replace(/\s+/g, " ").trim();
  const ids = (s.match(/#[\w-]+/g) || []).length;
  const cls = (s.match(/\.[\w-]+|\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?/g) || []).length;
  const els = (s.replace(/[#.][\w-]+|\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?/g, " ").match(/\b[a-z][\w-]*\b/gi) || []).length;
  return ids * 100 + cls * 10 + els;
}

/** 把规则按"主题 + 选择器"归并，后者覆盖前者（权重高者胜；同权重后写的胜） */
function collect() {
  const state = new Map(); // key -> { spec, order, color, bg }
  for (const r of parseRules(cssClean)) {
    const isDark = r.sel.includes('[data-theme="dark"]');
    const key = r.sel.replace(/\[data-theme="dark"\]\s*/g, "").replace(/\s+/g, " ").trim();
    if (!key) continue;
    const decls = r.body.split(";").map((d) => d.trim()).filter(Boolean);
    const get = (prop) => {
      const d = decls.find((x) => new RegExp("^" + prop + "\\s*:", "i").test(x));
      return d ? d.slice(d.indexOf(":") + 1).trim() : null;
    };
    const color = get("color");
    const bg = get("background-color") || get("background");
    if (!color && !bg) continue;
    const slot = (isDark ? "dark:" : "base:") + key;
    const prev = state.get(slot);
    const spec = specificity(key);
    if (prev && (prev.spec > spec || (prev.spec === spec && prev.order > r.order))) continue;
    state.set(slot, {
      spec,
      order: r.order,
      color: color || (prev ? prev.color : null),
      bg: bg || (prev ? prev.bg : null),
      sel: key
    });
  }
  return state;
}

const state = collect();
const hardFails = [];
const unknown = [];
for (const [slot, rec] of state) {
  if (!slot.startsWith("base:")) continue;         // 以浅色规则为基准逐条判暗色
  const key = rec.sel;
  const darkRec = state.get("dark:" + key);
  const colorRaw = (darkRec && darkRec.color) || rec.color;
  const bgRaw = (darkRec && darkRec.bg) || rec.bg;
  if (!colorRaw) continue;                          // 只有背景的规则谈不上文字对比度
  const fg = parseColor(colorRaw);
  const bg = parseColor(bgRaw);
  if (!fg) continue;
  if (!bg) { if (bgRaw) unknown.push(key + "（背景不是纯色：" + bgRaw.slice(0, 24) + "）"); continue; }
  const fgC = over(fg, darkness);
  const bgC = over(bg, darkness);
  // 变量名刻意不叫 ratio：文件顶部另有一个 `ratio(a, b)` 工具函数（no-shadow 门禁会报）
  const contrast = relRatio(fgC, bgC);
  if (contrast < 4.5) {
    hardFails.push({ key, colorRaw, bgRaw, ratio: contrast });
  }
}

console.log("=== 规则色值（暗色，读规则里的真实取值；共 " + [...state.keys()].filter((k) => k.startsWith("base:")).length + " 条含色规则）===");
if (hardFails.length === 0) {
  console.log("  ✓ 同一条规则内声明的前景/背景，暗色下全部 ≥ 4.5:1");
} else {
  for (const f of hardFails) {
    console.log("  ✗ " + f.key.padEnd(44) + " " + f.colorRaw + " on " + f.bgRaw + " = " + f.ratio.toFixed(2));
  }
  failed += hardFails.length;
}
if (unknown.length) {
  console.log("  · 未判定 " + unknown.length + " 条（渐变/关键字背景，静态算不出落地像素）：");
  for (const u of unknown.slice(0, 6)) console.log("      " + u);
}

console.log("");
if (failed > 0) {
  console.log("对比度审计未通过：" + failed + " 项低于阈值");
  process.exit(1);
}
console.log("对比度审计通过：全部达到 WCAG AA");
