/**
 * 收藏列表的分页 / 文件夹解析（纯函数，单测钉住）。
 *
 * 官方 `GET /favorite` 是**分页**的：一次只回一页（PAGE_SIZE_FAVORITE = 20，响应里 `count`
 * 是本页条数、`total` 是总数），并且接受 `page` / `folder_id` / `o` 三个参数。
 *
 * 2026-12-13 真机反馈：朋友的账号有 2000+ 收藏，App 里却只能看到最近那几本 —— 因为旧实现
 * 只发 `GET /favorite`（不带 page），服务端按 page=1 回话 = 永远只有 20 本。
 */
import type { AlbumSummary } from "./types";

/** 官方收藏每页条数（jmcomic 的 PAGE_SIZE_FAVORITE，响应示例的 count 也是 20） */
export const FAVORITE_PAGE_SIZE = 20;

/**
 * 一次触发并发取几页（每批 3 页 = 60 条）。
 * 官方一次只回一页，2000 本要 100 次往返；按批并发后约 34 次，
 * 再配合 LibPage 的 1200px 预读，用户还没滚到底数据就已经在路上。
 */
export const FAVORITE_BATCH = 3;

export interface FavoriteFolder {
  fid: string;
  name: string;
}

/**
 * `folder_list` → 可切换的收藏夹。
 * 服务端字段是 `{FID, name, UID, 0, 1, 2}` 这种「下标 + 命名」混合结构（见 jmcomic 的响应示例），
 * 这里只取 FID / name；脏条目、FID=0（默认夹本身）、重名 FID 一律跳过。
 */
export function parseFavoriteFolders(raw: unknown): FavoriteFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: FavoriteFolder[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const fid = String(r.FID ?? r.fid ?? "").trim();
    const name = String(r.name ?? r.fname ?? "").trim();
    if (!fid || !name || fid === "0" || seen.has(fid)) continue;
    seen.add(fid);
    out.push({ fid, name });
  }
  return out;
}

/** 合并新一页（按 id 去重、保持已有顺序；服务端翻页偶发重复时不至于出现双卡） */
export function mergeFavoritePage(prev: readonly AlbumSummary[], next: readonly AlbumSummary[]): AlbumSummary[] {
  const seen = new Set(prev.map((x) => String(x.id)));
  const out = [...prev];
  for (const x of next) {
    const id = String(x.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(x);
  }
  return out;
}

/**
 * 还有没有下一页：本页得有数据；`total` 可信时用「已加载 < total」，
 * 缺失/为 0 时退回「本页满页」（宁可多请求一次空页，也不要提前截断）。
 */
export function favoriteHasMore(loaded: number, total: number, pageLen: number): boolean {
  if (pageLen <= 0) return false;
  if (Number.isFinite(total) && total > 0) return loaded < total;
  return pageLen >= FAVORITE_PAGE_SIZE;
}

/**
 * 下一次触发要取哪些页码（纯函数：LibPage 按 `pages` 并发/顺序取页）。
 *
 * - 页码按「已消费的条数」推算：`floor(loadedCount / 20) + 1`；
 * - `total` 可信（> 0）：按剩余页数封顶（2000 本、已加载 60 → 仍取 3 页；已加载 1980 → 只取第 100 页），
 *   已加载 >= total → `[]`；
 * - `total` 缺失/为 0：只看上一页条数 —— 满 20 条说明还有下一页，不足 20（含空页）说明到底；
 * - 返回长度恒 ≤ batch，`total` 可信时也 ≤ 剩余页数。
 *
 * 首屏（loadedCount=0）没有「上一页」可比，直接按 batch 起第 1 批；
 * 真空收藏夹会回空页，调用方据此把 hasMore 置 false。
 */
export function favoriteBatchPlan(
  loadedCount: number,
  total: number,
  lastPageLen: number,
  batch = FAVORITE_BATCH
): { pages: number[] } {
  const batchSize = Math.max(1, Math.floor(batch) || 1);
  const loaded = Math.max(0, Math.floor(loadedCount) || 0);
  const knownTotal = Number.isFinite(Number(total)) && Number(total) > 0 ? Math.floor(Number(total)) : 0;

  // 已经到底：total 可信且已取满
  if (knownTotal > 0 && loaded >= knownTotal) return { pages: [] };
  // 已加载过内容时，上一页不足一页（尾页/空页）= 到底；total 未知时这是唯一判据
  if (loaded > 0 && Math.max(0, Math.floor(lastPageLen) || 0) < FAVORITE_PAGE_SIZE) return { pages: [] };

  const remainingPages = knownTotal > 0 ? Math.ceil((knownTotal - loaded) / FAVORITE_PAGE_SIZE) : batchSize;
  const count = Math.min(batchSize, remainingPages);
  const start = Math.floor(loaded / FAVORITE_PAGE_SIZE) + 1;
  const pages: number[] = [];
  for (let i = 0; i < count; i += 1) pages.push(start + i);
  return { pages };
}
