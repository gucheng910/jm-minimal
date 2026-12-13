/**
 * 端点（host）健康表 —— api / image / web / resolver 四类端点共用的一份健康账本。
 *
 * 为什么要有它：选线路/选图床时，原来要么先探一次（固定成本），要么"上次成功就一直信"，
 * 都不记得这个 host **最近坏成什么样**：一个刚超时 3 次的图床，下一话还会被当成首选。
 *
 * 这里的做法（照抄 JMComicX 的 ImageHostHealth，见 docs/26 §9；数值逐字继承自
 * src/core/hostHealth.ts 的原始实现）：
 *   · 每次真实请求成败都记账（连续失败、延迟 EWMA、最近 16 次延迟的 p90）；
 *   · 连续失败第 2 次起进入**指数退避冷却**（1s → 2s → 4s …封顶 300s），冷却期内不选它；
 *   · 成功即清冷却、更新平均延迟（α = 1/8）；
 *   · 选择时按加权分数取最高，失败惩罚随时间衰减（网络恢复后能自己爬回来）。
 *
 * 设计约束：
 *   · 纯逻辑：不 import api.ts / React / DOM，Worker、单测里都能直接用；
 *   · 时间不直接读 Date.now：构造时可注入 now()，或每次调用显式传 now（假时钟单测）；
 *   · 状态只存在内存里（和原生那边一致）：每次启动重新累计。持久化反而有害 ——
 *     上次在网络 A 上测出的成绩，换到网络 B 之后就是错误的前提。
 */

/** 端点类别：api 接口 / image 图床 / web 网页 / resolver 线路表解析 */
export type EndpointKind = "api" | "image" | "web" | "resolver";

/** 单条端点的健康档案（内存态） */
export interface EndpointHealth {
  host: string;
  kind: EndpointKind;
  /** 累计成功次数（分数里封顶计 10 次） */
  successCount: number;
  /** 累计失败次数（封顶计 20 次） */
  failureCount: number;
  /** 连续失败次数（封顶计 10 次，权重最大） */
  consecutiveFailures: number;
  lastSuccessAt: number;
  lastFailureAt: number;
  /** 最近一次成功的耗时（ms） */
  lastLatencyMs: number | null;
  /** 平均耗时（EWMA，α = 1/8） */
  avgLatencyMs: number | null;
  /** 最近 16 次成功耗时的 p90（没有成功样本时 null；hedge 延迟用它自适应） */
  p90LatencyMs: number | null;
  /** 冷却截止时间戳（0 = 不在冷却） */
  unavailableUntil: number;
  lastError: string;
  /** 可信任 last-success 的截止时间戳（= 成功时刻 + trustTtlMs；0 = 没成功过） */
  trustUntil: number;
}

export interface EndpointRegistryOptions {
  /** 时钟（默认 Date.now）；假时钟单测从这里注入 */
  now?: () => number;
  /** 「可以信任 last-success」的时效，默认 10 分钟（与 hostHealth 的 HOST_TRUST_TTL_MS 一致） */
  trustTtlMs?: number;
}

/** 没任何记录的新端点也从 100 起步（等于"不偏向"） */
const BASE_SCORE = 100;
/** 每次成功 +3，最多计 10 次（+30） */
const SUCCESS_WEIGHT = 3;
const SUCCESS_CAP = 10;
/** 每次失败 -4，最多计 20 次（-80） */
const FAIL_WEIGHT = 4;
const FAIL_CAP = 20;
/** 连续失败每次 -30，最多计 10 次（-300：一次连败直接把 host 压到底） */
const CONSEC_WEIGHT = 30;
const CONSEC_CAP = 10;
/** 平均延迟每 200ms 扣 1 分，最多扣 30 */
const LATENCY_STEP_MS = 200;
const LATENCY_PENALTY_CAP = 30;
/** 冷却期内的分数（远低于任何可用 host） */
const COOLING_SCORE = -1000;

