// 下拉刷新容器：指示器完全自持（手动改 DOM 绕开 React 重渲染以保帧率）
// 结构上隔离——指示器节点只存在于本组件内，不会被复用成别的页面元素
// （1.6.3 白屏事故的根因正是"指示器节点被 React 复用 + 遗留定时器打 display:none"）
//
// 2026-09-12 动效评审整改：
//   · 揭示方式从「逐帧改指示器 height」（布局属性）改成「容器 translateY + 指示器绝对定位在内容上方」——只动 transform；
//   · touchmove 不再逐个写样式，统一在 rAF 里写一次（原来每个事件都触发样式与布局回算）。
import { useEffect, useRef, type ReactNode, type TouchEvent } from "react";
import { animateSpring, type SpringAnimation } from "../core/spring";

const MAX_PULL = 110;          // 阻力公式校正：拉到 110px 时即可达到阈值
const REFRESH_THRESHOLD = 70;  // 阈值 70px，正常手指下滑一次即可触发
const INDICATOR_H = 60;        // 与 .ptr-indicator 的 height 一致（顶到 -60px）

interface Props {
  onRefresh: () => void | Promise<void>;
  children: ReactNode;
}

export default function PullToRefresh({ onRefresh, children }: Props) {
  const startYRef = useRef(0);
  const posRef = useRef(0);
  const refreshingRef = useRef(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const indRef = useRef<HTMLDivElement | null>(null);
  const arrowRef = useRef<HTMLSpanElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const rafRef = useRef(0);
  /** 回弹弹簧（松手后从当前拉出位置弹回）：带速度连续，松手不顿挫；新触摸立刻接管 */
  const reboundRef = useRef<SpringAnimation | null>(null);
  /** 最近一次真正写到 DOM 的拉出量（弹簧出发点；posRef 在松手时已清零，不能拿它当出发点） */
  const appliedPosRef = useRef(0);
  /** 松手瞬间的拉出速度（px/s，平滑后）：回弹弹簧带它出发，手感连续不「顿一下再弹」 */
  const velRef = useRef(0);
  const velLastRef = useRef<{ pos: number; t: number } | null>(null);

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    reboundRef.current?.cancel();
  }, []);

  /** 动手改 DOM 前先确认节点还是它自己（防被复用） */
  function indicator(): HTMLDivElement | null {
    const el = indRef.current;
    return el && el.isConnected && el.classList.contains("ptr-indicator") ? el : null;
  }

  /** 真正写样式：只动 transform / opacity（GPU 属性） */
  function apply(pos: number) {
    appliedPosRef.current = pos;
    const wrap = wrapRef.current;
    const ind = indicator();
    if (!wrap || !ind) return;
    wrap.style.transform = pos > 0 ? "translateY(" + pos + "px)" : "";
    // 刷新中（指示器已接管）不要再按拉出比例算透明度：弹簧途中会把它改回 0.86 左右
    ind.style.opacity = refreshingRef.current ? "1" : String(Math.min(pos / REFRESH_THRESHOLD, 1));
    // 刷新中的文案/箭头已被 showRefreshingUI 换成"正在刷新… + 转圈"，这里不要再覆盖
    if (refreshingRef.current) return;
    const arr = arrowRef.current;
    const lab = labelRef.current;
    if (!arr || !lab) return;
    const reach = pos >= REFRESH_THRESHOLD;
    arr.style.transform = reach ? "rotate(180deg)" : "rotate(" + Math.min(pos / REFRESH_THRESHOLD * 180, 180) + "deg)";
    arr.style.color = reach ? "var(--brand)" : "var(--ink-2)";
    lab.textContent = reach ? "松手刷新" : "继续下拉";
  }

  /** touchmove 只记录位置，帧内合并成一次写（避免样式重算风暴） */
  function schedule(pos: number) {
    const now = performance.now();
    const last = velLastRef.current;
    if (last && now > last.t) {
      const inst = ((pos - last.pos) / (now - last.t)) * 1000;
      velRef.current = velRef.current * 0.65 + inst * 0.35;
    }
    velLastRef.current = { pos, t: now };
    posRef.current = pos;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      apply(posRef.current);
    });
  }

  function hideUI() {
    const wrap = wrapRef.current;
    const ind = indicator();
    if (!wrap || !ind) return;
    // 回弹走弹簧：从当前拉出位置带速度弹回 0（apply 里的 transform/opacity 派生都随同一位置走）；
    // 刷新中（showRefreshingUI 已接管固定位置）不弹簧——它进来取消即可。
    reboundRef.current?.cancel();
    reboundRef.current = null;
    if (refreshingRef.current) return;
    const from = appliedPosRef.current;
    if (from <= 0.5) return;
    // 带松手速度出发：顺势收或滞回都比从静止起步跟手；300/35 ≈ 临界阻尼（ζ≈1），回弹不越过 0 露顶部空隙
    const v0 = Math.max(-900, Math.min(900, velRef.current));
    reboundRef.current = animateSpring({
      from, to: 0, stiffness: 300, damping: 35, initialVelocity: v0,
      onUpdate: (x) => apply(Math.max(x, 0)),
      onComplete: () => { reboundRef.current = null; },
    });
  }

  function showRefreshingUI() {
    const wrap = wrapRef.current;
    const ind = indicator();
    const arr = arrowRef.current;
    const lab = labelRef.current;
    if (!wrap || !ind || !arr || !lab) return;
    reboundRef.current?.cancel();
    reboundRef.current = null;
    // 立刻切到"正在刷新"的文案与转圈（不等弹簧）
    ind.style.transition = "none";
    ind.style.opacity = "1";
    arr.style.transform = "none";
    arr.className = "ptr-spinner";
    lab.textContent = "正在刷新…";
    /**
     * 🚨 从当前拉出量**弹簧**到指示器高度，而不是瞬移。
     * 过阈值松手时拉出量在 70~110px 之间任意取值，原来直接
     * `transition:none` + 写死 60px —— 一帧内最多硬跳 50px，
     * 观感是"内容被吸了一下"。60px 的收敛约 150ms，完全落在刷新 RTT 的阴影里。
     */
    const from = appliedPosRef.current;
    if (Math.abs(from - INDICATOR_H) <= 1) {
      wrap.style.transform = "translateY(" + INDICATOR_H + "px)";
      return;
    }
    reboundRef.current = animateSpring({
      from, to: INDICATOR_H, stiffness: 320, damping: 34,
      onUpdate: (x) => apply(Math.max(x, 0)),
      onComplete: () => { reboundRef.current = null; },
    });
  }

  function handleStart(e: TouchEvent) {
    reboundRef.current?.cancel();
    reboundRef.current = null;
    velRef.current = 0;
    velLastRef.current = null;
    if (window.scrollY > 0 || refreshingRef.current) return;
    startYRef.current = e.touches[0].clientY;
  }

  function handleMove(e: TouchEvent) {
    // 多指：第二根手指进来后不再用 touches[0] 算位移（抬指顺序会导致位移突然跳变）
    if (e.touches.length > 1) return;
    if (startYRef.current === 0 || refreshingRef.current) return;
    const raw = e.touches[0].clientY - startYRef.current;
    if (raw <= 0) {
      schedule(0);
      return;
    }
    // 阻力公式（更平缓）：pos = raw / (1 + raw/k)
    // raw=70 → pos≈53；raw=150 → pos≈91；raw=300 → pos≈120（封顶）
    schedule(Math.min(raw / (1 + raw / 220), MAX_PULL));
  }

  function handleEnd(e: TouchEvent) {
    // 屏上还有手指：这次下拉**没有**结束。不判的话，两指一起拉时先抬起的那根
    // 就会让内容立刻回弹 —— 观感是"手指还在按着，内容自己弹回去了"。
    if (e.touches.length > 0) return;
    if (startYRef.current === 0) return;
    startYRef.current = 0;
    const finalPos = posRef.current;
    posRef.current = 0;
    hideUI();
    if (finalPos < REFRESH_THRESHOLD) return; // 未达阈值，自动回弹
    refreshingRef.current = true;
    showRefreshingUI();
    Promise.resolve().then(() => onRefresh()).finally(() => {
      refreshingRef.current = false;
      hideUI(); // 刷新结束后收起指示器（原实现缺这一步，靠 180ms 定时器"碰巧"隐藏）
    });
  }

  /**
   * touchcancel（来电、系统手势抢走触摸、切后台）：必须复位。
   * 原来没有这个钩子，被系统打断后 startYRef 一直是旧值、指示器停在拉出位置，
   * 下一次 touchstart 才"碰巧"恢复。
   */
  function handleCancel() {
    startYRef.current = 0;
    posRef.current = 0;
    hideUI();
  }

  return (
    <div ref={wrapRef} className="ptr-wrap" onTouchStart={handleStart} onTouchMove={handleMove}
      onTouchEnd={handleEnd} onTouchCancel={handleCancel}>
      <div ref={indRef} className="ptr-indicator" style={{ opacity: 0 }} aria-hidden="true">
        <span ref={arrowRef} className="ptr-arrow">↓</span>
        <span ref={labelRef}></span>
      </div>
      {children}
    </div>
  );
}
