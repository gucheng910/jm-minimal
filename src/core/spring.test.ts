import { afterEach, describe, expect, it, vi } from "vitest";
import { animateSpring, springSettled, springStep } from "./spring";

/** 确定性模拟：固定 60fps 步进足够久，看弹簧的收敛/过冲形态（不依赖真实设备帧率） */
function simulate(from: number, to: number, stiffness: number, damping: number, seconds = 2) {
  let s = { x: from, v: 0 };
  let maxX = from;
  let minX = from;
  const dt = 1 / 60;
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) {
    s = springStep(s, to, dt, stiffness, damping);
    if (s.x > maxX) maxX = s.x;
    if (s.x < minX) minX = s.x;
  }
  return { state: s, maxX, minX };
}

describe("springStep：收敛与过冲形态", () => {
  it("临界附近阻尼（170/26）：2 秒内收敛且几乎不过冲", () => {
    const r = simulate(0, 100, 170, 26);
    expect(springSettled(r.state, 100)).toBe(true);
    expect(r.maxX).toBeLessThan(101);
  });

  it("低阻尼（170/10）有可感过冲：越过目标再回落", () => {
    const r = simulate(0, 100, 170, 10);
    expect(r.maxX).toBeGreaterThan(108);
    expect(springSettled(r.state, 100)).toBe(true);
  });

  it("反向补间（100→0）同样收敛（回弹场景）", () => {
    const r = simulate(100, 0, 170, 22);
    expect(springSettled(r.state, 0)).toBe(true);
    expect(Math.abs(r.state.x)).toBeLessThan(0.5);
  });

  it("巨大 dt 被钳制：切后台回来一大帧也不会炸成 NaN/穿透", () => {
    const s = springStep({ x: 0, v: 0 }, 100, 5, 170, 24);
    expect(Number.isFinite(s.x)).toBe(true);
    expect(Number.isFinite(s.v)).toBe(true);
    expect(s.x).toBeLessThan(500);
  });

  it("负 dt / 零 dt 不动", () => {
    expect(springStep({ x: 42, v: 3 }, 100, 0, 170, 24)).toEqual({ x: 42, v: 3 });
    expect(springStep({ x: 42, v: 3 }, 100, -1, 170, 24).x).toBe(42);
  });
});

describe("animateSpring：rAF 驱动与取消", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  /** 手工 rAF 泵：回调入队、测试逐帧喂时间戳，完全确定性 */
  function stubRaf() {
    let queue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.push({ id, cb });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { queue = queue.filter((q) => q.id !== id); });
    return {
      pump(now: number) {
        const q = queue;
        queue = [];
        for (const { cb } of q) cb(now);
      },
      pending: () => queue.length,
    };
  }

  it("逐帧回调到终点并精确收尾（最后一帧写 to 本身）", () => {
    const raf = stubRaf();
    const seen: number[] = [];
    let completed = false;
    const t0 = performance.now();
    animateSpring({
      from: 0, to: 50, stiffness: 170, damping: 26,
      onUpdate: (x) => seen.push(x),
      onComplete: () => { completed = true; },
    });
    for (let t = 16; t <= 3000 && !completed; t += 16) raf.pump(t0 + t);
    expect(completed).toBe(true);
    expect(seen[seen.length - 1]).toBe(50);
    expect(seen.length).toBeGreaterThan(5);
    expect(raf.pending()).toBe(0);
  });

  it("cancel 后不再回调（手势接管时立即停）", () => {
    const raf = stubRaf();
    const seen: number[] = [];
    const t0 = performance.now();
    const anim = animateSpring({ from: 0, to: 50, onUpdate: (x) => seen.push(x) });
    raf.pump(t0 + 16);
    const n = seen.length;
    anim.cancel();
    raf.pump(t0 + 32);
    raf.pump(t0 + 48);
    expect(seen.length).toBe(n);
    expect(raf.pending()).toBe(0);
  });
});