/** 冷却档位：连续失败第 2 次起 1s，之后每多一次翻倍 */
const COOLDOWN_BASE_MS = 1000;
/** 冷却上限（5 分钟）：再坏的 host 也要给它一次机会，否则网络切换后永远回不来 */
const COOLDOWN_MAX_MS = 300_000;
/** 失败惩罚从"上次失败 60s 后"开始衰减 */
const PENALTY_DECAY_START_MS = 60_000;
/** 之后每 2 分钟衰减一档（右移一位），最多 5 档 */
const PENALTY_DECAY_STEP_MS = 120_000;
const PENALTY_DECAY_MAX_SHIFT = 5;

/** p90 环形缓冲长度（最近 16 次成功耗时） */
export const LATENCY_RING_SIZE = 16;

/** 「可以信任 last-success」的时效：10 分钟内成功过的端点，不用再预检一次 */
export const ENDPOINT_TRUST_TTL_MS = 10 * 60 * 1000;

/** 单条成功耗时的上限（ms）：脏数据不参与 EWMA/评分 */
const LATENCY_MAX_MS = 60_000;

/** host 归一化：与 hostHealth 原来一致（小写；不做 trim，保持原语义） */
export function normalizeHost(host: string): string {
  return String(host || "").toLowerCase();
}

/**
 * 冷却时长（纯函数）：连续失败第 2 次起 1s，之后逐次翻倍，封顶 5 分钟。
 * consecutiveFailures < 2 时返回 0（第 1 次失败只降分、不冷却）。
 */
export function cooldownMsFor(consecutiveFailures: number): number {
  if (consecutiveFailures < 2) return 0;
  const step = consecutiveFailures - 2;
  return Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS << Math.min(20, step));
}

/**
 * 失败惩罚的时间衰减（纯函数）：距上次失败 60s 内不衰减，之后每 2 分钟右移一位，最多 5 档。
 * sinceFailureMs = now - lastFailureAt。
 */
export function decayPenalty(penalty: number, sinceFailureMs: number): number {
  if (penalty <= 0) return 0;
  if (sinceFailureMs <= PENALTY_DECAY_START_MS) return penalty;
  const shift = Math.min(PENALTY_DECAY_MAX_SHIFT, Math.floor((sinceFailureMs - PENALTY_DECAY_START_MS) / PENALTY_DECAY_STEP_MS));
  return penalty >> shift;
}

/** 评分（纯函数，越高越好；冷却期内恒为 -1000，没记录 = 100） */
export function scoreOfHealth(health: Readonly<EndpointHealth> | null | undefined, now: number): number {
  if (!health) return BASE_SCORE; // 没记录 = 中位分，不偏向也不排斥
  if (health.unavailableUntil > now) return COOLING_SCORE;
  const ok = Math.min(SUCCESS_CAP, health.successCount) * SUCCESS_WEIGHT;
  const sinceFailure = now - (health.lastFailureAt || 0);
  const fail = decayPenalty(Math.min(FAIL_CAP, health.failureCount) * FAIL_WEIGHT, sinceFailure);
  const consec = decayPenalty(Math.min(CONSEC_CAP, health.consecutiveFailures) * CONSEC_WEIGHT, sinceFailure);
  const lat = health.avgLatencyMs == null ? 0 : Math.min(LATENCY_PENALTY_CAP, Math.floor(health.avgLatencyMs / LATENCY_STEP_MS));
  return BASE_SCORE + ok - fail - consec - lat;
}

/** 最近 N 次耗时的 p90（纯函数；nearest-rank：升序后取第 ceil(p*n) 个 1-based 值，空数组 → null） */
export function p90Of(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(sorted.length * 0.9));
  return sorted[rank - 1];
}

/**
 * 端点健康表：四类端点共用。
 *
 * 时间统一走 `tick(now)`：不传 now 用构造时注入的时钟，传了就用显式值；
 * 这样 hostHealth 这类"调用方自带 now 参数"的旧封装可以原样委托（行为逐字不变）。
 */
