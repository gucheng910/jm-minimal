/**
 * 端点路由：pick / 熔断 / hedge（备份线路竞速）。
 *
 * 纯逻辑：只依赖 endpoints.ts 的健康表；时间由构造参数 now() 注入（默认 Date.now），
 * 不 import api.ts / React / DOM，假时钟单测可直接驱动。
 *
 * hedge 的动机：一条死线路（TCP 建不起来 / 涓流）会把请求拖到超时，用户等的是"首包"而不是"重试成功"。
 * 主线路发出后，若在自适应延迟内没有 settle，就把同一请求**并发**发到备份线路，谁先成功用谁；
 * 落败那路的结果直接吞掉（必须挂 .catch，否则会变成 unhandled rejection）。
 */

import { normalizeHost } from "./endpoints";
import type { EndpointKind, EndpointRegistry } from "./endpoints";

/** 赢家来自哪一路：主线路 / hedge 备份 */
export type HedgeVia = "primary" | "hedge";

export interface HedgeResult<T> {
  result: T;
  host: string;
  via: HedgeVia;
}

export interface HedgeOptions {
  kind: EndpointKind;
  /** 候选端点；不传则用 registry 里已登记的同 kind 端点 */
  hosts?: readonly string[];
  /** 排除的端点（例如刚失败过的线路） */
  exclude?: readonly string[];
  /** 强制指定主线路（跳过 pick；通常用于"用户当前选中的线路"） */
  primary?: string;
  /** 强制指定备份；显式传 null = 不 hedge。不传则由 pickBackup 选。 */
  backup?: string | null;
  /** 覆盖 hedge 延迟（ms）；默认按主线路 p90 自适应 */
  hedgeDelayMs?: number;
  /** 是否把两路结果自动记账进健康表（默认 true） */
  record?: boolean;
}

export interface RouterOptions {
  /** 时钟（默认 Date.now）；假时钟单测从这里注入 */
  now?: () => number;
}

/**
 * 没有历史延迟样本时的 hedge 延迟（ms）。
 * 600 而不是 300：在 RTT 200ms 的移动网络上，300ms 会让**几乎每个请求**都触发 hedge
 * （主线路 TLS+首字节本来就要 0.8~1s），等于把 API 流量翻倍、还更容易触发风控。
 */
export const HEDGE_DELAY_DEFAULT_MS = 600;
/** hedge 延迟下限（ms）：低于它等于没等主线路，白白多打一遍 */
export const HEDGE_DELAY_MIN_MS = 400;
/**
 * hedge 延迟上限（ms）：慢网（p90 1s+）下延迟放宽到 1.5~2.5s，
 * 只有"明显比平时还慢"才并发备份；仍能在 3~4s 的死线超时前换线。
 */
export const HEDGE_DELAY_MAX_MS = 2500;

/** 把任意异常转成可读错误串（健康表 lastError 用） */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

export class Router {
  private readonly registry: EndpointRegistry;
  private readonly clock: () => number;

  constructor(registry: EndpointRegistry, opts: RouterOptions = {}) {
    this.registry = registry;
    this.clock = opts.now ?? (() => Date.now());
  }

  private now(): number {
    return this.clock();
  }

  /**
   * 在 candidates 里选最优：非冷却优先；allowCooling=true 时全冷却也给分数最高那条兜底。
   * 同分保留 candidates 里的先后（稳定）。
   */
  private choose(candidates: readonly string[], kind: EndpointKind, exclude: readonly string[], allowCooling: boolean): string | null {
    const now = this.now();
    const skip = new Set(exclude.map((h) => normalizeHost(h)));
    const seen = new Set<string>();
    let bestHost: string | null = null;
    let bestScore = -Infinity;
    for (const host of candidates) {
      if (!host) continue;
      const key = normalizeHost(host);
      if (seen.has(key) || skip.has(key)) continue;
      seen.add(key);
      if (!allowCooling && this.registry.isCoolingDown(host, kind, now)) continue;
      const score = this.registry.score(host, kind, now);
      if (bestHost === null || score > bestScore) {
        bestHost = host;
        bestScore = score;
      }
    }
    return bestHost;
  }

  /**
   * 选最佳主线路：先排除 exclude，再按分数取最高的非冷却端点；
   * **全都在冷却时**退化为"分数最高那条"（再坏也得发一次，否则网络切换后永远回不来）。
   * 没有任何候选 → null。
   */
  pick(kind: EndpointKind, exclude: readonly string[] = []): string | null {
    return this.choose(this.registry.entries(kind).map((h) => h.host), kind, exclude, true);
  }

  /**
   * 选 hedge 备份：**只考虑未冷却**的端点（hedge 是锦上添花，不拿冷却中的坏线路去赌）；
   * 没有可用备份 → null（调用方只等主线路）。
   */
  pickBackup(kind: EndpointKind, exclude: readonly string[] = []): string | null {
    return this.choose(this.registry.entries(kind).map((h) => h.host), kind, exclude, false);
  }

  /** 记一次成功（延迟进 EWMA / p90）；host 若未登记会顺带登记 */
  markSuccess(host: string, kind: EndpointKind, latencyMs?: number | null): void {
    this.registry.recordSuccess(host, kind, latencyMs, this.now());
  }

