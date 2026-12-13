// @vitest-environment jsdom
//
// 网络画像 + 策略表单测（含 4 处消费方的读值行为）：
//   · detectNetProfile：正常 / 缺 connection / navigator 缺失 / getter 抛错 / 垃圾字段
//   · policyFor：wifi / 4G / 3G / 2G / saveData / unknown 六种输入的完整策略对象
//   · effectiveCoverConcurrency / effectiveCoverPrefetch：max 档的低配闸门（其余档不闸）
//   · readerWindow.windowCounts：max 档逐字不变；弱网按 readerWindowScale 缩放且保底
//   · imageOffload：并发上限在**出队时**现读策略（含注入 setter 的回退口）
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectNetProfile,
  effectiveCoverConcurrency,
  effectiveCoverPrefetch,
  netPolicy,
  policyFor,
  refreshNetPolicy,
  setNetPolicyOverride,
  watchNetProfile,
  type NetPolicy,
  type NetProfile
} from "./profile";
import { windowCounts } from "../readerWindow";
import { decodeCover, setCoverConcurrency, shutdownCoverWorker } from "../imageOffload";
import type { CoverJob } from "../imageWorker";

// ── 策略表口径（与 src/core/net/profile.ts 的 POLICY_TABLE 一一对应；改口径两边一起改） ──
const MAX_POLICY: NetPolicy = {
  coverConcurrency: 8,
  coverPrefetchCount: 8,
  favoriteBatch: 4,
  readerWindowScale: 1,
  apiTimeoutScale: 1
};
const BALANCED_POLICY: NetPolicy = {
  coverConcurrency: 7,
  coverPrefetchCount: 7,
  favoriteBatch: 3,
  readerWindowScale: 1,
  apiTimeoutScale: 1
};
const BALANCED_3G_POLICY: NetPolicy = {
  coverConcurrency: 6,
  coverPrefetchCount: 6,
  favoriteBatch: 3,
  readerWindowScale: 0.9,
  apiTimeoutScale: 1.1
};
const LEAN_POLICY: NetPolicy = {
  coverConcurrency: 3,
  coverPrefetchCount: 3,
  favoriteBatch: 2,
  readerWindowScale: 0.75,
  apiTimeoutScale: 1.2
};
const LEAN_SAVE_DATA_POLICY: NetPolicy = {
  coverConcurrency: 4,
  coverPrefetchCount: 2,
  favoriteBatch: 2,
  readerWindowScale: 0.8,
  apiTimeoutScale: 1.3
};

interface FakeConnection extends EventTarget {
  type?: string;
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
  saveData?: boolean;
}

function makeConnection(fields: Partial<FakeConnection> = {}): FakeConnection {
  return Object.assign(new EventTarget(), fields);
}

function setConnection(value: unknown): void {
  Object.defineProperty(navigator, "connection", { value, configurable: true, writable: true });
}

function clearConnection(): void {
  Reflect.deleteProperty(navigator, "connection");
}

function setOnLine(value: boolean): void {
  Object.defineProperty(navigator, "onLine", { value, configurable: true, writable: true });
}

function clearOnLine(): void {
  Reflect.deleteProperty(navigator, "onLine");
}

function profile(over: Partial<NetProfile> = {}): NetProfile {
  return {
    online: true,
    connectionType: "unknown",
    effectiveType: "unknown",
    downlinkMbps: null,
    rttMs: null,
    saveData: false,
    ...over
  };
}

/** 低配闸门开关：isLowFx() 的手动覆盖优先于自动判定（core/lowfx） */
const LOWFX_MANUAL_KEY = "jmclient.lowfx.manual";
function setLowFx(on: boolean | null): void {
  if (on === null) localStorage.removeItem(LOWFX_MANUAL_KEY);
  else localStorage.setItem(LOWFX_MANUAL_KEY, on ? "1" : "0");
}

beforeEach(() => {
  setNetPolicyOverride(null);
  setCoverConcurrency(null);
  setLowFx(false); // 默认高配：jsdom 的 CSS.supports 结果不稳定，显式钉死低配闸门
  clearConnection();
  clearOnLine();
  refreshNetPolicy(); // 清掉上一用例留下的策略缓存
});

