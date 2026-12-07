// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fetchNetworkFingerprint, loadHostConfig, pickLiveLine, selectionFresh } from "./host";
import { FALLBACK_JM3_SERVER, HOST_KEY_SECRET, HOST_URLS, UI_KEYS } from "./constants";
import { md5Hex } from "./crypto";
import AES from "crypto-js/aes";
import ECB from "crypto-js/mode-ecb";
import Pkcs7 from "crypto-js/pad-pkcs7";
import Utf8 from "crypto-js/enc-utf8";

/**
 * 探活选线路（`pickLiveLine`）—— 修的是"约 1/4 冷启动挑到死线路，登录永远网络连接失败"。
 *
 * 三条判据（每条都对应一个真实故障形态）：
 *   1. **403/500 也算活**：jm 各线路对 `GET /` 就是返回 403，看 `resp.ok` 会把所有线路都判死；
 *   2. **谁先应答谁赢**：死线路会一直等到超时，用 `Promise.all` 等于把首屏交给最慢的那条；
 *   3. **全不通返回空串**：调用方据此退回原来的随机选择，行为不能比改造前更差。
 */
function stubFetch(impl: (url: string) => Promise<Response>) {
  const spy = vi.fn((u: string | URL | Request) => impl(String(u)));
  vi.stubGlobal("fetch", spy);
  return spy;
}

const resp = (status: number) => new Response("x", { status });

beforeEach(() => { vi.unstubAllGlobals(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** 用与 parseHostText 相反的加密造一份真实线路表密文，测竞速不必假设解密细节 */
function hostCipherText(cfg: unknown): string {
  const key = Utf8.parse(md5Hex(HOST_KEY_SECRET));
  return AES.encrypt(JSON.stringify(cfg), key, { mode: ECB, padding: Pkcs7 }).toString();
}
const HOST_CFG = { jm3_Server: [["line1.test", "線路1"]] };

describe("loadHostConfig：三条镜像并行竞速（原来串行，最坏等 18s）", () => {
  beforeEach(() => { localStorage.clear(); });

  it("第一条慢（1.2s 后失败）、第二条快成功：不等第一条就返回线路表", async () => {
    stubFetch((u) => {
      if (u === HOST_URLS[0]) return new Promise<Response>((_, rej) => setTimeout(() => rej(new Error("timeout")), 1200));
      if (u === HOST_URLS[1]) return Promise.resolve(new Response(hostCipherText(HOST_CFG)));
      return Promise.reject(new Error("unexpected url: " + u));
    });
    const t0 = Date.now();
    const cfg = await loadHostConfig();
    expect(cfg.jm3_Server).toEqual(HOST_CFG.jm3_Server);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("全部失败且无缓存：回落到内置线路表快照（全新安装死在门口的防线）", async () => {
    stubFetch(() => Promise.reject(new TypeError("[network] failed")));
    await expect(loadHostConfig()).resolves.toEqual({ Setting: [], Server: [], jm3_Server: FALLBACK_JM3_SERVER });
  });

  it("全部失败时回退到已过期的本地缓存（有总比没有强）", async () => {
    localStorage.setItem(UI_KEYS.hostConfigCache, JSON.stringify({ ts: Date.now() - 13 * 3600 * 1000, cfg: HOST_CFG }));
    stubFetch(() => Promise.reject(new TypeError("[network] failed")));
    await expect(loadHostConfig()).resolves.toEqual(HOST_CFG);
  });
});

describe("网络指纹与选优记忆判据（借鉴 Hentai-Park）", () => {
    it("带指纹的记忆：同出口不过期也新鲜，换出口立刻失效", () => {
      const now = Date.now();
      expect(selectionFresh("fpA", now - 30 * 24 * 3600 * 1000, "fpA", now)).toBe(true);
      expect(selectionFresh("fpA", now, "fpB", now)).toBe(false);
      expect(selectionFresh("fpA", now, "", now)).toBe(false);
    });

    it("旧记忆没有指纹时回落 TTL", () => {
      const now = Date.now();
      expect(selectionFresh("", now - 1000, "fpX", now)).toBe(true);
      expect(selectionFresh("", now - 46 * 60 * 1000, "fpX", now)).toBe(false);
      expect(selectionFresh("", 0, "fpX", now)).toBe(false);
    });

    it("fetchNetworkFingerprint：同 IP 同指纹、异 IP 异指纹、非 200 空串", async () => {
      stubFetch(async (u) => {
        if (u.includes("a.test")) return new Response("fl=1\nip=203.0.113.7\nloc=CN", { status: 200 });
        if (u.includes("b.test")) return new Response("ip=198.51.100.9", { status: 200 });
        return new Response("nope", { status: 403 });
      });
      const fa = await fetchNetworkFingerprint("a.test");
      const fb = await fetchNetworkFingerprint("b.test");
      const fc = await fetchNetworkFingerprint("c.test");
      expect(fa).toBeTruthy();
      expect(fa).toBe(await fetchNetworkFingerprint("https://a.test/path"));
      expect(fb).toBeTruthy();
      expect(fa).not.toBe(fb);
      expect(fc).toBe("");
    });
  });


describe("pickLiveLine：并行探活挑线路", () => {
  it("返回应答的那条线路；403 也算活（不能看 resp.ok）", async () => {
    stubFetch(async (u) => {
      if (u.includes("dead.test")) throw new TypeError("[network] fetch failed");
      return resp(403);
    });
    await expect(pickLiveLine(["dead.test", "live.test"])).resolves.toBe("live.test");
  });

  it("全部不通时返回空串（调用方退回随机选择）", async () => {
    stubFetch(async () => { throw new TypeError("[network] fetch failed"); });
    await expect(pickLiveLine(["a.test", "b.test"])).resolves.toBe("");
  });

  it("没有候选时立刻返回空串，不发请求", async () => {
    const spy = stubFetch(async () => resp(200));
    await expect(pickLiveLine([])).resolves.toBe("");
    expect(spy).not.toHaveBeenCalled();
  });

  it("重复的候选只探一次", async () => {
    const spy = stubFetch(async () => resp(403));
    await expect(pickLiveLine(["a.test", "a.test"])).resolves.toBe("a.test");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("慢线路不拖住结果：快的那条先应答就直接返回（不等超时）", async () => {
    const seen: string[] = [];
    stubFetch((u) => {
      seen.push(u);
      // slow.test 永远不成功（模拟建不起连接的线路），fast.test 立刻应答
      if (u.includes("slow.test")) return new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000));
      return Promise.resolve(resp(403));
    });
    const t0 = Date.now();
    const winner = await pickLiveLine(["slow.test", "fast.test"], 4000);
    expect(winner).toBe("fast.test");
    expect(Date.now() - t0).toBeLessThan(1000); // 明显小于 slow 的 5s
    expect(seen.length).toBe(2);
  });
});
