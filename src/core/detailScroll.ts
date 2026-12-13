/**
 * 详情层的滚动读写入口。
 *
 * 为什么需要它：详情页从「文档流里的一屏」改成了「自带滚动容器的 fixed 浮层」
 * （列表在详情期间**不再卸载**，返回时也就没有"重新挂载 + 恢复滚动"这回事）。
 * 于是所有「详情页现在滚到哪了」都不能再读 `window.scrollY` —— 那是**列表**的位置。
 *
 * 用模块级单例而不是 props：详情页的视差、栈里的滚动记忆（withDetailScrollSaved /
 * syncDetailTo）分散在 ContentView 与 AlbumDetail 两处，走 props 要么层层透传、
 * 要么把 900 行的 AlbumDetail 的 Props 契约再改一遍。
 *
 * 浮层还没挂载（ref 未绑定）时退化成 window 语义，保证任何时序下都不会静默丢操作。
 *
 * 与 core/scrollHost.ts 的区别：那份是**阅读器**的宿主判定（从 `.jm-figure` 往上找容器，
 * 在线=窗口 / 离线=缓存浮层，两种宿主靠 DOM 探测）；这里是详情层——宿主只有一个、
 * 就是 ContentView 用 ref 绑上来的那个浮层，不需要探测，也不该去查 `.jm-figure`。
 */

let scroller: HTMLElement | null = null;

/** 详情浮层挂载/卸载时由 ContentView 的 ref 回调调用 */
export function bindDetailScroller(el: HTMLElement | null): void {
  scroller = el;
}

/** 详情页当前的滚动位置（px） */
export function detailScrollY(): number {
  return scroller ? scroller.scrollTop : window.scrollY;
}

/** 把详情页滚到指定位置 */
export function setDetailScrollY(y: number): void {
  if (scroller) {
    scroller.scrollTop = y;
    return;
  }
  // 两参数形式：WebView < 61 不支持字典签名
  window.scrollTo(0, y);
}

/**
 * 订阅详情页的滚动（passive）。返回解绑函数。
 * 订阅时就锁定目标元素：浮层在订阅之后被卸载也不会让解绑摘错对象。
 */
export function onDetailScroll(cb: () => void): () => void {
  const target: EventTarget = scroller || window;
  target.addEventListener("scroll", cb, { passive: true });
  return () => target.removeEventListener("scroll", cb);
}
