// 详情页数据与动作：详情/评论/收藏/购买/章节切换/进入阅读器
// 页面编排（模式切换、页面栈、滚动位置、转场）留在 ContentView
import { useCallback, useRef, useState } from "react";
import { client } from "../core/api";
import { emit } from "../core/bus";
import { sessionStore } from "../core/storage";
import { authorNames, parsePaid } from "../core/albumMeta";
import { NO_CHAPTER_NOTICE, PAID_READ_NOTICE, emptyReadVerdict, isBookWithoutChapters, prefetchReadId, resolveReadTarget } from "../core/readFlow";

/**
 * 取正文失败时的**诊断快照**（只留最近 10 条，挂在 `window.__jmReadDiag`）。
 *
 * 为什么需要：`/comic_read` 回 200 但 `images` 为空有好几种成因 ——
 * 书级 id 被当成话级、未登录 / 等级不足、已下架、付费未购却没带 price、
 * 图源抽风。界面上它们长得一模一样（同一句 toast），光看截图定不了级。
 * 这里把判定依据留下来：用户复制一行就能说清是哪一类。
 */
function noteReadDiag(entry: Record<string, unknown>): void {
  try {
    const w = window as unknown as { __jmReadDiag?: Array<Record<string, unknown>> };
    const list = Array.isArray(w.__jmReadDiag) ? w.__jmReadDiag : [];
    list.push({ at: new Date().toISOString(), ...entry });
    w.__jmReadDiag = list.slice(-10);
  } catch { /* 诊断不得影响主流程 */ }
}
import { bookIdOf, isSeriesWork, mergeBookMeta } from "../core/series";
import { chapterLabel } from "../core/offlineMeta";
import { loadHistory, saveHistory } from "../core/history";
import { pushToast } from "../ui/toast";
import type { AlbumDetail, ForumComment, ForumPayload, ReadPayload } from "../core/types";

/**
 * 评论分页合并（按 CID 去重后追加）。
 *
 * 为什么要去重：官方 `/forum?aid=` 每页固定 10 条（2026-09-13 实测：
 * aid=283429 total=478，page=1/2/3 各 10 条且互不重复），
 * 但对评论很少的专辑，请求超出范围的 page 会把第一页原样返回
 * （aid=1472364 total=1 时 page=2、page=3 返回的仍是同一条 CID）。
 * 不去重就会出现重复条目、而且 list.length 永远追不上 total。
 */
export function mergeCommentPage(prev: ForumPayload | null, next: ForumPayload): ForumPayload {
  const seen = new Set<string>();
  const list: ForumComment[] = [];
  for (const c of [...(prev?.list || []), ...(next.list || [])]) {
    const key = String(c.CID ?? c.id ?? "");
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    list.push(c);
  }
  return { ...next, list };
}

/**
 * 进阅读器时最多等"详情落地"多久（ms）。
 * 详情决定"能不能读"（付费未购），但它不该把阅读按钮卡死：等不到就按未知处理，
 * 由 `emptyReadVerdict` 给出不看付费的如实提示。
 */
const DETAIL_WAIT_MS = 4000;
/** 正文空/失败后的重试间隔（瞬时故障：刚登录完、图源抽风、请求发在 init 之前） */
const READ_RETRY_DELAY_MS = 450;

/**
 * 这本书上次读到哪一话（足迹按「书」合并，一本书只有一条）。
 *
 * 书级详情（库里按书 id 打开的连载卡片）不点话数时，就靠它决定"接着读"还是"第 1 话"；
 * 预取也用它，保证预取的那一话和点阅读时要读的那一话**是同一次请求**（否则秒开失效）。
 */
function resumeChapterIdOf(detail: AlbumDetail | null): string | undefined {
  if (!detail || detail.id === undefined || detail.id === null) return undefined;
  const bookId = bookIdOf(detail) || String(detail.id);
  return loadHistory().find((e) => String(e.bookId) === bookId)?.id;
}

export interface AlbumDetailOptions {
  /** 详情数据变化（ContentView 用它同步搜索层背后的父详情） */
  onDetailChanged?: (next: AlbumDetail | null) => void;
  /**
   * 阅读数据加载失败（切回详情页）。
   * 调用方自己判断"用户是否还在这一屏"：阅读器可能已经被用户关掉了。
   */
  onReadFail?: () => void;
}