afterEach(() => {
  vi.unstubAllGlobals(); // 先还原（有用例把 navigator 整个 stub 掉了）
  setNetPolicyOverride(null);
  setCoverConcurrency(null);
  setLowFx(null);
  shutdownCoverWorker();
  FakeWorker.instances.length = 0;
  clearConnection();
  clearOnLine();
  refreshNetPolicy();
});

describe("detectNetProfile：读浏览器的网络事实，绝不抛", () => {
  it("没有 navigator.connection（桌面 Electron / 老内核）：全部 unknown", () => {
    expect(detectNetProfile()).toEqual(profile());
  });

  it("navigator 缺失（SSR / node 环境）：不抛，按在线 + unknown", () => {
    vi.stubGlobal("navigator", undefined);
    expect(() => detectNetProfile()).not.toThrow();
    expect(detectNetProfile()).toEqual(profile());
  });

  it("正常读出 type / effectiveType / downlink / rtt / saveData", () => {
    setConnection({ type: "cellular", effectiveType: "3g", downlink: 1.6, rtt: 300, saveData: false });
    expect(detectNetProfile()).toEqual({
      online: true,
      connectionType: "cellular",
      effectiveType: "3g",
      downlinkMbps: 1.6,
      rttMs: 300,
      saveData: false
    });
  });

  it("connection 的 getter 本身抛错：回落 unknown，不向调用方抛", () => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      get() {
        throw new Error("blocked by shell");
      }
    });
    expect(() => detectNetProfile()).not.toThrow();
    expect(detectNetProfile()).toEqual(profile());
  });

  it("字段是垃圾值：逐项回落 unknown / null / false，不抛", () => {
    setConnection({ type: "bluetooth", effectiveType: "5g", downlink: Number.NaN, rtt: -1, saveData: "yes" });
    expect(detectNetProfile()).toEqual(profile());
  });

  it("navigator.onLine=false 原样带出（离线只报告事实，不降策略）", () => {
    setOnLine(false);
    expect(detectNetProfile().online).toBe(false);
    expect(policyFor(detectNetProfile())).toEqual(MAX_POLICY);
  });
});

describe("policyFor：五档策略（Wi-Fi 拉满，移动网络只轻微节流，省流才明显降档）", () => {
  it("wifi / ethernet / unknown（拿不到网络信息）= max 满档 8/8/4/1/1", () => {
    expect(policyFor(profile({ connectionType: "wifi" }))).toEqual(MAX_POLICY);
    expect(policyFor(profile({ connectionType: "ethernet" }))).toEqual(MAX_POLICY);
    expect(policyFor(profile({ connectionType: "unknown" }))).toEqual(MAX_POLICY);
    expect(policyFor(profile())).toEqual(MAX_POLICY);
  });

  it("蜂窝 4G = balanced 7/7/3/1/1（只比 Wi-Fi 少一点点）", () => {
    expect(policyFor(profile({ connectionType: "cellular", effectiveType: "4g" }))).toEqual(BALANCED_POLICY);
    // 蜂窝但档位未知：取最轻的一档，不过度节流
    expect(policyFor(profile({ connectionType: "cellular" }))).toEqual(BALANCED_POLICY);
  });

  it("蜂窝 3G = balanced3g 6/6/3/0.9/1.1", () => {
    expect(policyFor(profile({ connectionType: "cellular", effectiveType: "3g" }))).toEqual(BALANCED_3G_POLICY);
  });

  it("蜂窝 2G / slow-2G = lean 3/3/2/0.75/1.2", () => {
    expect(policyFor(profile({ connectionType: "cellular", effectiveType: "2g" }))).toEqual(LEAN_POLICY);
    expect(policyFor(profile({ connectionType: "cellular", effectiveType: "slow-2g" }))).toEqual(LEAN_POLICY);
  });

  it("省流开关只作用于蜂窝：蜂窝省流 = leanSaveData 4/2/2/0.8/1.3，Wi-Fi 省流仍 max", () => {
    // Wi-Fi 不计量：省流开关不降档（用户口径：Wi-Fi 速度拉满）
    expect(policyFor(profile({ saveData: true }))).toEqual(MAX_POLICY);
    expect(policyFor(profile({ connectionType: "wifi", saveData: true }))).toEqual(MAX_POLICY);
    // 蜂窝下省流压过 2g/3g/4g 档位：统一温和下调到 4/2/2
    expect(policyFor(profile({ connectionType: "cellular", saveData: true }))).toEqual(LEAN_SAVE_DATA_POLICY);
    expect(policyFor(profile({ connectionType: "cellular", effectiveType: "2g", saveData: true }))).toEqual(LEAN_SAVE_DATA_POLICY);
  });

  it("返回新对象：消费方改它不会污染下一档", () => {
    const p = policyFor(profile());
    p.coverConcurrency = 1;
    expect(policyFor(profile())).toEqual(MAX_POLICY);
  });
});

