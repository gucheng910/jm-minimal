// @vitest-environment jsdom
/**
 * 幕布的**几何契约**：半径必须覆盖到最远角（少一点屏幕边上就露出旧页），
 * 以及「挂上 → 全黑 → 揭幕移除」这条生命周期不能把元素漏在 DOM 里。
 */
import { afterEach, describe, expect, it } from "vitest";
import { coverRadius, coverScreenAt, coverScreenNow, curtainActive, dropCurtain, revealScreen } from "./curtain";

afterEach(() => { dropCurtain(); });

describe("coverRadius：扩圈半径", () => {
  it("中心点到四角", () => {
    // 400×800 的中心 (200,400)：dx=200, dy=400 → √(40000+160000)=√200000≈448
    expect(coverRadius(200, 400, 400, 800)).toBe(448);
  });

  it("左上角点：半径 = 对角线", () => {
    expect(coverRadius(0, 0, 300, 400)).toBe(500);
  });

  it("右下角点：半径同样是对角线", () => {
    expect(coverRadius(300, 400, 300, 400)).toBe(500);
  });

  it("点落在视口外（元素滚出屏幕）时取绝对值，不许返回负数", () => {
    expect(coverRadius(-40, 900, 360, 640)).toBeGreaterThan(0);
  });
});

describe("幕布生命周期", () => {
  it("coverScreenAt(0) 挂上元素并全黑", async () => {
    await coverScreenAt(10, 10, 0);
    const el = document.querySelector<HTMLElement>(".jm-curtain");
    expect(el).not.toBeNull();
    expect(el!.style.opacity).toBe("1");
    expect(el!.style.transform).toBe("scale(1)");
    expect(curtainActive()).toBe(true);
  });

  it("revealScreen(0) 把元素从 DOM 里摘干净（不留黑块）", async () => {
    await coverScreenAt(10, 10, 0);
    await revealScreen(0);
    expect(document.querySelector(".jm-curtain")).toBeNull();
    expect(curtainActive()).toBe(false);
  });

  it("coverScreenNow：无动画铺满（返回详情的第一帧）", () => {
    coverScreenNow();
    const el = document.querySelector<HTMLElement>(".jm-curtain");
    expect(el).not.toBeNull();
    expect(el!.style.transition).toBe("none");
    expect(el!.style.transform).toBe("none");
    expect(el!.style.borderRadius).toBe("0px");
  });

  it("dropCurtain 兜底移除（异常路径不留黑屏）", () => {
    coverScreenNow();
    dropCurtain();
    expect(document.querySelector(".jm-curtain")).toBeNull();
  });
});