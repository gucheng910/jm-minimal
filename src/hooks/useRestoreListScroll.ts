import { useEffect, useRef } from "react";
import { recallListY } from "../core/listScroll";

/** 位置容差（px）：小于它就算"已经在目标位置"，不再纠正 */
const TOL = 4;
/** 最多守多久（ms）：列表要重新请求/分页，真机弱网下比桌面慢得多 */
const MAX_WAIT_MS = 8000;
/** 轮询间隔（ms）：不用 rAF —— 页面在后台/无帧时 rAF 会停摆，轮询更可靠 */
const TICK_MS = 100;

/** 当前文档实际可滚动的上限（老内核上 scrollingElement 可能是 body，取三者最大） */
function maxScrollY(): number {
  const se = document.scrollingElement as HTMLElement | null;
  const de = document.documentElement;
  const body = document.body;
  const h = Math.max(se ? se.scrollHeight : 0, de ? de.scrollHeight : 0, body ? body.scrollHeight : 0);
  return Math.max(0, h - window.innerHeight);
}

/**
 * 恢复某个列表的滚动位置。
 *
 * 为什么不能"滚一次就完事"：列表是**重新挂载**的（详情页返回、tab 切回来），
 * 刚提交那一帧文档高度往往还不够（卡片懒加载、列表还在请求/分页），
 * 这时 `scrollTo(0, y)` 会被浏览器截断到当前最大滚动量。原实现只在
 * rAF / 120ms / 400ms 补三次 —— 真机上列表慢一点就三次全落空，位置永久停在顶部。
 *
 * 现在的规则：
 *   · **高度够了才滚**（`maxScrollY() >= y`），避免在中途反复跳动；
 *   · 每 100ms 复查，最多守 8s（列表加载完就一次到位）；
 *   · 用户一旦自己动手（触摸 / 滚轮 / 方向键）立刻放弃，绝不抢手。
 *
 * @param active 列表此刻是否真的在屏上（mode === "home"）
 * @param key    列表身份（首页 / 分类 / 搜索各一份）
 * @param opts.onNeedMore 高度不够时回调列表补一页（深位置恢复：先补载到原页数高度才滚得准）
 */
export function useRestoreListScroll(active: boolean, key: string, opts?: { onNeedMore?: () => boolean }): void {
  const timerRef = useRef(0);
  // 回调经 ref 转发：effect 只依赖 [active, key]，调用方闭包换新（feed 状态变化）不重启守候
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    if (timerRef.current) { window.clearTimeout(timerRef.current); timerRef.current = 0; }
    if (!active) return;

    const y = recallListY(key);
    if (y <= 0) {
      // 这个列表没有位置记忆（首次进入 / 换过筛选）：从顶部开始。
      // 注意这里**不能**省：tab 切回来时 window 还停在切走前的位置，
      // 而新列表可能比那个位置矮，不主动回顶就会落在一个莫名其妙的中间位置。
      window.scrollTo(0, 0);
      return;
    }

    let cancelled = false;
    const startedAt = Date.now();
    const stop = () => { cancelled = true; };
    const cleanup = () => {
      if (timerRef.current) { window.clearTimeout(timerRef.current); timerRef.current = 0; }
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("touchmove", stop);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("keydown", stop);
    };

    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("touchmove", stop, { passive: true });
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("keydown", stop);

    const tick = () => {
      if (cancelled) return;
      if (Math.abs(window.scrollY - y) <= TOL) { cleanup(); return; }
      // 高度够得着才滚：否则"一次滚到顶、随后涨高再滚"会让画面来回跳
      if (maxScrollY() >= y - TOL) {
        window.scrollTo(0, y);
      } else {
        // 高度不够多半是页数没补齐（切 tab 重挂载只回第一页）：请列表先补一页，下一拍再看高度
        try { optsRef.current?.onNeedMore?.(); } catch { /* ignore */ }
      }
      if (Date.now() - startedAt > MAX_WAIT_MS) { cleanup(); return; }
      timerRef.current = window.setTimeout(tick, TICK_MS);
    };
    tick();

    return () => { cancelled = true; cleanup(); };
  }, [active, key]);
}
