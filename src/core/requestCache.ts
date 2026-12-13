// 只读接口的轻量内存缓存（不落盘）：categories/week/hotTags 这类参数稳定、变化慢的数据
const MEM_CACHE_LIMIT = 50;

/** 协商缓存元数据入参（服务端响应头里的 ETag / Last-Modified） */
export interface MemCacheMetaInput {
  etag?: string;
  lastModified?: string;
}

/** getMemCacheMeta 的返回值：元数据 + 数据写入时间（条件请求据此判断是否还值得复用） */
export interface MemCacheMeta extends MemCacheMetaInput {
  ts: number;
}

interface MemCacheEntry {
  ts: number;
  ttl: number;
  data: unknown;
  /** 与数据同生命周期：数据被覆盖/失效时一起清（不能留下孤立的 ETag） */
  meta?: MemCacheMetaInput;
}

const memCache = new Map<string, MemCacheEntry>();
/** single-flight 表：key → 在途请求；成功/失败后立即删除，下一次可重试 */
const inflight = new Map<string, Promise<unknown>>();

// 缓存 key 中剥离的时间戳/随机参数（否则 key 每次变化、缓存永不命中）
const STRIP_PARAMS = new Set(["t", "ts", "_", "stamp", "time", "retry", "v"]);

export function makeKey(path: string, params: Record<string, unknown>): string {
  const sorted = Object.keys(params)
    .filter((k) => !STRIP_PARAMS.has(k))
    .sort()
    .map((k) => k + "=" + String(params[k]))
    .join("&");
  return path + (sorted ? "?" + sorted : "");
}

export function getMemCache<T>(key: string): T | null {
  const entry = memCache.get(key);
  if (!entry) return null;
  // 过期后**不删条目**：数据留给 getStaleMemCache（SWR）与 ETag/304 复用，
  // 否则一到 TTL 就只能整份重下。条数仍受 MEM_CACHE_LIMIT（写入时淘汰最旧）约束。
  if (Date.now() - entry.ts >= entry.ttl) return null;
  return entry.data as T;
}

export function setMemCache<T>(key: string, data: T, ttlMs: number, meta?: MemCacheMetaInput): void {
  if (memCache.has(key)) memCache.delete(key);
  else if (memCache.size >= MEM_CACHE_LIMIT) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  const entry: MemCacheEntry = { ts: Date.now(), ttl: ttlMs, data };
  // 空 meta 不落库：getMemCacheMeta 对「没存过」和「存过空」都给同一个 null
  if (meta && (meta.etag !== undefined || meta.lastModified !== undefined)) {
    entry.meta = { etag: meta.etag, lastModified: meta.lastModified };
  }
  memCache.set(key, entry);
}

/**
 * 取条目的协商缓存元数据（ETag / Last-Modified），用于条件请求：命中 304 时复用旧数据。
 *
 * 与 getMemCache 不同，**过期不返回 null**：数据过期后仍可能靠 304 确认「内容没变」，
 * 这时元数据必须还在。元数据与数据同生命周期 —— setMemCache 覆盖或 invalidate* 清条目时一起清。
 */
export function getMemCacheMeta(key: string): MemCacheMeta | null {
  const entry = memCache.get(key);
  if (!entry || !entry.meta) return null;
  return { ...entry.meta, ts: entry.ts };
}

/**
 * 取「可能已过期」的数据（stale-while-revalidate / 304 复用）。
 *
 * fresh=false 表示已过 TTL：调用方可先拿它渲染再后台刷新；数据留在内存里直到
 * 被 MEM_CACHE_LIMIT 淘汰或被覆盖/失效（getMemCache 对过期条目仍按老语义返回 null）。
 */
export function getStaleMemCache<T>(key: string): { data: T; ts: number; ttl: number; fresh: boolean } | null {
  const entry = memCache.get(key);
  if (!entry) return null;
  return {
    data: entry.data as T,
    ts: entry.ts,
    ttl: entry.ttl,
    fresh: Date.now() - entry.ts < entry.ttl
  };
}

/**
 * 同 key 请求合流（single-flight）：在途的同一 key 共用一个 Promise，避免并发重复请求。
 *
 * 典型场景：首屏多个组件同时 mount、或 SWR 后台刷新与手动刷新撞车 → 只发一次。
 * 成功/失败都会从表里删掉（失败不会被永远记住，下一次调用可重试）；不同 key 互不影响；
 * 同 key 的并发调用拿到的是同一个结果引用。
 */
export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  let running: Promise<T>;
  try {
    running = Promise.resolve(fn());
  } catch (err) {
    // fn 同步抛错也要走统一的 settle 清理，否则这个 key 会永远卡在「进行中」
    running = Promise.reject(err);
  }
  const tracked = running.then(
    (data) => {
      inflight.delete(key);
      return data;
    },
    (err: unknown) => {
      inflight.delete(key);
      throw err;
    }
  );
  inflight.set(key, tracked);
  return tracked;
}

export function invalidateCache(key: string): void {
  memCache.delete(key);
}

/**
 * 按路径前缀失效（如传 "album" 可清掉 "album?id=123"）。
 *
 * 用途：**写操作之后必须让相关只读缓存失效**，否则紧接着的重新拉取会命中旧值。
 * 实例（真机反馈的"购买成功但按钮不变"）：
 *   /album 有 30s 内存缓存，POST /coin_buy_comics 成功后立刻 getAlbumFull() 重拉，
 *   命中购买**之前**的快照（purchased 仍是未购形态）→ UI 永远切不到已解锁态，
 *   且重进详情只要还在 30s 内也一样 —— 看起来像"购买没生效"，其实数据根本没重新取。
 * 前缀匹配用 path 起点 + "?" 或全等，避免 "album" 误伤 "albumDownload" 这类同前缀路径。
 */
export function invalidatePath(prefix: string): number {
  let n = 0;
  for (const key of memCache.keys()) {
    // 键可能带身份作用域前缀（"<scope>::album?id=1"，见 api.authScope）：
    // 按 "::" 之后的部分匹配，两种键形都覆盖
    const bare = key.includes("::") ? key.slice(key.indexOf("::") + 2) : key;
    if (bare === prefix || bare.startsWith(prefix + "?")) {
      memCache.delete(key);
      n += 1;
    }
  }
  return n;
}

/** 仅测试用：清空全部内存缓存 */
export function clearMemCache(): void {
  memCache.clear();
}