export class EndpointRegistry {
  private readonly clock: () => number;
  private readonly trustTtlMs: number;
  private readonly table = new Map<string, EndpointHealth>();
  /** 每个端点最近 LATENCY_RING_SIZE 次成功耗时（p90 用；不进 snapshot，避免拷贝大数组） */
  private readonly latencySamples = new Map<string, number[]>();

  constructor(opts: EndpointRegistryOptions = {}) {
    this.clock = opts.now ?? (() => Date.now());
    this.trustTtlMs = opts.trustTtlMs ?? ENDPOINT_TRUST_TTL_MS;
  }

  private tick(now?: number): number {
    return now === undefined ? this.clock() : now;
  }

  private static keyOf(kind: EndpointKind, host: string): string {
    return kind + "\u0000" + normalizeHost(host);
  }

  private ensure(host: string, kind: EndpointKind): EndpointHealth {
    const key = EndpointRegistry.keyOf(kind, host);
    let h = this.table.get(key);
    if (!h) {
      h = {
        host: normalizeHost(host),
        kind,
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        lastSuccessAt: 0,
        lastFailureAt: 0,
        lastLatencyMs: null,
        avgLatencyMs: null,
        p90LatencyMs: null,
        unavailableUntil: 0,
        lastError: "",
        trustUntil: 0
      };
      this.table.set(key, h);
    }
    return h;
  }

  private samplesFor(key: string): number[] {
    let list = this.latencySamples.get(key);
    if (!list) {
      list = [];
      this.latencySamples.set(key, list);
    }
    return list;
  }

  /** 登记一个端点（幂等）；返回档案副本 */
  register(host: string, kind: EndpointKind): EndpointHealth {
    return { ...this.ensure(host, kind) };
  }

  /** 批量登记（幂等，忽略空串） */
  seed(hosts: readonly string[], kind: EndpointKind): void {
    for (const host of hosts) {
      if (host) this.ensure(host, kind);
    }
  }

  /** 读档案副本；没登记过返回 undefined（**不会**顺带创建） */
  get(host: string, kind: EndpointKind): EndpointHealth | undefined {
    const h = this.table.get(EndpointRegistry.keyOf(kind, host));
    return h ? { ...h } : undefined;
  }