  /** 记一次失败（连败 2 次起进入冷却） */
  markFailure(host: string, kind: EndpointKind, reason = ""): void {
    this.registry.recordFailure(host, kind, reason, this.now());
  }

  /**
   * hedge 延迟：clamp(p90 * 1.5, 400ms, 2500ms)；没有样本用 600ms。
   *
   * 关键是**跟着 p90 走**：高速线路 p90 100ms → 400ms 触发；RTT 200ms 的移动网络
   * p90 ~1s → 1.5s 触发，只抓"比平时还慢"的异常，而不是每个正常请求都 hedge。
   * 结果取整（定时器友好）。
   */
  hedgeDelayMs(host: string, kind: EndpointKind): number {
    const p90 = this.registry.get(host, kind)?.p90LatencyMs;
    if (p90 == null || !Number.isFinite(p90)) return HEDGE_DELAY_DEFAULT_MS;
    return Math.round(Math.max(HEDGE_DELAY_MIN_MS, Math.min(HEDGE_DELAY_MAX_MS, p90 * 1.5)));
  }

  /** 熔断是否打开（= 该端点处于冷却中，调用方应跳过它） */
  isOpen(host: string, kind: EndpointKind): boolean {
    return this.registry.isCoolingDown(host, kind, this.now());
  }

  /**
   * 主线路 + hedge 备份竞速。
   *
   *   · 主线路先发；若 delay 内没 settle 且存在备份 → 并发发备份；
   *   · 先成功者胜（返回 {result, host, via}）；落败那路的结果被吞掉（.catch 收尾，不产生 unhandled）；
   *   · 两路都失败 → 抛**主线路**的错误（备份失败只作诊断，不改变对外错误）；
   *   · 没有备份 / 备份不可用 → 只等主线路（失败照抛）；
   *   · 主线路在 delay 之前就失败时，不再空等：立刻补发备份（省掉一段无意义的等待）。
   *
   * 结果是否记账进健康表由 opts.record 控制（默认 true；两路都会记）。
   */
  async runWithHedge<T>(req: (host: string) => Promise<T>, opts: HedgeOptions): Promise<HedgeResult<T>> {
    const kind = opts.kind;
    const exclude = opts.exclude ?? [];
    const pool = opts.hosts ? [...opts.hosts] : this.registry.entries(kind).map((h) => h.host);
    const primaryHost = opts.primary ?? this.choose(pool, kind, exclude, true);
    if (!primaryHost) throw new Error("net/router: no endpoint available for kind " + kind);
    const backupHost = opts.backup !== undefined
      ? opts.backup
      : this.choose(pool, kind, [...exclude, primaryHost], false);
    const delay = Math.max(0, Math.round(opts.hedgeDelayMs ?? this.hedgeDelayMs(primaryHost, kind)));

    type Outcome =
      | { ok: true; value: T; host: string; via: HedgeVia }
      | { ok: false; error: unknown; host: string; via: HedgeVia };

    // 两路都返回 Outcome（永不 reject）：败者的失败在这里被消化掉，不会漏成 unhandled rejection。
    // 记账本身也包 try/catch —— 健康表写失败不该把一次成功的请求变成失败/未处理拒绝。
    const start = async (host: string, via: HedgeVia): Promise<Outcome> => {
      const startedAt = this.now();
      try {
        const value = await req(host);
        try {
          if (opts.record !== false) this.markSuccess(host, kind, this.now() - startedAt);
        } catch {
          /* 记账失败忽略 */
        }
        return { ok: true, value, host, via };
      } catch (error) {
        try {
          if (opts.record !== false) this.markFailure(host, kind, errorText(error));
        } catch {
          /* 记账失败忽略 */
        }
        return { ok: false, error, host, via };
      }
    };

    const primary = start(primaryHost, "primary");

    // 没有备份：纯主线路（不排定时器，避免测试/计时器噪声）
    if (!backupHost) {
      const outcome = await primary;
      if (outcome.ok) return { result: outcome.value, host: outcome.host, via: "primary" };
      throw outcome.error;
    }

    return new Promise<HedgeResult<T>>((resolve, reject) => {
      let primaryOutcome: Outcome | null = null;
      let backupOutcome: Outcome | null = null;
      let backupStarted = false;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const successOf = (outcome: Outcome | null) => (outcome && outcome.ok ? outcome : null);
      const finish = () => {
        if (done) return;
        const winner = successOf(primaryOutcome) ?? successOf(backupOutcome);
        if (winner) {
          done = true;
          clearTimer();
          resolve({ result: winner.value, host: winner.host, via: winner.via });
          return;
        }
        // 双败：主线路的错误才是对外的错误（与"备份只是锦上添花"的定位一致）
        if (primaryOutcome && !primaryOutcome.ok && backupOutcome && !backupOutcome.ok) {
          done = true;
          clearTimer();
          reject(primaryOutcome.error);
        }
      };
      const launchBackup = () => {
        clearTimer();
        if (done || backupStarted) return;
        backupStarted = true;
        void start(backupHost, "hedge").then((outcome) => {
          backupOutcome = outcome;
          finish();
        });
      };

      primary.then((outcome) => {
        primaryOutcome = outcome;
        // 主线路在 hedge 延迟前就失败：不用空等，立刻补发备份。
        if (!outcome.ok) launchBackup();
        finish();
      });
      timer = setTimeout(launchBackup, delay);
    });
  }
}