export interface AlbumDetailApi {
  detail: AlbumDetail | null;
  read: ReadPayload | null;
  comments: ForumPayload | null;
  /** 官方返回的评论总数（不是已加载条数） */
  commentsTotal: number;
  /** 还有下一页没加载 */
  commentsHasMore: boolean;
  /** 正在加载下一页 */
  commentsLoadingMore: boolean;
  /** 评论首屏失败原因（空串 = 正常）。与 error 分开：详情正常时也可能只有评论挂了。 */
  commentsError: string;
  commentText: string;
  busy: boolean;
  error: string;
  setCommentText: (v: string) => void;
  setRead: (r: ReadPayload | null) => void;
  setComments: (v: ForumPayload | null) => void;
  loadComments: (aid: number | string) => Promise<void>;
  /** 加载下一页评论并追加（按 CID 去重） */
  loadMoreComments: () => Promise<void>;
  /** 乐观快照落地（打开详情/切章第一步），返回本次请求序号 */
  begin: (snapshot: AlbumDetail) => number;
  /** 拉完整详情 + 评论；期间又 begin/leave 过则丢弃回包 */
  load: (id: number | string, reqId?: number) => Promise<void>;
  /** 直接写入详情（购买后刷新、搜索结果恢复等） */
  set: (next: AlbumDetail | null) => void;
  /** 离开详情：作废在途回包 */
  leave: () => void;
  toggleFavorite: () => Promise<void>;
  buy: () => Promise<void>;
  /** 购买请求在途（按钮据此禁用；与 busy 分开，避免购买把详情加载的忙碌态提前熄掉） */
  buying: boolean;
  switchChapter: (id: number | string) => Promise<void>;
  /** 阅读器内换话后同步"当前话"：只改本地快照，不打网络（见实现处说明） */
  setCurrentChapter: (id: number | string, name?: string) => void;
  submitComment: () => Promise<void>;
  /**
   * 立即阅读：先空数据切页，后台再拉图片列表。
   * @returns `false` = 这一下**不要**切到阅读器（详情已明确"付费未购"，旧实现会先切过去再弹错）
   */
  startRead: () => boolean;
}

