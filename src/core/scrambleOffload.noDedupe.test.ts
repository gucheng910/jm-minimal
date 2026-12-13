// @vitest-environment jsdom
/**
 * 回归：**同一 key 的两次融合请求必须各自独立，不许共享同一个 ImageBitmap**。
 *
 * 2026-12-13 真机报过「Failed to execute 'drawImage' ... The image source is detached」：
 * 当时按 key 做了 in-flight 去重，窗口边缘抖动（同一页卸载后立刻重挂）的两份组件拿到同一张位图，
 * 旧实例卸载时按自己的生命周期 close()，新实例随即 drawImage 就抛 detached。
 * 位图没有引用计数，谁都不敢替别人决定何时回收 —— 这条测试钉住「不去重」这个决定。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeFusedPage, shutdownScrambleWorker } from "./scrambleOffload";

interface Posted { id: number; url: string }
const posted: Posted[] = [];

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  /** 不建真线程：照 Workers 的最小接口留个桩 */
  postMessage(msg: Posted) {
    posted.push({ id: msg.id, url: msg.url });
  }
  terminate() { /* noop */ }
}

const g = globalThis as unknown as { Worker?: unknown; OffscreenCanvas?: unknown; createImageBitmap?: unknown };
const saved = { Worker: g.Worker, OffscreenCanvas: g.OffscreenCanvas, createImageBitmap: g.createImageBitmap };

beforeEach(() => {
  posted.length = 0;
  g.Worker = FakeWorker;
  g.OffscreenCanvas = class { };
  g.createImageBitmap = async () => ({ width: 1, height: 1, close() { /* noop */ } });
});

afterEach(() => {
  shutdownScrambleWorker(); // 作废在途请求 + 清掉 12s 超时定时器
  g.Worker = saved.Worker;
  g.OffscreenCanvas = saved.OffscreenCanvas;
  g.createImageBitmap = saved.createImageBitmap;
});

describe("decodeFusedPage：同一个 key 不去重", () => {
  it("两次调用发两条独立请求（各自有自己的 id）", async () => {
    const url = "https://img.test/media/photos/1/00001.webp";
    const key = "fused:" + url;
    const p1 = decodeFusedPage(url, 7, false, undefined, { key });
    const p2 = decodeFusedPage(url, 7, false, undefined, { key });
    expect(posted.length).toBe(2);
    expect(posted[0].id).not.toBe(posted[1].id);
    // 收工：关 worker 会把在途请求一律 resolve(null)（调用方据此回落 <img>）
    shutdownScrambleWorker();
    expect(await p1).toBeNull();
    expect(await p2).toBeNull();
  });
});