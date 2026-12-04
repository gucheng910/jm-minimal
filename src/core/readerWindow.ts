// 阅读器连续模式的纯计算：渲染窗口与每页比例（抽出来便于单测）
//
// 为什么单独一个文件：这两个函数各自都踩过真机 bug，而它们留在 1700 行的 Reader.tsx
// 里时没法被单测覆盖（Reader 是 0 测试）。这里只留取值/区间判定，不碰 DOM。

/**
 * 一页的「高 ÷ 宽 × 100」（即 `--jm-ar` 的单位，%）。
 *
 * ⚠️ 取值范围**必须宽**：这里是"这一页真实的排版比例"，不是"本话的估算值"。
 * 旧实现在 `learnRatio` 里用 `pct > 60 && pct < 400` 过滤，把**条漫/长条页**（高可达宽的
 * 10 倍以上，pct > 1000）与**跨页大图**（横向，pct < 60）整页判成"坏数据"丢掉了 ——
 * 丢掉之后这一页的占位盒只能用本话估算的 139.5%，于是页面滚出渲染窗口、`<img>` 被卸载成
 * 占位盒的那一刻高度从 3000px 塌成 500px：浏览器把滚动位置夹回去，读者被弹回上面几页，
 * 再往下滚又塌一次 —— 表现就是"卡在某一页，怎么翻都过不去"（只影响有超长页的作品）。
 *
 * 真实页面的比例范围：横跨页约 40%~70%，普通页 130%~150%，条漫单页 500%~2000%。
 * 取 20%~6000% 只排除明显坏掉的图（1×1 占位图、损坏的头信息），不误伤正常排版。
 */
export const RATIO_MIN = 20;
export const RATIO_MAX = 6000;

/** 由图片固有尺寸算占位比例；不可信（0 / 负 / 超出合理区间）时返回 null，调用方保持原值 */
export function ratioPct(width: number | null | undefined, height: number | null | undefined): number | null {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const pct = Math.round((h / w) * 1000) / 10;
  if (!(pct > RATIO_MIN && pct < RATIO_MAX)) return null;
  return pct;
}

export interface PageWindow {
  /** 起始下标（含） */
  from: number;
  /** 结束下标（含）；空列表时为 -1 */
  to: number;
}

/**
 * 连续模式的渲染窗口（按**下标**，闭区间）：以当前页为中心前后各取几页。
 *
 * 边界必须夹住：窗口越界会让 `pageUrls.slice` 之类的调用拿到空区间，
 * 表现是"滚到底部附近就一页都不挂"（整屏黑）。空列表返回 `[0, -1]`（空区间）。
 */
export function pageWindow(index: number, total: number, ahead: number, behind: number): PageWindow {
  const n = Math.max(0, Math.floor(total));
  if (n === 0) return { from: 0, to: -1 };
  const i = Math.min(n - 1, Math.max(0, Math.floor(index)));
  const a = Math.max(0, Math.floor(ahead));
  const b = Math.max(0, Math.floor(behind));
  return { from: Math.max(0, i - b), to: Math.min(n - 1, i + a) };
}

/**
 * 本话的「估算比例」：还没挂过的页用这个值撑高（`arOf` 的兜底）。
 *
 * 两条规则（改造前只有第一条）：
 *  ① 最近一页落在**常规页**区间（60%~400%）→ 直接采用（与改造前逐字一致）；
 *  ② 否则要求**连续三页都在同一档**（互相差 ≤ 35%）→ 采用这三页的中位数。
 *
 * 为什么需要 ②：条漫/横向跨页成章时，每页都远超 60~400% —— 只学第一页会让整章的
 * 占位盒一路用 139.5%，滚到未挂载的区域就是"先看到很短的盒子、挂上后突然变长"。
 * 反过来，若**单张**跨页/长图就能改写整章估算，其余页的占位盒会全被带偏（更糟），
 * 所以非规则页必须"三页一致"才认。
 */
export function chapterEstimate(current: number, samples: readonly number[]): number {
  const last = samples.length > 0 ? samples[samples.length - 1] : undefined;
  if (last === undefined) return current;
  if (last > 60 && last < 400) return last;
  const tail = samples.slice(-3);
  if (tail.length < 3) return current;
  const sorted = [...tail].sort((a, b) => a - b);
  const med = sorted[1];
  return tail.every((n) => Math.abs(n - med) <= med * 0.35) ? med : current;
}