  /**
   * 记一次成功：清冷却与失败计数，更新延迟 EWMA（α = 1/8）与 p90 环形。
   * latencyMs 非法（非有限数或负数）时只记成功、不动延迟。
   */
  recordSuccess(host: string, kind: EndpointKind, latencyMs?: number | null, now?: number): void {
    const h = this.ensure(host, kind);
    if (!h.host) return;
    const t = this.tick(now);
    h.successCount += 1;
    h.failureCount = 0;
    h.consecutiveFailures = 0;
    h.lastSuccessAt = t;
    h.unavailableUntil = 0;
    h.lastError = "";
    h.trustUntil = t + this.trustTtlMs;
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0) {
      const l = Math.min(LATENCY_MAX_MS, Math.round(latencyMs));
      h.lastLatencyMs = l;
      h.avgLatencyMs = h.avgLatencyMs == null ? l : Math.round((l + h.avgLatencyMs * 7) / 8);
      const key = EndpointRegistry.keyOf(kind, host);
      const samples = this.samplesFor(key);
      samples.push(l);
      if (samples.length > LATENCY_RING_SIZE) samples.splice(0, samples.length - LATENCY_RING_SIZE);
      h.p90LatencyMs = p90Of(samples);
    }
  }

  /**
   * 记一次失败：累计失败、连续失败 +1，第 2 次连败起进入指数退避冷却。
   * 第 1 次失败**不冷却**（可能只是瞬时抖动），只降分。
   */
  recordFailure(host: string, kind: EndpointKind, reason = "", now?: number): void {
    const h = this.ensure(host, kind);
    if (!h.host) return;
    const t = this.tick(now);
    h.failureCount += 1;
    h.consecutiveFailures += 1;
    h.lastFailureAt = t;
    h.lastError = String(reason || "").slice(0, 120);
    if (h.consecutiveFailures >= 2) {
      h.unavailableUntil = t + cooldownMsFor(h.consecutiveFailures);
    }
  }

  /** 是否处于冷却期 */
  isCoolingDown(host: string, kind: EndpointKind, now?: number): boolean {
    const h = this.table.get(EndpointRegistry.keyOf(kind, host));
    if (!h || !h.unavailableUntil) return false;
    return h.unavailableUntil > this.tick(now);
  }

  /** 能不能直接信任 last-success（冷却中 → 不能；信任窗口内成功过 → 能） */
  canTrust(host: string, kind: EndpointKind, now?: number): boolean {
    const t = this.tick(now);
    const h = this.table.get(EndpointRegistry.keyOf(kind, host));
    if (!h || !h.lastSuccessAt) return false;
    if (h.unavailableUntil > t) return false;
    return h.trustUntil >= t;
  }

  /** 分数（越高越好；冷却期内恒为 -1000，没记录 = 100） */
  score(host: string, kind: EndpointKind, now?: number): number {
    return scoreOfHealth(this.table.get(EndpointRegistry.keyOf(kind, host)), this.tick(now));
  }

  /** 该 kind 下所有已登记端点（登记顺序，副本） */
  entries(kind: EndpointKind): EndpointHealth[] {
    const out: EndpointHealth[] = [];
    for (const h of this.table.values()) {
      if (h.kind === kind) out.push({ ...h });
    }
    return out;
  }

  /** 该 kind 下未冷却的端点（分数从高到低，稳定） */
  candidates(kind: EndpointKind, now?: number): EndpointHealth[] {
    const t = this.tick(now);
    return this.entries(kind)
      .filter((h) => !(h.unavailableUntil > t))
      .sort((a, b) => scoreOfHealth(b, t) - scoreOfHealth(a, t));
  }

  /** 该 kind 下 host 从好到坏（冷却的分数 -1000 自然排最后，但**不剔除**） */
  order(kind: EndpointKind, now?: number): string[] {
    const t = this.tick(now);
    return this.entries(kind)
      .map((h) => ({ host: h.host, score: scoreOfHealth(h, t) }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.host);
  }

  /** 任意候选列表按分数稳定排序（去重、冷却的排最后但不剔除） */
  rank(hosts: readonly string[], kind: EndpointKind, now?: number): string[] {
    const t = this.tick(now);
    return [...new Set(hosts.filter(Boolean))]
      .map((h) => ({ host: h, score: this.score(h, kind, t) }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.host);
  }

  /** 任意候选里最优的非冷却 host；全都冷却（或列表为空）→ null。同分保留原顺序。 */
  best(hosts: readonly string[], kind: EndpointKind, now?: number): string | null {
    const t = this.tick(now);
    let bestHost: string | null = null;
    let bestScore = -Infinity;
    for (const h of [...new Set(hosts.filter(Boolean))]) {
      if (this.isCoolingDown(h, kind, t)) continue;
      const s = this.score(h, kind, t);
      if (bestHost === null || s > bestScore) {
        bestHost = h;
        bestScore = s;
      }
    }
    return bestHost;
  }

  /** 诊断/测试用：当前所有档案的快照（可按 kind 过滤；副本） */
  snapshot(kind?: EndpointKind): EndpointHealth[] {
    const out: EndpointHealth[] = [];
    for (const h of this.table.values()) {
      if (kind && h.kind !== kind) continue;
      out.push({ ...h });
    }
    return out;
  }

  /** 清空（不给 kind 时全清）；切换图源/重置网络状态/测试用 */
  reset(kind?: EndpointKind): void {
    if (!kind) {
      this.table.clear();
      this.latencySamples.clear();
      return;
    }
    for (const [key, h] of this.table) {
      if (h.kind === kind) {
        this.table.delete(key);
        this.latencySamples.delete(key);
      }
    }
  }
}

/**
 * 进程内共享的端点健康表单例：hostHealth（image）与 api 路由层（api/web/resolver）共用同一张表。
 * 测试要隔离时请 new EndpointRegistry()，不要改这个单例。
 */
export const defaultEndpointRegistry = new EndpointRegistry();
