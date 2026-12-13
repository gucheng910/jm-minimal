// 网络环境画像 + 策略表（2026-12-13）
//
// 为什么要这层：同样一次请求/预取，在 Wi-Fi 和 2G 下该用的并发、批量、超时完全不同。
// 这里只做两件事：把浏览器的网络事实读出来（navigator.connection / navigator.onLine），
// 折成一张策略表；消费方读 netPolicy() / effective* 即可，不再各自判断网络。
//
// 三条口径（改之前先看）：
//   1. **Wi-Fi 拉满，移动网络只轻微节流（体验优先），省流开关才明显降档** —— 见 POLICY_TABLE。
//      Wi-Fi / 以太网 / 拿不到网络信息（unknown）都按 max 档：等于现状或更好，绝不因为读不到就降档。
//   2. **绝不抛**：navigator 缺失、connection 的 getter 抛错、字段是垃圾值，全部逐项回落 unknown。
//   3. **不新增定时器**：只在 online / offline / connection.change 事件上重算（watchNetProfile 或 netPolicy() 的懒订阅）。
import { isLowFx } from "../lowfx";

/** 连接类型：浏览器给不出的一律 unknown（蓝牙 / wimax 等不关心，也归 unknown） */
export type ConnectionType = "wifi" | "cellular" | "ethernet" | "none" | "unknown";

/** 有效带宽档（Network Information API 的 effectiveType） */
export type EffectiveType = "slow-2g" | "2g" | "3g" | "4g" | "unknown";

/** 一次网络画像（纯数据） */
export interface NetProfile {
  /** navigator.onLine（拿不到按在线处理：绝不因为读不到状态就把功能关掉） */
  online: boolean;
  connectionType: ConnectionType;
  effectiveType: EffectiveType;
  /** 下行 Mbps（浏览器估算值；拿不到为 null） */
  downlinkMbps: number | null;
  /** 往返时延 ms（浏览器估算值；拿不到为 null） */
  rttMs: number | null;
  /** 省流模式（系统级开关） */
  saveData: boolean;
}

/** 一张策略表：消费方按需取其中一项 */
export interface NetPolicy {
  /** 封面解码/预热同时在途的任务数（core/imageOffload 每次出队现读） */
  coverConcurrency: number;
  /** 首屏/翻页预取的封面张数（ui/AlbumCard.prefetchCovers 的默认值） */
  coverPrefetchCount: number;
  /** 收藏一次并发取几页（ui/LibPage → core/favoritesPage.favoriteBatchPlan 的 batch） */
  favoriteBatch: number;
  /** 请求超时的倍数（core/api 用；1 = 现状） */
  apiTimeoutScale: number;
  /** 阅读器渲染窗口的倍数（core/readerWindow.windowCounts 内部缩放；1 = 现状） */
  readerWindowScale: number;
}

/** 策略档位：max（Wi-Fi 满档）/ balanced（4G）/ balanced3g（3G）/ lean（2G）/ leanSaveData（省流） */
export type PolicyTier = "max" | "balanced" | "balanced3g" | "lean" | "leanSaveData";

const POLICY_TIERS: readonly PolicyTier[] = ["max", "balanced", "balanced3g", "lean", "leanSaveData"];

/**
 * 策略表 —— **数值只此一份**（policyFor 与 effective* 都从这里取，改口径只改这张表）。
 *
 * 产品口径：**Wi-Fi 速度拉满，移动网络只做轻微节流（体验优先），只有省流开关才明显降档**。
 *
 *   档位          适用网络                   并发  预取  收藏批  阅读窗口  超时
 *   max           wifi / ethernet / unknown   8     8     4      1.0      1.0
 *   balanced      cellular + 4g               7     7     3      1.0      1.0
 *   balanced3g    cellular + 3g               6     6     3      0.9      1.1
 *   lean          cellular 2g / slow-2g       3     3     2      0.75     1.2
 *   leanSaveData  省流（saveData=true）        4     2     2      0.8      1.3
 *
 * ⚠️ max 档的并发/预取还要再过一道**低配闸门**（老内核压回 6，见 effectiveCoverConcurrency /
 *    effectiveCoverPrefetch）；其余档位不再额外降。低配判定见 core/lowfx。
 */