describe("effectiveCoverConcurrency / effectiveCoverPrefetch：max 档的低配闸门", () => {
  it("高配 + max：拉满 8/8", () => {
    setLowFx(false);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    expect(effectiveCoverConcurrency()).toBe(8);
    expect(effectiveCoverPrefetch()).toBe(8);
  });

  it("低配 + max：压回 6/6（老机型不被 Wi-Fi 满档拖垮）", () => {
    setLowFx(true);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    expect(effectiveCoverConcurrency()).toBe(6);
    expect(effectiveCoverPrefetch()).toBe(6);
  });

  it("低配 + 非 max 档：不额外加闸门（4G 7 / 3G 6 / 2G 3 原样）", () => {
    setLowFx(true);
    setConnection(makeConnection({ type: "cellular", effectiveType: "4g" }));
    refreshNetPolicy();
    expect(effectiveCoverConcurrency()).toBe(7);
    expect(effectiveCoverPrefetch()).toBe(7);
    setConnection(makeConnection({ type: "cellular", effectiveType: "3g" }));
    refreshNetPolicy();
    expect(effectiveCoverConcurrency()).toBe(6);
    expect(effectiveCoverPrefetch()).toBe(6);
    setConnection(makeConnection({ type: "cellular", effectiveType: "2g" }));
    refreshNetPolicy();
    expect(effectiveCoverConcurrency()).toBe(3);
    expect(effectiveCoverPrefetch()).toBe(3);
  });

  it("省流档只作用于蜂窝：Wi-Fi + 省流仍拉满（低配闸门压回 6），蜂窝省流 = 4 / 2 不套闸门", () => {
    setLowFx(true);
    setConnection(makeConnection({ type: "wifi", saveData: true }));
    refreshNetPolicy();
    // Wi-Fi 不计量：省流开关不降档；但低配设备仍被闸门压回 6 / 6
    expect(effectiveCoverConcurrency()).toBe(6);
    expect(effectiveCoverPrefetch()).toBe(6);
    setConnection(makeConnection({ type: "cellular", effectiveType: "4g", saveData: true }));
    refreshNetPolicy();
    // 蜂窝 + 省流：温和下调，低配闸门只管 max 档，所以这里就是表里的 4 / 2
    expect(effectiveCoverConcurrency()).toBe(4);
    expect(effectiveCoverPrefetch()).toBe(2);
  });
});

