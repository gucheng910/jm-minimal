// 离线库容量：用量查询 + 下载前的配额预检。
//
// 为什么单独抽一个模块：
//   · `navigator.storage.estimate()` 在部分 WebView 里不存在，存在时也可能同步抛错或
//     一直不 resolve（半开状态最难查），而缓存中心与下载循环都不能因此挂住或崩掉 ——
//     这里统一包成「拿不到就是 null」，调用方按「未知」降级；
//   · `assessQuota` 是纯函数，三档语义（够 / 紧 / 不够）写成可单测的规则，
//     避免阈值散落在 UI 和下载循环里各写一遍。
//
// 平台差异（重要）：estimate 报的是 **Origin Storage**（Cache API / IndexedDB / localStorage），
// 不含原生壳里 Capacitor Filesystem 写进沙盒的页图。所以原生壳（Android/iOS）不能拿它当
// 「离线库占用」展示，也不能据此拦下载 —— 调用方要先看 offlineBackendKind()。

/** estimate() 的结果（字节）。quota 为 0 表示浏览器没给出上限（未知） */
export interface StorageEstimate {
  usage: number;
  quota: number;
}

/** estimate() 的超时（毫秒）：个别 WebView 上它可能永远不 resolve，不能拖住调用方 */
export const ESTIMATE_TIMEOUT_MS = 2500;

/** 剩余空间不到「本次需求 × 该倍数」算 tight（只提示，不拦下载） */
export const QUOTA_TIGHT_FACTOR = 2;

/** 已用配额达到该比例也算 tight：留给系统 / 其它页面的余量快没了 */
export const QUOTA_TIGHT_RATIO = 0.9;

export type QuotaLevel = "ok" | "tight" | "insufficient";

/**
 * 查询存储用量。以下情况一律返回 null（**绝不抛**）：
 * 环境没有 navigator / 没有 storage，没有 estimate 方法，同步抛错，Promise reject，
 * 超过 ESTIMATE_TIMEOUT_MS 没返回，返回的 usage/quota 不是有限数字。
 */
export async function queryStorage(): Promise<StorageEstimate | null> {
  if (typeof navigator === "undefined") return null;
  const storage = navigator.storage;
  if (!storage || typeof storage.estimate !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ESTIMATE_TIMEOUT_MS);
    });
    const raw = await Promise.race([storage.estimate(), timeout]);
    if (!raw) return null;
    const usage = Number(raw.usage);
    const quota = Number(raw.quota);
    if (!Number.isFinite(usage) || !Number.isFinite(quota)) return null;
    // usage 偶尔会比 quota 略大（浏览器四舍五入 / 压缩前后口径不一致）：夹到 0 起，
    // 免得调用方算出「约剩 -3 MB」这种文案
    return { usage: Math.max(0, usage), quota: Math.max(0, quota) };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 字节数 → 人话（1024 进制，保留一位小数并去掉 ".0"）。
 * 用于「离线库占用 12.3 MB · 配额 5.8 GB」这类展示；非法值返回破折号，宁可少一行也不显示 NaN。
 */
export function formatBytes(n: number): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v < 1024) return Math.round(v) + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
  return x.toFixed(1).replace(/\.0$/, "") + " " + units[i];
}

/**
 * 空间三态（纯函数）：
 *   · ok           —— 够用；配额未知（0 / 非数字）也归到这里：没法判断就别拦，
 *                    宁可让写入真的失败再报原因（offline 的 noteFailure 会给「存储空间不足」）；
 *   · tight        —— 装得下但余量薄（剩余不足本次需求的 2 倍，或用量已过配额 90%）。
 *                    目前只用于提示口径，不改变下载行为；
 *   · insufficient —— 剩余连本次需求都不到：调用方应立刻停下并给人话原因。
 */
export function assessQuota(usage: number, quota: number, needBytes: number): QuotaLevel {
  const q = Number(quota);
  const need = Number(needBytes);
  if (!Number.isFinite(q) || q <= 0) return "ok";
  if (!Number.isFinite(need) || need <= 0) return "ok";
  const u = Number(usage);
  const used = Number.isFinite(u) ? Math.min(Math.max(u, 0), q) : 0;
  const left = q - used;
  if (left < need) return "insufficient";
  if (left < need * QUOTA_TIGHT_FACTOR || used / q >= QUOTA_TIGHT_RATIO) return "tight";
  return "ok";
}