const POLICY_TABLE: Record<PolicyTier, NetPolicy> = {
  max: { coverConcurrency: 8, coverPrefetchCount: 8, favoriteBatch: 4, readerWindowScale: 1, apiTimeoutScale: 1 },
  balanced: { coverConcurrency: 7, coverPrefetchCount: 7, favoriteBatch: 3, readerWindowScale: 1, apiTimeoutScale: 1 },
  balanced3g: { coverConcurrency: 6, coverPrefetchCount: 6, favoriteBatch: 3, readerWindowScale: 0.9, apiTimeoutScale: 1.1 },
  lean: { coverConcurrency: 3, coverPrefetchCount: 3, favoriteBatch: 2, readerWindowScale: 0.75, apiTimeoutScale: 1.2 },
  leanSaveData: { coverConcurrency: 4, coverPrefetchCount: 2, favoriteBatch: 2, readerWindowScale: 0.8, apiTimeoutScale: 1.3 }
};

/** 低配闸门：max 档在低配机上把并发/预取压回 6（老内核扛不住 8 路并发与 8 张预取） */
const LOW_FX_COVER_CONCURRENCY_CAP = 6;
const LOW_FX_COVER_PREFETCH_CAP = 6;

/** navigator.connection 的最小形状：lib.dom 里没有稳定类型，这里只声明真正会读的字段 */
interface NetConnectionLike {
  type?: unknown;
  effectiveType?: unknown;
  downlink?: unknown;
  rtt?: unknown;
  saveData?: unknown;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

const CONNECTION_TYPES: readonly ConnectionType[] = ["wifi", "cellular", "ethernet", "none", "unknown"];
const EFFECTIVE_TYPES: readonly EffectiveType[] = ["slow-2g", "2g", "3g", "4g", "unknown"];

/** 读 navigator.onLine：navigator 缺失或抛错时按在线处理 */
function readOnline(): boolean {
  try {
    if (typeof navigator === "undefined") return true;
    return navigator.onLine !== false;
  } catch {
    return true;
  }
}

/** 读 navigator.connection：缺失 / getter 抛错 / 不是对象 → null（调用方走 unknown） */
function readConnection(): NetConnectionLike | null {
  try {
    if (typeof navigator === "undefined") return null;
    const conn = (navigator as Navigator & { connection?: NetConnectionLike }).connection;
    return conn && typeof conn === "object" ? conn : null;
  } catch {
    return null;
  }
}

function normalizeConnectionType(raw: unknown): ConnectionType {
  return typeof raw === "string" && (CONNECTION_TYPES as readonly string[]).includes(raw)
    ? (raw as ConnectionType)
    : "unknown";
}

function normalizeEffectiveType(raw: unknown): EffectiveType {
  return typeof raw === "string" && (EFFECTIVE_TYPES as readonly string[]).includes(raw)
    ? (raw as EffectiveType)
    : "unknown";
}

/** 数值字段：非有限数 / 负数 → null（浏览器在个别平台上会给 0 或 NaN） */
function numberOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function unknownProfile(online: boolean): NetProfile {
  return { online, connectionType: "unknown", effectiveType: "unknown", downlinkMbps: null, rttMs: null, saveData: false };
}

/**
 * 读一次当前网络画像。永不抛：没有 navigator / 没有 connection / 字段抛错，全部回落 unknown。
 * Wi-Fi 与「读不到」在策略上等价（都是 max 档），所以这里不需要猜。
 */
export function detectNetProfile(): NetProfile {
  const online = readOnline();
  const conn = readConnection();
  if (!conn) return unknownProfile(online);
  try {
    return {
      online,
      connectionType: normalizeConnectionType(conn.type),
      effectiveType: normalizeEffectiveType(conn.effectiveType),
      downlinkMbps: numberOrNull(conn.downlink),
      rttMs: numberOrNull(conn.rtt),
      saveData: conn.saveData === true
    };
  } catch {
    // 字段 getter 抛错（被 polyfill 包过之类）：逐项回落，绝不上抛
    return unknownProfile(online);
  }
}

/** 画像 → 档位（纯映射；数值全在上面的 POLICY_TABLE，这里只决定取哪一行） */
function tierFor(profile: NetProfile): PolicyTier {
  // Wi-Fi / 以太网 / 拿不到网络信息（unknown）→ 拉满：unknown 按最好情况处理，不能因为读不到就降档；
  // none（离线）也走这里 —— 都没网了，降档没有任何收益。
  // 注意：**Wi-Fi 下即使开着"省流"也不降档**（不计量网络没必要省；用户口径是"Wi-Fi 速度拉满"）。
  if (profile.connectionType !== "cellular") return "max";
  // 省流开关只在蜂窝网络生效：用户明确表态要省，但档位只做温和下调（4/2/2）
  if (profile.saveData) return "leanSaveData";
  if (profile.effectiveType === "slow-2g" || profile.effectiveType === "2g") return "lean";
  if (profile.effectiveType === "3g") return "balanced3g";
  // 4g 与「蜂窝但档位未知」：只比 Wi-Fi 少一点点，别过度节流
  return "balanced";
}

function policyForTier(tier: PolicyTier): NetPolicy {
  return { ...POLICY_TABLE[tier] };
}

/** 画像 → 策略（纯函数；返回新对象，消费方改它不会污染全局表） */
export function policyFor(profile: NetProfile): NetPolicy {
  return policyForTier(tierFor(profile));
}

// ── 模块内缓存 + 事件订阅 ────────────────────────────────────────────────

let currentTier: PolicyTier = tierFor(detectNetProfile());
let currentPolicy: NetPolicy = policyForTier(currentTier);
/** 测试/宿主注入的策略：非 null 时 netPolicy() 直接返回它（不参与缓存更新） */
let policyOverride: NetPolicy | null = null;
let windowWatchAttached = false;
let watchedConnection: NetConnectionLike | null = null;

function refreshPolicyCache(): void {
  const profile = detectNetProfile();
  currentTier = tierFor(profile);
  currentPolicy = policyForTier(currentTier);
}

/**
 * 懒订阅（每次 netPolicy() 调用时补挂，幂等）：没有显式 watch 的消费方也能跟上网络变化。
 * 只用事件，不开定时器；没有 window 的环境（SSR / node 单测）直接跳过。
 */
function ensureProfileWatch(): void {
  if (typeof window !== "undefined" && !windowWatchAttached) {
    windowWatchAttached = true;
    try {
      window.addEventListener("online", refreshPolicyCache);
      window.addEventListener("offline", refreshPolicyCache);
    } catch { /* 事件都挂不上的环境：只用初始快照 */ }
  }
  const conn = readConnection();
  if (!conn || conn === watchedConnection || typeof conn.addEventListener !== "function") return;
  if (watchedConnection && typeof watchedConnection.removeEventListener === "function") {
    try { watchedConnection.removeEventListener("change", refreshPolicyCache); } catch { /* ignore */ }
  }
  try {
    conn.addEventListener("change", refreshPolicyCache);
    watchedConnection = conn;
  } catch { /* 老内核没有 connection.change */ }
}

/** 当前策略（模块内缓存；由 watchNetProfile / 懒订阅在 online/offline/change 时更新） */
export function netPolicy(): NetPolicy {
  if (policyOverride) return policyOverride;
  ensureProfileWatch();
  return currentPolicy;
}

/** 立刻按当前浏览器状态重算缓存并返回（例如 App 从后台回来时手动刷新；读值很便宜） */
export function refreshNetPolicy(): NetPolicy {
  refreshPolicyCache();
  return currentPolicy;
}

/** 测试/宿主注入策略；传 null 恢复按真实网络计算（低配闸门仍按注入值是否恰好等于某档判定） */
export function setNetPolicyOverride(policy: NetPolicy | null): void {
  policyOverride = policy;
}

/** 注入策略对应的档位（按整表逐项比对；不认识的自定义策略 → null，不套低配闸门） */
function tierOfPolicy(policy: NetPolicy): PolicyTier | null {
  for (const tier of POLICY_TIERS) {
    const row = POLICY_TABLE[tier];
    if (
      row.coverConcurrency === policy.coverConcurrency
      && row.coverPrefetchCount === policy.coverPrefetchCount
      && row.favoriteBatch === policy.favoriteBatch
      && row.readerWindowScale === policy.readerWindowScale
      && row.apiTimeoutScale === policy.apiTimeoutScale
    ) return tier;
  }
  return null;
}

/** 当前生效档位（注入策略时按表反查；正常路径直接用缓存档位） */
function activeTier(): PolicyTier | null {
  return policyOverride ? tierOfPolicy(policyOverride) : currentTier;
}

/**
 * 实际生效的封面并发：`Math.min(policy.coverConcurrency, 低配 ? 6 : 不封顶)`，**只闸 max 档**。
 * 消费方只读这个（core/imageOffload 每次出队现读），不要再各自 Math.min。
 */
/**
 * 线路测速轮数：弱网/移动网络减少往返 —— 每轮要对每条线路各打一次真实业务接口，
 * 5 条线路 × 3 轮 = 15 个请求；在 1s/请求的国际链路上，这 15 个请求会把首屏带宽吃光。
 *   · Wi-Fi（max 档）：3 轮（中位数抗抖动，选得准）；
 *   · 蜂窝 4G/3G（7/6）：2 轮；
 *   · 2G/省流（3/4）：1 轮（先选个能用的，后续交给健康表纠偏）。
 */
export function lineProbeRounds(): number {
  const p = netPolicy();
  if (p.coverConcurrency >= 8) return 3;
  if (p.coverConcurrency >= 6) return 2;
  return 1;
}

export function effectiveCoverConcurrency(): number {
  const policy = netPolicy();
  if (activeTier() !== "max") return policy.coverConcurrency;
  return isLowFx()
    ? Math.min(policy.coverConcurrency, LOW_FX_COVER_CONCURRENCY_CAP)
    : policy.coverConcurrency;
}

/** 实际生效的预取张数：低配闸门同上（max 档低配压回 6），其余档位原样 */
export function effectiveCoverPrefetch(): number {
  const policy = netPolicy();
  if (activeTier() !== "max") return policy.coverPrefetchCount;
  return isLowFx()
    ? Math.min(policy.coverPrefetchCount, LOW_FX_COVER_PREFETCH_CAP)
    : policy.coverPrefetchCount;
}

/**
 * 订阅网络画像变化：online / offline / connection.change。
 * 订阅时先回调一次当前值（调用方不必自己再 detect），返回取消函数。
 * 回调抛错不影响监听链（每个回调各自 try/catch，不会把事件冒到 window.onerror）。
 */
export function watchNetProfile(cb: (profile: NetProfile, policy: NetPolicy) => void): () => void {
  const emit = (): void => {
    const profile = detectNetProfile();
    currentTier = tierFor(profile);
    currentPolicy = policyForTier(currentTier);
    try {
      cb(profile, currentPolicy);
    } catch { /* 订阅方的错不该影响别的订阅方/监听链 */ }
  };
  emit();
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => { /* 无事件环境（SSR / node）：只有订阅时那一帧 */ };
  }
  const listeners: ("online" | "offline")[] = [];
  try {
    window.addEventListener("online", emit);
    listeners.push("online");
    window.addEventListener("offline", emit);
    listeners.push("offline");
  } catch { /* ignore */ }
  const conn = readConnection();
  let connListening = false;
  if (conn && typeof conn.addEventListener === "function") {
    try {
      conn.addEventListener("change", emit);
      connListening = true;
    } catch { /* 老内核没有 connection.change */ }
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    try {
      for (const ev of listeners) window.removeEventListener(ev, emit);
    } catch { /* ignore */ }
    if (connListening && conn && typeof conn.removeEventListener === "function") {
      try { conn.removeEventListener("change", emit); } catch { /* ignore */ }
    }
  };
}
