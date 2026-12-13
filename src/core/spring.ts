/**
 * 弹簧物理小工具：半隐式欧拉积分 + rAF 驱动的补间。
 *
 * 为什么自研这么小的一件：CSS 缓动只能做「点到点」，做不了「被打断后从当前速度继续」——
 * 翻页步进、下拉回弹这类手势动画需要带速度的状态，CSS transition 改目标值时会丢速度（顿挫）。
 * 这里的步进函数是纯函数（同样的输入永远同样的输出），物理参数可单测钉住，不依赖真实设备帧率。
 *
 * 参数口径（与 Web Animations 的 spring() 接近）：stiffness 为劲度、damping 为阻尼；
 * 临界阻尼 damping_c = 2*sqrt(stiffness)。stiffness=170 时 damping≈26 为无过冲的顺滑收敛，
 * damping≈19 有轻微过冲。scrollTop 这类位置量用 16-22 的 damping 都在「跟手但不弹过头」区间。
 */

export interface SpringState {
  x: number;
  v: number;
}

/** 把任意 dt 切成 ≤1/240s 的子步进：切后台回来的一大帧不会让积分爆炸或穿透目标 */
const MAX_SUBSTEP_S = 1 / 240;

/** 推进一步弹簧状态（半隐式欧拉：先更新速度再更新位置，比显式欧拉稳定得多） */
export function springStep(s: SpringState, target: number, dt: number, stiffness: number, damping: number): SpringState {
  let remaining = Math.min(Math.max(dt, 0), 0.1);
  let x = s.x;
  let v = s.v;
  while (remaining > 0) {
    const h = Math.min(remaining, MAX_SUBSTEP_S);
    const a = -stiffness * (x - target) - damping * v;
    v += a * h;
    x += v * h;
    remaining -= h;
  }
  return { x, v };
}

/** 是否已收敛到可判定「停」：位置与速度都足够小（调用方据此收尾并精确写终值） */
export function springSettled(s: SpringState, target: number, posEps = 0.5, velEps = 5): boolean {
  return Math.abs(s.x - target) <= posEps && Math.abs(s.v) <= velEps;
}

/**
 * 系统「减少动态效果」。
 *
 * CSS 侧已经双向覆盖（index.css 里 4 条 prefers-reduced-motion），但**弹簧与逐帧写 scrollTop
 * 的翻页不经过 CSS**：前庭敏感用户开了系统开关之后，阅读器翻页仍然是一段 240ms 的整屏滚动
 * —— 这是最晕的一类。所有 animateSpring 的调用方（下拉刷新回弹、步进翻页）在此一次性生效。
 */
export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch { return false; }
}

export interface SpringAnimation {
  /** 立即取消（不再回调 onUpdate；已写出的中间值停留在画面上，由调用方决定怎么收尾） */
  cancel: () => void;
}

/**
 * 从 from 弹簧到 to：每帧 onUpdate(当前值)，收敛后精确写 to 并回调 onComplete。
 * initialVelocity 给定初速度（px/s）：手势/惯性滚动接续的动画应带速度出发，从静止起步必然发僵。
 * 返回取消函数；重复调用方应先取消上一个（本函数不排队）。
 */
export function animateSpring(opts: {
  from: number;
  to: number;
  stiffness?: number;
  damping?: number;
  /** 初速度（与位置同单位/秒）；不给则从静止出发 */
  initialVelocity?: number;
  onUpdate: (x: number) => void;
  onComplete?: () => void;
}): SpringAnimation {
  const stiffness = opts.stiffness ?? 170;
  const damping = opts.damping ?? 24;
  // 减少动态效果：直接把终值写出去，不排队、不占帧
  if (prefersReducedMotion()) {
    opts.onUpdate(opts.to);
    opts.onComplete?.();
    return { cancel: () => { /* 已瞬时完成，无需取消 */ } };
  }
  let state: SpringState = { x: opts.from, v: opts.initialVelocity ?? 0 };
  let raf = 0;
  let last = performance.now();
  let dead = false;
  const tick = (now: number) => {
    if (dead) return;
    const dt = (now - last) / 1000;
    last = now;
    state = springStep(state, opts.to, dt, stiffness, damping);
    opts.onUpdate(state.x);
    if (springSettled(state, opts.to)) {
      dead = true;
      opts.onUpdate(opts.to);
      opts.onComplete?.();
      return;
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return {
    cancel: () => {
      dead = true;
      cancelAnimationFrame(raf);
    },
  };
}
