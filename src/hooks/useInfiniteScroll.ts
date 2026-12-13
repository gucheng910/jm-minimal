import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/**
 * 列表触底续页（哨兵进入预读区就调 onLoadMore）。
 *
 * 抽出来的原因：首页 / 分类页 / 搜索页原来各写了一份**逐字相同**的实现
 * （effect + sentinelRef + loadMoreRef 三件套，三处一模一样）。
 * 三份拷贝的问题不是行数，而是**改一处忘两处**——比如调预读距离、或处理
 * "列表被替换后要重挂观察器"，只有一处改了就会表现成"某个列表翻页不灵"。
 *
 * ── 失败闩锁（2026-12-12 全量审查补）──────────────────────────────
 * 真实 IntersectionObserver 在 `observe()` 时会**立即投递一次**当前相交状态。
 * 于是"触底 → 请求失败 → busy 回到 false → effect 重挂观察器 → 立刻又投递相交"
 * 构成一个以 RTT 为间隔的死循环：请求轰炸 + toast 风暴。
 * （旧单测的 FakeIO 在 observe 时不回调，恰好把这个真实语义掩盖了。）
 *
 * 现在：触发后若 `count` 没变（失败或空页），就**闩住**不再自动重试；
 * 用户把哨兵滚出预读区再滚回来才放开一次 —— 既不轰炸，也不会永久卡死。
 */
export interface UseInfiniteScrollOptions {
  hasMore: boolean;
  busy: boolean;
  /**
   * 已加载条数。
   * 它进依赖数组是有意的：列表被整批替换/清空后，哨兵元素的挂载状态会变，
   * 需要重新 observe（原来是三处各自传 `items.length`）。
   */
  count: number;
  onLoadMore: () => void;
  /** 预读距离。默认 `"420px 0px"`（与原来三处写死的值一致） */
  rootMargin?: string;
  /**
   * 滚动容器。默认 null = 视口（首页/分类/搜索都是整页滚动）。
   * 收藏/足迹这类**整屏浮层**自己就是滚动容器（`.cache-overlay{overflow-y:auto}`），
   * 不传它的话哨兵按视口算，浮层内滚到底也不会触发。
   */
  root?: Element | null;
  /** 调用方已知上次失败（可选）：为 true 时不再自动触发，交给手动重试 */
  failed?: boolean;
}

/**
 * @returns 哨兵元素的 ref —— 调用方把它挂在一个空 div 上（class `cat-sentinel`）。
 */
export function useInfiniteScroll({
  hasMore,
  busy,
  count,
  onLoadMore,
  rootMargin = "420px 0px",
  root = null,
  failed = false
}: UseInfiniteScrollOptions): RefObject<HTMLDivElement | null> {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // 用 ref 承接回调：调用方每次渲染都会传新的闭包，直接进依赖会让观察器反复重建
  const loadMoreRef = useRef(onLoadMore);
  loadMoreRef.current = onLoadMore;

  /** 本轮是否已触发过续页（用来判定"触发后 count 没变 = 没拿到数据"） */
  const triggeredRef = useRef(false);
  const lastCountRef = useRef(count);
  const prevBusyRef = useRef(busy);
  /** 失败闩锁：闩上后不自动重试，滚出预读区再回来才放开 */
  const [stalled, setStalled] = useState(false);

  // count 变了 = 上一页真的到了：解除闩锁
  useEffect(() => {
    if (count !== lastCountRef.current) {
      lastCountRef.current = count;
      triggeredRef.current = false;
      if (stalled) setStalled(false);
    }
  }, [count, stalled]);

  // busy 由 true→false 且 count 未变 = 这一轮没拿到数据（失败或空页）：闩上
  useEffect(() => {
    const was = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (!was || busy) return;
    if (triggeredRef.current && count === lastCountRef.current) {
      triggeredRef.current = false;
      setStalled(true);
    }
  }, [busy, count]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || busy || failed) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            if (stalled) continue; // 闩住期间不自动重试
            triggeredRef.current = true;
            loadMoreRef.current();
          } else if (stalled) {
            setStalled(false); // 滚出预读区：下次再进来允许重试一次
          }
        }
      },
      { rootMargin, root }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, busy, count, rootMargin, root, failed, stalled]);

  return sentinelRef;
}
