// 「进阅读器 / 取正文失败」时的判据与文案（纯函数，便于单测）
//
// 背景（真机反馈）：冷启动后**快速**点开一部漫画、**立刻**点「立即阅读」，会弹
// 「该内容需先购买后才能阅读」，退回详情页后按钮却变成了「购买」。原因是三层叠在一起：
//
//   ① 详情页先用列表里的**乐观快照**渲染 —— 快照没有 price / purchased，
//      于是 `parsePaid()` 为 false，动作区先画的是「立即阅读」；
//   ② `startRead` 不等详情落地就发 `/comic_read`，付费未购的作品服务端回 **200 + 空 images**；
//   ③ `startRead` 把「空 images」直接当成"要付费" —— 不管真实原因是付费未购、未登录、
//      还是请求发早了 / 图源抽风，统统报同一句付费提示，并且把阅读器关掉。
//
// 所以判据必须收窄：**只有详情明确说"付费且未购"才说付费**，其余一律如实说失败。
// 文案与 core/actionButton 的 PAID_NOTICE_TEXT 同源（同一件事只说一种话）。
import { parsePaid } from "./albumMeta";
import type { AlbumDetail, SeriesItem } from "./types";

/** 付费未购时"为什么读不了"（与详情页购买按钮的 title 同源） */
export const PAID_READ_NOTICE = "该内容需先购买后才能阅读";

/** 取正文失败（原因不明确）时的提示：不谎报付费，让用户知道可以重试 */
export const READ_FAIL_NOTICE = "正文暂时没取到，请重试";

export interface EmptyReadVerdict {
  /** paid = 详情明确"付费未购"；failed = 其它一切（网络/登录/图源/请求过早） */
  kind: "paid" | "failed";
  message: string;
}

/**
 * 「拿到 200 但 images 为空」时该对用户说什么。
 *
 * @param detail 当前作品的详情（可能是列表乐观快照；没有 price/purchased 时不能判付费）
 */
export function emptyReadVerdict(detail: AlbumDetail | null | undefined): EmptyReadVerdict {
  if (detail && parsePaid(detail)) {
    return { kind: "paid", message: PAID_READ_NOTICE };
  }
  return { kind: "failed", message: READ_FAIL_NOTICE };
}

/**
 * 详情页要不要**顺手预取**正文；返回要预取的话 id（`null` = 不预取）。
 *
 * 否决只有两条：
 *   · 付费未购 —— 预取只会拿到空 images，白花一次请求；
 *   · 详情连 id 都没有。
 *
 * 连载的书级详情**照样预取**（预取的是 `resolveReadTarget` 选中的那一话）：
 * 库里按书 id 打开的连载卡片是常态，不预取等于最常见的入口永远慢一拍。
 */
export function prefetchReadId(
  detail: AlbumDetail | null | undefined,
  resumeChapterId?: string | null
): string | null {
  if (!detail) return null;
  if (parsePaid(detail)) return null;
  return resolveReadTarget(detail, resumeChapterId)?.id ?? null;
}

/** 「点立即阅读，实际该读哪一话」 */
export interface ReadTarget {
  /** 真的拿去请求 `/comic_read` 的话 id */
  id: string;
  /**
   * 详情是**书级**（`id` 不在 `series[]` 里，比如从收藏/库里的连载卡片进来），
   * 这一话是**替用户选的**，调用方要把详情快照落到这一话上（否则阅读器标题、
   * 退出后的详情页、足迹都还停在"书"上）。
   */
  picked: boolean;
  /** `picked` 时选中的那一话（供 `chapterLabel` 生成"第N话"）；话级详情为 null */
  chapter: SeriesItem | null;
}

/** 目录里的"第一话"：优先话号最小；整本倒序时取列表末项；话号缺失/全相等时按服务端顺序 */
function firstChapter(chapters: SeriesItem[]): SeriesItem {
  const nums = chapters.map((s) => Number(s.sort));
  if (!nums.every((n) => Number.isFinite(n) && n > 0)) return chapters[0];
  let descending = true;
  for (let i = 1; i < nums.length; i++) {
    if (!(nums[i] < nums[i - 1])) { descending = false; break; }
  }
  if (descending) return chapters[chapters.length - 1];
  let best = 0;
  for (let i = 1; i < nums.length; i++) if (nums[i] < nums[best]) best = i;
  return chapters[best];
}

/**
 * 解析「点立即阅读」的目标话。
 *
 * 三种情况（真机反馈：从库里按**书 id** 打开连载，点立即阅读永远打不开 ——
 * `/comic_read?id=<书 id>` 不是任何一话，服务端回空 images，旧实现报"正文暂时没取到"）：
 *
 *  ① `series[]` 里就是当前 id → 读这一话（`picked: false`，行为与改造前逐字一致）；
 *  ② 没有目录（单本）→ 读当前 id；
 *  ③ 有目录但当前 id 不在其中（书级详情）→ **接着上次读到的那一话**，
 *     没读过就读第 1 话（排序规则见 `firstChapter`）。
 *
 * 只做纯计算：不联网、不写存储。`resumeChapterId` 由调用方从足迹里取（见 `core/history`）。
 */
export function resolveReadTarget(
  detail: AlbumDetail | null | undefined,
  resumeChapterId?: string | null
): ReadTarget | null {
  if (!detail || detail.id === undefined || detail.id === null || detail.id === "") return null;
  const selfId = String(detail.id);
  const chapters = (Array.isArray(detail.series) ? detail.series : [])
    .filter((s) => s && s.id !== undefined && s.id !== null && String(s.id) !== "");
  if (chapters.some((s) => String(s.id) === selfId)) return { id: selfId, picked: false, chapter: null };
  if (chapters.length === 0) return { id: selfId, picked: false, chapter: null };
  const resume = resumeChapterId
    ? chapters.find((s) => String(s.id) === String(resumeChapterId))
    : undefined;
  const chapter = resume || firstChapter(chapters);
  return { id: String(chapter.id), picked: true, chapter };
}

/**
 * 书级条目但服务端**没给任何章节**。
 *
 * 形态：`/album` 回包里的 `series_id` 指向"书"，而 `series[]` 为空（或全被过滤）。
 * 这时 resolveReadTarget 只能退回 id 本身，而 `/comic_read?id=<书 id>` 必定是
 * 200 + 空 images（docs/36 §1 的实测）。**重试 / 换图源都救不了** ——
 * 所以不能沿用"正文暂时没取到，请重试"，要让用户知道换重试没有意义。
 */
export const NO_CHAPTER_NOTICE =
  "这本书的目录是空的（当前线路取不到任何一话），可能是服务端下架或未同步；换条线路或用官方 App 试试";

/**
 * 是不是"书级 but 目录为空"。
 *
 * 判据只认 `series_id`：它存在、且不等于自身 id（否则就是这一话本身）、且 `series[]` 为空。
 * 三个条件缺一都不成立 —— 少判 `series_id` 会把普通单本误伤成"没有章节"。
 */
export function isBookWithoutChapters(d: AlbumDetail | null | undefined): boolean {
  if (!d) return false;
  const sid = d.series_id;
  if (sid === undefined || sid === null || sid === "") return false;
  if (String(sid) === String(d.id)) return false;
  return !(Array.isArray(d.series) && d.series.length > 0);
}