describe("netPolicy：模块缓存 + 事件订阅（不靠定时器）", () => {
  it("默认（jsdom 没有 connection）= max，且与 policyFor(detectNetProfile()) 一致", () => {
    expect(netPolicy()).toEqual(MAX_POLICY);
    expect(netPolicy()).toEqual(policyFor(detectNetProfile()));
  });

  it("connection.change：watch 回调与缓存一起更新；取消后不再变", () => {
    const conn = makeConnection({ type: "cellular", effectiveType: "3g" });
    setConnection(conn);
    const seen: NetPolicy[] = [];
    const stop = watchNetProfile((_p, policy) => seen.push(policy));
    expect(seen.length).toBe(1); // 订阅即先报一次当前值
    expect(seen[0]).toEqual(BALANCED_3G_POLICY);
    expect(netPolicy()).toEqual(BALANCED_3G_POLICY);
    conn.effectiveType = "2g";
    conn.dispatchEvent(new Event("change"));
    expect(seen.length).toBe(2);
    expect(seen[1]).toEqual(LEAN_POLICY);
    expect(netPolicy()).toEqual(LEAN_POLICY);
    stop();
    conn.effectiveType = "4g";
    conn.dispatchEvent(new Event("change"));
    expect(seen.length).toBe(2);
  });

  it("online / offline 事件也会重算画像（只改 online 事实，不降策略）", () => {
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    const profiles: NetProfile[] = [];
    const stop = watchNetProfile((p) => profiles.push(p));
    expect(profiles.length).toBe(1);
    setOnLine(false);
    window.dispatchEvent(new Event("offline"));
    expect(profiles.length).toBe(2);
    expect(profiles[1].online).toBe(false);
    stop();
    setOnLine(true);
    window.dispatchEvent(new Event("online"));
    expect(profiles.length).toBe(2);
  });

  it("没有显式 watch 时，netPolicy() 懒订阅 connection.change 也能跟上", () => {
    const conn = makeConnection({ type: "wifi", effectiveType: "4g" });
    setConnection(conn);
    expect(netPolicy()).toEqual(MAX_POLICY); // 这次调用顺带挂上 change 监听
    conn.type = "cellular";
    conn.effectiveType = "3g";
    conn.dispatchEvent(new Event("change"));
    expect(netPolicy()).toEqual(BALANCED_3G_POLICY);
  });
});

describe("readerWindow.windowCounts：max 档逐字不变，弱网按 readerWindowScale 缩放", () => {
  it("max 档（scale = 1.0）：与既有取值逐字一致", () => {
    expect(windowCounts(1, false)).toEqual({ ahead: 6, behind: 3 });
    expect(windowCounts(-1, false)).toEqual({ ahead: 3, behind: 6 });
    expect(windowCounts(0, false)).toEqual({ ahead: 5, behind: 4 });
    expect(windowCounts(1, true)).toEqual({ ahead: 2, behind: 1 });
    expect(windowCounts(-1, true)).toEqual({ ahead: 1, behind: 2 });
    expect(windowCounts(0, true)).toEqual({ ahead: 2, behind: 2 });
  });

  it("balanced 4G（scale = 1.0）同样不动", () => {
    setConnection(makeConnection({ type: "cellular", effectiveType: "4g" }));
    refreshNetPolicy();
    expect(windowCounts(1, false)).toEqual({ ahead: 6, behind: 3 });
  });

  it("3G（0.9）：向下取整，方向名额仍对调", () => {
    setConnection(makeConnection({ type: "cellular", effectiveType: "3g" }));
    refreshNetPolicy();
    expect(windowCounts(1, false)).toEqual({ ahead: 5, behind: 2 });
    expect(windowCounts(-1, false)).toEqual({ ahead: 2, behind: 5 });
    expect(windowCounts(0, false)).toEqual({ ahead: 4, behind: 3 });
    expect(windowCounts(1, true)).toEqual({ ahead: 1, behind: 1 });
  });

  it("2G（0.75）/ 省流（0.8）：窗口更窄，两侧各保底 1 页（合计不少于 2 页）", () => {
    setConnection(makeConnection({ type: "cellular", effectiveType: "2g" }));
    refreshNetPolicy();
    expect(windowCounts(1, false)).toEqual({ ahead: 4, behind: 2 });
    expect(windowCounts(0, false)).toEqual({ ahead: 3, behind: 3 });
    for (const dir of [-1, 0, 1] as const) {
      for (const low of [false, true]) {
        const w = windowCounts(dir, low);
        expect(w.ahead).toBeGreaterThanOrEqual(1);
        expect(w.behind).toBeGreaterThanOrEqual(1);
        expect(w.ahead + w.behind).toBeGreaterThanOrEqual(2);
      }
    }
    setConnection(makeConnection({ type: "cellular", effectiveType: "4g", saveData: true }));
    refreshNetPolicy();
    expect(windowCounts(1, false)).toEqual({ ahead: 4, behind: 2 });
    // Wi-Fi 下省流开关不降档：速度拉满（与默认逐字一致）
    setConnection(makeConnection({ type: "wifi", saveData: true }));
    refreshNetPolicy();
    expect(windowCounts(1, false)).toEqual({ ahead: 6, behind: 3 });
  });

  it("非法 scale（0 / 负数 / NaN）：原样返回，不把窗口关掉", () => {
    for (const readerWindowScale of [0, -1, Number.NaN]) {
      setNetPolicyOverride({ ...MAX_POLICY, readerWindowScale });
      expect(windowCounts(1, false)).toEqual({ ahead: 6, behind: 3 });
    }
  });
});

