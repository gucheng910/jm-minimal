// @vitest-environment jsdom
/**
 * LottieLoader 的**一条契约**：系统开了「减少动态效果」时必须回落静态转圈，不许起 Lottie。
 *
 * 为什么值得钉住：CSS 的全局 reduce 规则只能压 `animation` / `transition`，压不住
 * lottie-web 的 JS 循环播放；而它是阅读器首屏唯一的持续动效。改坏了不会报错、不会崩，
 * 只是前庭敏感的用户又要盯着一个不停转的光圈 —— 属于"静态检查看不见"的那类回归。
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import LottieLoader from "./LottieLoader";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const origMatchMedia = window.matchMedia;

function stubReducedMotion(on: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (q: string) => ({
      matches: on && /prefers-reduced-motion/.test(q),
      media: q,
      onchange: null,
      addEventListener() { /* noop */ },
      removeEventListener() { /* noop */ },
      addListener() { /* noop */ },
      removeListener() { /* noop */ },
      dispatchEvent() { return false; },
    }),
  });
}

const roots: Array<{ unmount: () => void }> = [];
const hosts: HTMLElement[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) act(() => { r.unmount(); });
  for (const h of hosts.splice(0)) h.remove();
  if (origMatchMedia) Object.defineProperty(window, "matchMedia", { configurable: true, value: origMatchMedia });
  else delete (window as unknown as { matchMedia?: unknown }).matchMedia;
});

function render(): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => { root.render(createElement(LottieLoader, { size: 64 })); });
  return host;
}

describe("LottieLoader：减少动态效果", () => {
  it("开启 reduce → 只渲染静态转圈，不挂 Lottie 容器", () => {
    stubReducedMotion(true);
    const host = render();
    expect(host.querySelector(".loading-spinner")).not.toBeNull();
    expect(host.querySelector(".lottie-loader")).toBeNull();
  });

  it("没开 reduce → 仍然走 Lottie 容器（默认行为不变）", () => {
    stubReducedMotion(false);
    const host = render();
    expect(host.querySelector(".lottie-loader")).not.toBeNull();
    expect(host.querySelector(".loading-spinner")).toBeNull();
  });
});