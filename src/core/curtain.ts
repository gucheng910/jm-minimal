/**
 * 阅读器「熄灯」幕布 —— 从点击点扩出一块纯黑的圆，盖满后换屏、再揭幕。
 *
 * 为什么是圆形扩散而不是淡入：阅读器本来就是**黑底**场景，「关灯」是它的物理隐喻 ——
 * 扩出来的黑圈不是贴上去的特效，而是这块屏幕本来要变成的颜色从哪里开始。返回时反向「灯亮」：
 * 先瞬间压黑（阅读器本来就是黑的，看不出跳变），切回详情后再把黑幕淡掉，纸色重新显影。
 *
 * 约束：
 *  · 只动 `transform` / `opacity`（合成器属性），老内核（WebView 57）也稳；
 *  · 低配 / 「减少动态效果」由调用方直接跳过（见 ContentView.enterReader）；
 *  · 模块级单例：同一时刻只可能有一块幕布，重复调用只会复位它。
 */
const CURTAIN_CLASS = "jm-curtain";

let el: HTMLDivElement | null = null;

/** 覆盖整个视口所需半径：从点击点到最远角的距离（纯函数，单测钉住） */
export function coverRadius(x: number, y: number, w: number, h: number): number {
  const dx = Math.max(Math.abs(x), Math.abs(w - x));
  const dy = Math.max(Math.abs(y), Math.abs(h - y));
  return Math.ceil(Math.sqrt(dx * dx + dy * dy));
}

/** 当前环境能不能挂幕布（SSR / jsdom 无 body 时返回 false，调用方退回直接切屏） */
export function curtainSupported(): boolean {
  return typeof document !== "undefined" && !!document.body;
}

function ensure(): HTMLDivElement | null {
  if (!curtainSupported()) return null;
  if (el && el.isConnected) return el;
  const d = document.createElement("div");
  d.className = CURTAIN_CLASS;
  d.setAttribute("aria-hidden", "true");
  el = d;
  return d;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { window.setTimeout(resolve, Math.max(0, ms)); });
}

/**
 * 从 (x, y) 扩满整个屏幕。Promise 落定时已经全黑 —— 此刻换屏不会露出任何中间帧。
 * `ms = 0` 等价于瞬时（测试与降级路径用）。
 */
export async function coverScreenAt(x: number, y: number, ms = 220): Promise<void> {
  const d = ensure();
  if (!d) return;
  const vw = window.innerWidth || 360;
  const vh = window.innerHeight || 640;
  const r = coverRadius(x, y, vw, vh);
  d.style.transition = "none";
  d.style.opacity = "1";
  d.style.borderRadius = "50%";
  d.style.left = x - r + "px";
  d.style.top = y - r + "px";
  d.style.width = 2 * r + "px";
  d.style.height = 2 * r + "px";
  d.style.transform = "scale(0)";
  if (!d.isConnected) document.body.appendChild(d);
  // 强制一次布局，让 scale(0) 成为过渡起点；同一帧内改两次会被合并成「直接出现」
  void d.offsetWidth;
  d.style.transition = "transform " + ms + "ms cubic-bezier(0.4, 0, 0.6, 0.4)";
  d.style.transform = "scale(1)";
  await sleep(ms);
}

/** 立即全黑（无动画）：返回详情的第一帧用。阅读器本来就是黑底，这一帧看不出任何跳变 */
export function coverScreenNow(): void {
  const d = ensure();
  if (!d) return;
  if (!d.isConnected) document.body.appendChild(d);
  const vw = window.innerWidth || 360;
  const vh = window.innerHeight || 640;
  d.style.transition = "none";
  d.style.opacity = "1";
  d.style.borderRadius = "0";
  d.style.left = "0px";
  d.style.top = "0px";
  d.style.width = vw + "px";
  d.style.height = vh + "px";
  d.style.transform = "none";
}

/** 揭幕：淡出并移除。Promise 落定后幕布已不在 DOM 里 */
export async function revealScreen(ms = 160): Promise<void> {
  const d = el;
  if (!d || !d.isConnected) return;
  d.style.transition = "opacity " + ms + "ms linear";
  d.style.opacity = "0";
  await sleep(ms);
  if (d.isConnected) d.remove();
  if (el === d) el = null;
}

/** 幕布是否还在屏上（异常路径的兜底判断） */
export function curtainActive(): boolean {
  return !!el && el.isConnected;
}

/** 卸载兜底：别把一块黑留在屏上 */
export function dropCurtain(): void {
  if (el && el.isConnected) el.remove();
  el = null;
}