/** 假 Worker：只记录主线程派发了哪些任务，用来观察出队节奏 */
class FakeWorker {
  static instances: FakeWorker[] = [];
  posted: CoverJob[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;

  constructor(_url: unknown, _opts?: unknown) {
    FakeWorker.instances.push(this);
  }

  postMessage(job: CoverJob): void {
    this.posted.push(job);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** 模拟 Worker 回包（ok:true、无位图；decodeCover 会当失败 → null，这里只关心出队节奏） */
  reply(id: number): void {
    this.onmessage?.({ data: { id, ok: true, cached: false } } as unknown as MessageEvent);
  }
}

function activeWorker(): FakeWorker {
  const w = FakeWorker.instances[FakeWorker.instances.length - 1];
  if (!w) throw new Error("imageOffload 没有创建 Worker");
  return w;
}

describe("imageOffload：并发上限在出队时现读策略（不写死常量）", () => {
  beforeEach(() => {
    FakeWorker.instances.length = 0;
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("OffscreenCanvas", class OffscreenCanvasStub {});
    vi.stubGlobal("createImageBitmap", () => Promise.resolve({}));
  });

  it("max 档 + 高配：同时在途 8（策略值）", () => {
    setLowFx(false);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    for (let i = 0; i < 20; i += 1) void decodeCover(`https://img.example/${i}.jpg`, 56, 72);
    expect(activeWorker().posted.length).toBe(8);
  });

  it("max 档 + 低配：只派 6（低配闸门生效）", () => {
    setLowFx(true);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    for (let i = 0; i < 20; i += 1) void decodeCover(`https://img.example/${i}.jpg`, 56, 72);
    expect(activeWorker().posted.length).toBe(6);
  });

  it("在途已满时切到 2G：后续出队按新策略 3 补位，旧在途自然排空", () => {
    setLowFx(false);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    for (let i = 0; i < 20; i += 1) void decodeCover(`https://img.example/${i}.jpg`, 56, 72);
    const w = activeWorker();
    expect(w.posted.length).toBe(8);
    // 切网：出队时现读，所以在途降到 3 后才会再补
    setConnection(makeConnection({ type: "cellular", effectiveType: "2g" }));
    refreshNetPolicy();
    for (let i = 0; i < 6; i += 1) w.reply(w.posted[i].id);
    // 8 张里回掉 6 张 → 在途 2，2 < 3 只补 1 张（不是补回 8）
    expect(w.posted.length).toBe(9);
  });

  it("max 档 8 并发也不卡队列：回包持续出队直到全部派发完", () => {
    setLowFx(false);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    const total = 12;
    for (let i = 0; i < total; i += 1) void decodeCover(`https://img.example/${i}.jpg`, 56, 72);
    const w = activeWorker();
    expect(w.posted.length).toBe(8);
    for (let answered = 0; answered < total; answered += 1) {
      const job = w.posted[answered];
      if (!job) break;
      w.reply(job.id);
    }
    expect(w.posted.length).toBe(total);
  });

  it("注入 setter 优先于策略值（测试/宿主回退口）", () => {
    setLowFx(false);
    setConnection(makeConnection({ type: "wifi", effectiveType: "4g" }));
    refreshNetPolicy();
    setCoverConcurrency(2);
    for (let i = 0; i < 6; i += 1) void decodeCover(`https://img.example/${i}.jpg`, 56, 72);
    expect(activeWorker().posted.length).toBe(2);
  });
});