export function useAlbumDetail(opts: AlbumDetailOptions = {}): AlbumDetailApi {
  const [detail, setDetailState] = useState<AlbumDetail | null>(null);
  const [comments, setComments] = useState<ForumPayload | null>(null);
  const [commentText, setCommentText] = useState("");
  const [busy, setBusy] = useState(false);
  /** 购买在途（与 busy 分开：购买不能把详情加载的忙碌态提前熄掉） */
  const [buying, setBuying] = useState(false);
  const buyingRef = useRef(false);
  const [error, setError] = useState("");
  /**
   * 评论首屏失败（与详情 error 分开）。混用一个字段会让"详情正常、只是评论挂了"
   * 显示成整页错误；而两者现在各自都有可重试入口。
   */
  const [commentsError, setCommentsError] = useState("");
  const [read, setRead] = useState<ReadPayload | null>(null);
  /** 评论已加载到第几页（1 起）；换专辑 / 切话时重置 */
  const [commentsPage, setCommentsPage] = useState(1);
  const [commentsLoadingMore, setCommentsLoadingMore] = useState(false);
  const reqIdRef = useRef(0);
  /**
   * 详情的**同步**镜像。只在 `applyDetail` 里写（不再在渲染期赋值）：
   * 渲染期赋值会把"上一次提交的 state"写回去，而 `startRead` 需要在 `await` 之后
   * 立刻读到刚落地的那一份（判付费），等不到下一次渲染。
   */
  const detailRef = useRef<AlbumDetail | null>(null);
  /**
   * 当前话「详情落地」的 promise。
   *
   * 为什么需要：`startRead` 取正文前要判"是否付费未购"，而那个判据（price / purchased）
   * **只在完整详情里**，列表带来的乐观快照没有。旧实现不等详情就发 `/comic_read`，
   * 付费未购的作品服务端回 200 + 空 images，于是被一律说成"该内容需先购买后才能阅读"。
   */
  const detailTaskRef = useRef<{ id: string; promise: Promise<void> } | null>(null);
  /** 正文预取定时器（详情落地后稍等一拍再发，用户立刻跳走就不浪费这次请求） */
  const prefetchTimerRef = useRef(0);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const commentsRef = useRef<ForumPayload | null>(null);
  commentsRef.current = comments;

  /** 落地第一页（换专辑 / 切话 / 发完评论重拉）：整体替换并回到第 1 页 */
  const applyFirstPage = useCallback((next: ForumPayload | null) => {
    setComments(next);
    setCommentsPage(1);
  }, []);

  const applyDetail = useCallback((next: AlbumDetail | null) => {
    /**
     * **同步**写 ref：`startRead` 在 `await` 详情之后要立刻判"是否付费未购"，
     * 而 React 的 setState 要等下一次渲染才更新 `detailRef` 的渲染期赋值 ——
     * 只在渲染期同步的话，这里读到的是**上一份快照**（列表快照没有 price/purchased），
     * 于是付费判定永远为假（真机 bug 的复现条件之一）。
     */
    detailRef.current = next;
    setDetailState(next);
    optsRef.current.onDetailChanged?.(next);
  }, []);

  /**
   * applyDetail 的最新引用。buy 的 useCallback 依赖是 []（里面全是 ref 与稳定函数），
   * 而它在 await 之后才调用 applyDetail —— 直接引用会让"依赖数组该不该写 applyDetail"
   * 变成两派意见（写它被判多余、不写又被判缺失）。走 ref 与文件里 detailRef/weekRef
   * 同一套写法：既不会读到旧闭包，也不需要把它算进依赖。
   */
  const applyDetailRef = useRef(applyDetail);
  applyDetailRef.current = applyDetail;

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    setError("");
    try {
      return await fn();
    } catch (err) {
      setError(String(err));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const begin = useCallback((snapshot: AlbumDetail) => {
    const reqId = ++reqIdRef.current;
    applyDetail(snapshot);
    applyFirstPage(null);
    setError("");
    // 换了作品：上一部作品的"详情已落地"与预取都不再有效
    detailTaskRef.current = null;
    if (prefetchTimerRef.current) { window.clearTimeout(prefetchTimerRef.current); prefetchTimerRef.current = 0; }
    return reqId;
  }, [applyDetail, applyFirstPage]);

  /**
   * 详情落地后**预取正文**（进阅读器秒开）。
   *
   * 为什么延迟 600ms：详情页停留时间通常远超这个数；而"点开一看就走"的浏览不该白花一次
   * `/comic_read`（那是这一话的完整页列表 + 图源签名）。付费未购不预取；连载的**书级**
   * 详情预取"点阅读会读的那一话"（见 core/readFlow 的 prefetchReadId）。
   */
  const schedulePrefetch = useCallback(() => {
    if (prefetchTimerRef.current) window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = 0;
      const d = detailRef.current;
      if (!d) return;
      const id = prefetchReadId(d, resumeChapterIdOf(d));
      if (id) client.prefetchRead(id);
    }, 600);
  }, []);

  /**
   * 拉详情（连载分两步）：先渲染话级回包（快），再用书级回包补作者/简介/标签/目录。
   * 实测话级 payload 的 author 为空数组、description 为空串，直接用会显示空作者。
   *
   * **书级补全不 await**：它只补装饰性字段（作者/简介/标签/目录），付费判据（price / purchased）
   * 和正文都不需要它。早先它被 await 在返回前，于是 `waitDetail` 要等**两次 RTT** 才敢放行 ——
   * 这是连载点「立即阅读」比单本慢半拍的根因（见 docs/36）。
   *
   * 补全回来时按**当前快照**合并，且只在"当前还停在这一话"时合并：用户可能已经点阅读
   * 落到某一话（书级详情会改快照的 id），那时既不能把 id 改回书、也不能丢掉书级作者/简介。
   */
  const fetchDetail = useCallback(async (id: number | string, reqId: number): Promise<void> => {
    let d: AlbumDetail | null = null;
    let failed = "";
    try {
      d = await client.getAlbum(id);
    } catch (err) {
      failed = String(err);
    }
    if (reqIdRef.current !== reqId) return;
    if (!d) {
      /**
       * ⚠️ 原来这里是 `.catch(() => null)` 之后直接 return —— 详情请求失败**完全静默**：
       * 页面只剩列表页那份乐观快照（没有简介 / 标签 / 目录 / 页数），渲染出来是
       * "全一话 · - 页"，用户以为这本书本来就这么点内容。现在把失败显式告诉用户。
       */
      // 业务型失败（如"这本书尚未发布或已下架"，见 core/api 的 getAlbum）原样说清；
      // 只有网络型失败才引导去检查网络 —— 两者原来共用一句"请检查网络"，会把人带偏。
      const why = failed.replace(/^Error: /, "").trim();
      setError(why || "详情加载失败");
      const netLike = /\[network\]|\[timeout\]|fetch failed|Failed to fetch|network/i.test(why);
      pushToast(netLike || !why ? "详情加载失败，请检查网络后返回重试" : why, "err");
      return;
    }
    setError("");
    /**
     * 详情回包里没有封面直链（只有列表摘要才有），但 `applyDetail(d)` 会**整体替换**掉乐观快照，
     * 于是快照里那份可用的 `image` 就被丢了 —— 之后封面地址只能靠 `img_host` 拼，
     * 而 `img_host` 在部分网络下是死的。表现就是：列表有封面，缓存下来的没有。
     * 这里把快照里的直链接回来（回包自带就优先用回包的）。
     */
    const keepImage = d.image || detailRef.current?.image;
    applyDetail(keepImage ? { ...d, image: keepImage } : d);
    // 话级一回就预取正文：连载不必等书级补全那一个 RTT（prefetchReadId 自己会判付费/目标话）
    schedulePrefetch();
    const bookId = bookIdOf(d);
    if (bookId === String(d.id)) return;
    void client.getAlbum(bookId).catch(() => null).then((book) => {
      const cur = detailRef.current;
      if (!book || reqIdRef.current !== reqId) return;
      if (!cur || String(cur.id) !== String(d.id)) return; // 已经落到别的话：不覆盖
      applyDetail(mergeBookMeta(cur, book));
    });
  }, [applyDetail, schedulePrefetch]);

  const load = useCallback(async (id: number | string, reqId = reqIdRef.current) => {
    try { if (!client.apiBase) await client.init(); } catch { /* 静默：详情页仍可用摘要数据 */ }
    const detailTask = fetchDetail(id, reqId);
    detailTaskRef.current = { id: String(id), promise: detailTask };
    const [c] = await Promise.allSettled([
      // 不加 .catch：让 allSettled 能区分「请求失败」与「评论为空」。
      // 原来 catch 成 null 之后两者同形，失败的表现是评论区永远停在「加载中…」。
      client.getAlbumComments(id, 1),
      detailTask
    ]);
    if (reqIdRef.current !== reqId) return; // 已离开/已切章
    if (c.status === "fulfilled") {
      setCommentsError("");
      if (c.value) applyFirstPage(c.value);
    } else {
      setCommentsError("评论加载失败");
    }
  }, [fetchDetail, applyFirstPage]);

  const leave = useCallback(() => {
    reqIdRef.current++;
    setBusy(false);
    setError("");
    detailTaskRef.current = null;
    if (prefetchTimerRef.current) { window.clearTimeout(prefetchTimerRef.current); prefetchTimerRef.current = 0; }
  }, []);

  /**
   * 收藏 / 取消收藏：官方 POST /favorite {aid} 本身就是切换，服务端用 type=add|remove 回话。
   * 原实现在 is_favorite 时直接 return（按钮又 disabled），导致收藏后再也取消不掉。
   */
  const toggleFavorite = useCallback(async () => {
    const cur = detailRef.current;
    if (!cur) return;
    const startId = String(cur.id);
    const r = await run(() => client.toggleFavorite(cur.id));
    // 401 与会话失效走两条不同的提示：让用户知道「该去重新登录」而不是「再点一次」
    if (!r) {
      pushToast(sessionStore.authStale ? "登录已过期：请到设置页重新登录后再收藏" : "收藏操作失败，请重试", "err");
      return;
    }
    if (r.status !== "ok") { pushToast(String(r.msg || "收藏操作失败，请重试"), "err"); return; }
    /**
     * ⚠️ 收藏成功必须让 /album 的 30s 只读缓存失效：
     * 否则重新进详情（或书级补全）会命中收藏**之前**的快照，红心回弹 ——
     * 用户的观感就是「收藏只在本机生效、根本没存上」。
     */
    client.invalidateAlbumCache();
    /**
     * ⚠️ 代次校验 + 只改 is_favorite 一个字段。
     * 原实现用**开工前**的 `cur` 整体覆盖详情：慢网回包前用户已经换了另一本
     * （简介区的相关作品 / 阅读器里换话回写 chapter），回包落地会把详情整体退回旧书，
     * 连 onDetailChanged 派发给导航栈的快照也一起改回去，返回时错位。
     * 同文件的 buy / loadMoreComments / submitComment 都做了同类校验，只有这条漏了。
     */
    const now = detailRef.current;
    if (!now || String(now.id) !== startId) return;
    const removed = r.type === "remove";
    applyDetail({ ...now, is_favorite: !removed });
    pushToast(removed ? "已取消收藏" : "已加入官方收藏", "ok");
  }, [run, applyDetail]);

  /**
   * 购买（官方 JCoin 结算）：POST /coin_buy_comics {id}。
   *
   * 流程对齐官方（`pages/Comic/Detail.tsx:187-193`）：
   *   1) 跑接口 → 看返回的 **status === "ok"** 作为成功依据；
   *   2) 成功则**无条件重拉详情**，让 UI 自己收敛到"已购"态。
   *
   * 为什么不能用本地 parsePaid 来验收：那是**用被测对象验证自己**。
   * 旧实现在这里判 `!parsePaid(fresh)`，一旦判据有偏差（服务端已购后返回的形态
   * 与本地预期不符），钱已扣、权益已生效，却仍走"已提交购买，请稍后刷新确认"分支，
   * 按钮永远不消失 —— 真机反馈的根因之一。判据已在 core/albumMeta 修正，这里同时解耦。
   */
  const buy = useCallback(async () => {
    const cur = detailRef.current;
    if (!cur) return;
    // 防重入：按钮 disabled={busy} 但 buy 原先不置 busy → 双击 = 两次 POST
    //（服务端幂等未知，重复扣费风险敞口）。
    // ⚠️ 用**独立的**购买锁，不能借 reqIdRef：那是详情加载的代次，
    //    bump 它会把正在进行的详情请求作废（点购买导致详情空白）。
    if (buyingRef.current) return;
    buyingRef.current = true;
    setBuying(true);
    const startId = String(cur.id);
    let result: unknown = null;
    try {
      result = await client.purchaseAlbum(cur.id);
    } catch (err) {
      pushToast("购买失败：" + String(err).replace(/^Error: /, "").slice(0, 120), "err");
      return;
    } finally {
      buyingRef.current = false;
      setBuying(false);
    }
    // 期间切到别的话/别本书：旧回包作废，不改详情
    if (String(detailRef.current?.id) !== startId) return;
    // 官方只认 status；msg 原样作为提示文案透传（兼容不同时期的响应形态）
    const r = (typeof result === "string" ? { msg: result } : result) as { status?: unknown; msg?: string } | null;
    const rawMsg = String((r && r.msg) || "");
    const ok = Boolean(r) && String(r!.status ?? "").toLowerCase() === "ok";
    // 非 ok：服务端明确答复过（可能 200 但余额不足 / 重复购买）→ 原样告知，不改本地态
    if (!ok) {
      pushToast(rawMsg || "购买未成功，请确认 JCoin 余额", "err");
      return;
    }
    // 成功：强制重取详情（refreshAlbum 会先失效 /album 的 30s 内存缓存）。
    /**
     * ⚠️ 重取期间必须继续占着购买锁。上面的 finally 已经把锁放了，而此刻 `purchased`
     * 还没更新、按钮文案仍是"购买"，disabled={busy||buying} 也就跟着放开 ——
     * 慢网下用户可以再点一次 = 二次 POST 购买（真金白银）。用 try/finally 保证不会把按钮卡死。
     */
    buyingRef.current = true;
    setBuying(true);
    let fresh: AlbumDetail | null = null;
    try {
      fresh = await client.refreshAlbum(cur.id);
    } finally {
      buyingRef.current = false;
      setBuying(false);
    }
    if (String(detailRef.current?.id) !== startId) return;
    if (fresh) applyDetailRef.current(fresh);
    pushToast(rawMsg || "购买成功，已解锁，可立即阅读", "ok");
    emit("jm:coinChanged");
    // applyDetail 是 useCallback(…, [])：身份永久稳定，放进依赖只会让这条回调
    // 在下次 applyDetail 变化时（永远不会）重建 —— 编译器据此判它"多余依赖"，判得对。
  }, []);

  const switchChapter = useCallback(async (id: number | string) => {
    const cur = detailRef.current;
    if (!cur) return;
    const target = cur.series?.find((s) => String(s.id) === String(id));
    const prevSnap = cur;
    if (target) {
      applyDetail({ ...cur, id, name: target.name || cur.name } as unknown as AlbumDetail);
    }
    setError("");
    const reqId = ++reqIdRef.current;
    const ok = await run(async () => {
      const detailTask = fetchDetail(id, reqId);
      detailTaskRef.current = { id: String(id), promise: detailTask };
      const [c] = await Promise.allSettled([
        client.getAlbumComments(id, 1),
        detailTask
      ]);
      if (reqIdRef.current !== reqId) return false;
      if (c.status === "fulfilled") {
        setCommentsError("");
        if (c.value) applyFirstPage(c.value);
      } else {
        setCommentsError("评论加载失败");
      }
      return true;
    });
    if (ok === null || ok === false) {
      if (reqIdRef.current === reqId) applyDetail(prevSnap);
    }
  }, [applyDetail, fetchDetail, run, applyFirstPage]);

  /**
   * 阅读器里换了话之后，把"当前话"回写到详情快照。
   *
   * 为什么必须有：换话只在阅读器内部（ReaderPanel 的 override），详情页的快照还停在进入阅读器
   * 时那一话 —— 于是"里面翻了好几话，退回详情还停在初始话"，再点「立即阅读」又从头开始。
   *
   * 为什么**不打网络**：那一话的页数据阅读器已经拿到了，这里只需要把 id/名称换掉；
   * 走 switchChapter 会重新拉详情+评论（弱网下明显卡顿，而且会把刚读完的页码/进度打乱）。
   */
  const setCurrentChapter = useCallback((id: number | string, name?: string) => {
    const cur = detailRef.current;
    if (!cur || String(cur.id) === String(id)) return;
    const target = cur.series?.find((s) => String(s.id) === String(id));
    applyDetail({ ...cur, id, name: name || target?.name || cur.name } as unknown as AlbumDetail);
  }, [applyDetail]);

  const loadComments = useCallback(async (aid: number | string) => {
    // 2026-12-13 审计：重试/发表成功后的重拉是异步的，回包可能晚于「切到另一部作品」。
    // 不校验就会把 A 的评论和 total 挂到 B 的详情页上（之后「加载更多」还会往 A 的列表里追加）。
    const startId = String(aid);
    const data = await run(() => client.getAlbumComments(aid, 1));
    if (String(detailRef.current?.id ?? "") !== startId) return;
    // 重试入口：成功清错、失败标错（run 已经把原始错误写进 error，这里只要一个三态标志）
    if (data) { setCommentsError(""); applyFirstPage(data); } else { setCommentsError("评论加载失败"); }
  }, [run, applyFirstPage]);

  /**
   * 加载下一页评论（追加）。
   *
   * 改之前详情页永远只请求 page=1：官方每页 10 条，
   * 实测 aid=283429 有 478 条评论，用户只能看到 10 条（审查发现）。
   */
  const loadMoreComments = useCallback(async () => {
    const cur = detailRef.current;
    const loaded = commentsRef.current;
    if (!cur || !loaded || commentsLoadingMore) return;
    // 切章后旧评论不能被追加进新章（2026-12-12 审查）：开始时记下 id，回来再验
    const startId = cur.id;
    const total = Number(loaded.total || 0);
    if (total > 0 && loaded.list.length >= total) return; // 已经到底
    const nextPage = commentsPage + 1;
    setCommentsLoadingMore(true);
    try {
      const next = await client.getAlbumComments(cur.id, nextPage);
      if (!next) return;
      if (String(detailRef.current?.id) !== String(startId)) return; // 期间切章：旧页作废
      const before = commentsRef.current?.list.length ?? 0;
      const merged = mergeCommentPage(commentsRef.current, next);
      setComments(merged);
      setCommentsPage(nextPage);
      // 评论很少时服务端会把第一页原样返回（实测 total=1 的专辑 page=2/3 都是同一条）：
      // 再去重也拿不到新内容，直接把 total 收到实际条数，按钮随之消失，不会无限点下去。
      if (merged.list.length === before) setComments({ ...merged, total: merged.list.length });
    } catch (err) {
      pushToast("评论加载失败：" + String(err).replace(/^Error: /, "").slice(0, 60), "err");
    } finally {
      setCommentsLoadingMore(false);
    }
  }, [commentsPage, commentsLoadingMore]);

  const commentsTotal = Number(comments?.total || 0);
  const commentsHasMore = Boolean(comments && comments.list.length > 0 && comments.list.length < commentsTotal);

  const submitComment = useCallback(async () => {
    const cur = detailRef.current;
    if (!cur || !commentText.trim()) return;
    const startId = cur.id;
    const text = commentText.trim();
    const result = await run(() => client.sendComment(cur.id, text));
    if (String(detailRef.current?.id) !== String(startId)) return; // 期间切章：不清空新章草稿、不覆盖新章评论
    if (result) {
      setCommentText("");
    pushToast("评论已发表", "ok");
      await loadComments(startId);
    } else {
      pushToast("评论发送失败，请重试", "err");
    }
  }, [commentText, run, loadComments]);

  /**
   * 取正文前等"当前话的详情"落地（最多 `DETAIL_WAIT_MS`）。
   *
   * 只在**同一话**的详情正在路上时才等：换话/换作品时 task 的 id 对不上，直接放行
   * （那种情况下详情本来就要重新拉，不能把阅读按钮卡住）。
   */
  const waitDetail = useCallback(async (id: number | string): Promise<void> => {
    const task = detailTaskRef.current;
    if (!task || task.id !== String(id)) return;
    let timer = 0;
    try {
      await Promise.race([
        task.promise,
        new Promise<void>((resolve) => { timer = window.setTimeout(resolve, DETAIL_WAIT_MS); })
      ]);
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  }, []);

  /**
   * 立即阅读。
   *
   * 三条与真机 bug 直接相关的约束（见 core/readFlow 的文件头）：
   *  ① **付费未购不进阅读器**：详情已经明确"要付费"时根本不切屏（返回 false），
   *     旧实现是先切进阅读器、再拿服务端的空 images 弹一句"该内容需先购买后才能阅读" ——
   *     用户看到的是"点阅读被骂了一句"，而按钮本来应该是"购买"。
   *  ② **等详情落地再取正文**：冷启动时详情还在路上，列表快照没有 price/purchased，
   *     不等就会对"付费未购"的作品发 `/comic_read`（200 + 空 images），然后误报付费。
   *  ③ **空正文 ≠ 付费**：只有详情明确付费未购才算付费（`emptyReadVerdict`），
   *     其余如实说"正文暂时没取到，请重试"，并且先重试一次（瞬时故障不该把人踢出阅读器）。
   *  ④ **书级详情先落到一话**：连载卡片按书 id 打开时，id 不是任何一话（见下面的 ②）。
   */
  const startRead = useCallback((): boolean => {
    const cur = detailRef.current;
    if (!cur) return false;
    // ① 详情已到手且"付费未购"：不切屏、不请求，直接如实告知
    if (parsePaid(cur)) {
      pushToast(PAID_READ_NOTICE, "err");
      return false;
    }
    /**
     * ② 落到**具体一话**。
     *
     * 书级详情（连载卡片按书 id 打开）的 id 不是任何一话，`/comic_read?id=<书 id>`
     * 服务端只会回空 images —— 旧实现把这一格说成"正文暂时没取到"，用户看到的是
     * "这本书点了阅读没反应"。判据（接着上次读到的那话 / 否则第 1 话）在 core/readFlow。
     */
    // 马上要取正文了：撤掉预取定时器，否则 600ms 后它会为同一话再发一次请求
    if (prefetchTimerRef.current) { window.clearTimeout(prefetchTimerRef.current); prefetchTimerRef.current = 0; }
    const target = resolveReadTarget(cur, resumeChapterIdOf(cur));
    if (!target) return false;
    const albumId = target.id;
    const chapter = target.chapter || cur.series?.find((s) => String(s.id) === String(albumId)) || null;
    const chapterName = chapterLabel(chapter);
    const bookName = String(cur.book_name || cur.name || "");
    /**
     * 书级详情顺手把快照落到这一话：阅读器标题、退出后的详情页、目录的"在读"标记
     * 都读这份快照，不落的话三者会一起停在"书"上（与 `setCurrentChapter` 同一个手法：
     * 只改本地，不打网络 —— 这一话的正文马上就要取了）。
     *
     * 标题拼成「书名-第N话」：话级 `/album` 回包本来就是这个形状，用户从目录里点进来看到的也是它。
     */
    const title = [bookName, chapterName].filter(Boolean).join("-");
    const view = target.picked
      ? ({ ...cur, id: albumId, name: title || chapterName || cur.name, book_name: cur.book_name || bookName } as unknown as AlbumDetail)
      : cur;
    if (target.picked) applyDetail(view);
    // 立即保存阅读记录（从乐观数据提取，不依赖完整详情）；连载按「书」合并成一条
    saveHistory({
      id: String(albumId),
      bookId: bookIdOf(cur) || String(albumId),
      name: bookName,
      author: authorNames(cur).join("/"),
      adddate: cur.addtime as string | number | undefined,
      description: cur.description || undefined,
      chapterName: chapterName || undefined,
      sort: chapter?.sort,
      chapters: isSeriesWork(cur) ? cur.series!.length : undefined,
      lastReadAt: Date.now()
    });
    // 瞬间进入阅读器：用空 pages[] 渲染（会立即显示工具栏 + Loading）
    setRead({ id: albumId, images: [] });
    void (async () => {
      const bail = (message: string) => {
        // 用户已经离开这一话（返回列表 / 换了一部）：不要弹提示，也不要把人拽回详情页
        if (String(detailRef.current?.id ?? "") !== String(albumId)) return;
        pushToast(message, "err");
        setRead(null);
        optsRef.current.onReadFail?.();
      };
      // 线路必须就绪：冷启动时用户可能比 init 还快（旧实现会直接抛「API base 未初始化」）
      if (!client.apiBase) {
        try { await client.init(); } catch { /* 取正文时会拿到真实错误 */ }
      }
      // ② 等详情落地：付费判据只在完整详情里
      await waitDetail(albumId);
      const d = detailRef.current;
      const same = d && String(d.id) === String(albumId) ? d : null;
      if (same && parsePaid(same)) { bail(PAID_READ_NOTICE); return; }

      // ③ 取正文（空结果/网络错误各给一次机会）
      let payload: ReadPayload | null = null;
      let lastError = "";
      for (let attempt = 0; attempt < 2 && !payload; attempt++) {
        try {
          const r = await client.getRead(albumId);
          if (r && Array.isArray(r.images) && r.images.length > 0) payload = r;
        } catch (err) {
          lastError = String(err);
        }
        if (!payload && attempt === 0) await new Promise((res) => window.setTimeout(res, READ_RETRY_DELAY_MS));
      }
      if (payload) {
        /**
         * 2026-12-13 审计：慢网下这趟 /comic_read（含 waitDetail + 一次重试）可能跨过
         * 「退回列表 → 打开另一部」：不校验的话阅读器会把 A 的页列表渲染成 B 的正文
         *（页码/进度/缓存按钮全对不上）。bail() 有同一道校验，成功路径原来漏了。
         */
        if (String(detailRef.current?.id ?? "") !== String(albumId)) return;
        setRead(payload);
        return;
      }
      if (lastError) { bail("阅读数据加载失败：" + lastError.replace(/^Error: /, "").slice(0, 80)); return; }
      /**
       * 走到这里 = 服务端 200 且 images 为空（不是网络错）。先把判定依据留档，
       * 再按"能不能靠重试救"分流：
       *   · 书级 + 目录为空 → 重试无意义，直接说清楚（换线路或官方 App）
       *   · 其余 → 沿用 emptyReadVerdict（付费未购 / 正文没取到，可重试）
       */
      noteReadDiag({
        id: String(albumId),
        detailId: String(same?.id ?? ""),
        name: String(same?.name ?? ""),
        seriesId: String(same?.series_id ?? ""),
        seriesCount: Array.isArray(same?.series) ? same!.series!.length : -1,
        price: same?.price ?? null,
        purchased: same?.purchased ?? null,
        lastError
      });
      if (isBookWithoutChapters(same)) { bail(NO_CHAPTER_NOTICE); return; }
      bail(emptyReadVerdict(same).message);
    })();
    return true;
  }, [waitDetail, applyDetail]);

  return {
    detail, read, comments, commentsTotal, commentsHasMore, commentsLoadingMore,
    commentText, busy, error, commentsError,
    setCommentText, setRead, setComments,
    begin, load, set: applyDetail, leave,
    toggleFavorite, buy, buying, switchChapter, submitComment, startRead,
    setCurrentChapter,
    loadComments, loadMoreComments
  };
}
