import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBackHandler } from "../hooks/useBackHandler";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { client } from "../core/api";
import { sessionStore } from "../core/storage";
import {
  FAVORITE_PAGE_SIZE,
  favoriteBatchPlan,
  favoriteHasMore,
  mergeFavoritePage,
  parseFavoriteFolders
} from "../core/favoritesPage";
import type { FavoriteFolder } from "../core/favoritesPage";
import { HISTORY_MAX, loadHistory, removeHistory, type HistoryEntry } from "../core/history";
import { netPolicy } from "../core/net/profile";
import { AlbumGrid } from "./AlbumGrid";
import { SkeletonGrid } from "./SkeletonGrid";
import { pushToast } from "./toast";
import type { AlbumSummary, FavoritePayload } from "../core/types";
import { CloseIcon } from "./icons";

/**
 * 足迹条目 → 列表卡片。
 * 合并后一条 = 一本书：卡片用「书 id」取封面（封面是书级的），
 * 点击则打开最后阅读的那一话（映射见 openTarget）。
 */
function historyToCards(list: HistoryEntry[]): AlbumSummary[] {
  return list.map((h) => ({
    id: h.bookId,
    name: h.name || String(h.id),
    author: h.author,
    adddate: h.adddate,
    description: h.description,
    sub: h.chapterName ? "读到 " + h.chapterName : undefined
  }));
}

/** 收藏响应里取列表：官方字段是 list，历史上代理层也回给过 content / data.list（防御） */
function favoriteListOf(payload: FavoritePayload): AlbumSummary[] {
  const obj = payload as { list?: AlbumSummary[]; content?: AlbumSummary[]; data?: { list?: AlbumSummary[] } };
  return obj.list || obj.content || obj.data?.list || [];
}

/** 足迹分段渲染步长：本地数据没有网络分页，只是别一次往 DOM 挂满几百张卡（每张都有 IntersectionObserver 重试逻辑） */
const HISTORY_PAGE = 40;

/** 收藏态预读距离：每批按网络策略 1~4 页（Wi-Fi 4 页 = 80 条）≈ 2~4 屏，提前 1200px 开取，滚到底时数据已到；足迹保持默认 420px */
const FAVORITE_PREFETCH_MARGIN = "1200px 0px";

export default function LibPage({
  kind,
  onOpenAlbum,
  onClose,
  entering,
  closing,
  hidden
}: {
  kind: "favorite" | "history";
  onOpenAlbum: (aid: number | string) => void;
  onClose: () => void;
  /** 出场过渡中的状态（由 App 的 useSheetTransition 给） */
  entering?: boolean;
  closing?: boolean;
  /**
   * 被详情页盖住时置 true：**保持挂载**（列表内容与滚动位置都不丢），只是不可见、不接收事件。
   * 从足迹/收藏点开漫画后由 App 设置，详情返回时再揭开 —— 这样返回落回原来的列表，
   * 而不是落回首页。
   */
  hidden?: boolean;
}) {
  const [items, setItems] = useState<AlbumSummary[] | null>(null);
  const [error, setError] = useState("");
  /** 管理态：卡片上出现删除角标 */
  const [manage, setManage] = useState(false);
  /**
   * 收藏分批（2026-12-13）：
   * 官方 GET /favorite 一次只回 20 条，旧实现只取第一页 —— 2000+ 收藏的账号永远只看到最近 20 本。
   * 现在一次触发并发取一批（批大小读网络策略 core/net/profile 的 favoriteBatch，Wi-Fi 4 页），再看 total 决定还有没有下一批；
   * total/busy 同时用于底部进度。
   */
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 续页失败：保留已加载内容，给一个手动重试出口（不弹 toast、不清空列表） */
  const [moreError, setMoreError] = useState("");
  /** 用户收藏夹（folder_list）；有才显示切换 chips */
  const [folders, setFolders] = useState<FavoriteFolder[]>([]);
  const [folderId, setFolderId] = useState("0");
  /** 足迹已渲染条数（本地分段；收藏走的是网络分页，不共用这个状态） */
  const [shown, setShown] = useState(HISTORY_PAGE);
  /** 足迹全量条目（分段只切它；管理态删除也要同步） */
  const historyRef = useRef<HistoryEntry[]>([]);
  /** 书 id → 最后阅读的话 id（足迹点击进详情用） */
  const openTarget = useRef<Record<string, string>>({});
  /** 浮层自己就是滚动容器（.cache-overlay overflow-y:auto）：交给哨兵当 root */
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /** 元素本身放 state：useInfiniteScroll 要在真实挂载后重挂观察器（root 变了 effect 才重跑） */
  const [scrollerEl, setScrollerEl] = useState<HTMLDivElement | null>(null);
  const setScroller = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    // 卸载时 el=null：不要在这时 setState（组件已经没了），挂载时再来一次即可
    if (el) setScrollerEl(el);
  }, []);
  /** 已加载条目（ref 版：翻页合并/删除不依赖 state 闭包） */
  const loadedRef = useRef<AlbumSummary[]>([]);
  /** 请求代次：切 kind / 切文件夹后，上一轮的迟到回包直接丢弃 */
  const reqRef = useRef(0);
  /**
   * 收藏分批续拉的页码游标：下一批从第几页开始。
   * 不用 items.length 推算 —— 管理态删卡 / 按 id 去重后条数与页码会错位，按条数推会重复取同一页；
   * 整批成功才前进，有页失败就退回批首（重试补这一批）。
   */
  const nextPageRef = useRef(1);
  /** 服务端可信 total（0 = 没给/为空）；state.total 只用于底部「已加载 X / Y」展示 */
  const totalRef = useRef(0);
  /** 上一批最后一页的条数（0 = 首屏还没有上一页；不足 20 = 尾页/空页 → 到底） */
  const lastPageLenRef = useRef(0);
  /** 失败批次待补的页码：非空时下一次只重试这些页（成功页已上屏，mergeFavoritePage 会去重） */
  const pendingPagesRef = useRef<number[]>([]);
  /** 加载中点了别的收藏夹：先记下，等这一批收尾再切（原来 busy 时直接 return =「点了没反应」） */
  const pendingFolderRef = useRef("");
  const title = kind === "favorite" ? "我的收藏" : "我的足迹";

  useBackHandler(() => {
    // 被详情页盖住时不能消费返回键：jm:back 是同步按注册顺序派发的，
    // 这里若先消费，详情页自己的返回就永远不会触发
    // （ContentView 换 tab 时会重挂载，注册顺序可能排到本浮层之后）。
    if (hidden) return false;
    onClose();
  }, [onClose, hidden]);

  /**
   * 拉一批收藏（默认并发 3 页 = 60 条）。replace=true 用于首屏/切文件夹（清空重来）。
   *
   * 整批共用一个 req 代次：批内各页的回包只认最后一次触发，切 kind / 切收藏夹后迟到的整批丢弃。
   * 任一一页失败：成功的页照样按页码顺序合并上屏，页码游标退回批首 + moreError 走底部「加载失败，点此重试」，
   * 重试补回这一批（已上屏条目由 mergeFavoritePage 按 id 去重，不会双卡）。
   */
  const loadFavoriteBatch = useCallback(async (fid: string, replace: boolean) => {
    const req = ++reqRef.current;
    setBusy(true);
    if (replace) {
      // 新列表：页码游标 / 可信 total / 尾页长度全部回初值（首屏没有「上一页」，按“还有”起第 1 批）
      nextPageRef.current = 1;
      totalRef.current = 0;
      lastPageLenRef.current = 0;
      pendingPagesRef.current = [];
      setError("");
      setItems(null);
    }
    setMoreError("");
    try {
      if (!client.apiBase) await client.init();
      if (req !== reqRef.current) return; // init 期间已经切走：这一批不再发
      // 页码用「已按整页消费的条数」换算（不用 items.length：删卡/去重会让条数与页码错位）
      const consumed = (nextPageRef.current - 1) * FAVORITE_PAGE_SIZE;
      const planned = favoriteBatchPlan(consumed, totalRef.current, lastPageLenRef.current, netPolicy().favoriteBatch);
      // 上一次有页失败：这一轮只补失败的那批（成功页已经在列表里）
      const pages = pendingPagesRef.current.length > 0 ? pendingPagesRef.current : planned.pages;
      if (pages.length === 0) {
        // 没有可取的下一页（total 已取满）：收尾，别让哨兵空转
        setHasMore(false);
        return;
      }

      const settled = await Promise.allSettled(pages.map((p) => client.getFavorites(p, fid)));
      if (req !== reqRef.current) return; // 切走了：整批回包作废

      const fetched: { payload: FavoritePayload; list: AlbumSummary[] }[] = [];
      const failed: number[] = [];
      let firstError: unknown = null;
      settled.forEach((res, i) => {
        if (res.status === "fulfilled") {
          fetched.push({ payload: res.value, list: favoriteListOf(res.value) });
        } else {
          failed.push(pages[i]);
          if (firstError === null) firstError = res.reason;
        }
      });
      if (fetched.length === 0) throw firstError ?? new Error("收藏加载失败");

      // 按页码顺序合并（pages 升序，allSettled 保序）
      let merged: AlbumSummary[] = replace ? [] : loadedRef.current;
      for (const r of fetched) merged = mergeFavoritePage(merged, r.list);
      loadedRef.current = merged;

      // total：任一页带回可信值就记下（每页 20 条，只用来算剩余页数 / 底部进度）
      let knownTotal = 0;
      for (const r of fetched) {
        const n = Number(r.payload.total);
        if (Number.isFinite(n) && n > 0) { knownTotal = Math.floor(n); break; }
      }
      if (knownTotal > 0) totalRef.current = knownTotal;
      const totalForCheck = knownTotal > 0 ? knownTotal : totalRef.current;
      // 本批最高一页的条数：不足 20（含空页）= 尾页，比 total 更可信
      const tailLen = fetched[fetched.length - 1].list.length;

      const fs = fetched.map((r) => parseFavoriteFolders(r.payload.folder_list)).find((x) => x.length > 0);
      if (fs) setFolders(fs);
      setItems(merged);
      setTotal(Math.max(totalForCheck, merged.length));
      setHasMore(tailLen >= FAVORITE_PAGE_SIZE && favoriteHasMore(merged.length, totalForCheck, tailLen));
      setError("");
      if (failed.length > 0) {
        // 有页失败：游标退回批首，重试补这一批；成功页保留，不会被清掉
        nextPageRef.current = pages[0];
        pendingPagesRef.current = pages.slice();
        setMoreError(String(firstError));
      } else {
        nextPageRef.current = pages[pages.length - 1] + 1;
        lastPageLenRef.current = tailLen;
        pendingPagesRef.current = [];
      }
    } catch (err) {
      if (req !== reqRef.current) return;
      if (replace) {
        // 会话失效时别把原始错误码甩给用户：给一句能照做的提示
        setError(sessionStore.authStale ? "登录已过期：请到设置页重新登录后查看收藏" : String(err));
      } else {
        setMoreError(String(err));
      }
    } finally {
      if (req === reqRef.current) setBusy(false);
    }
  }, []);

  // 切「收藏/足迹」= 另一份数据：状态整体复位（旧实现的 effect 只重拉，分页状态也要一起清）
  useEffect(() => {
    reqRef.current += 1;
    loadedRef.current = [];
    setItems(null);
    setError("");
    setMoreError("");
    setTotal(0);
    setHasMore(false);
    setFolders([]);
    setFolderId("0");
    setManage(false);
    setShown(HISTORY_PAGE);
    if (kind === "history") {
      // 足迹仅使用本地存储，无需登录；连载多话已在 history.ts 合并为一本
      const list = loadHistory();
      historyRef.current = list;
      openTarget.current = Object.fromEntries(list.map((h) => [h.bookId, h.id]));
      setItems(historyToCards(list));
      return;
    }
    // 收藏：首屏直接起一批（默认 3 页并发）；replace=true 清空重来
    void loadFavoriteBatch("0", true);
  }, [kind, loadFavoriteBatch]);

  const loadMore = useCallback(() => {
    if (kind === "history") {
      // 本地分段：再多渲染 40 张，不涉及网络、也不会失败
      setShown((s) => (s >= historyRef.current.length ? s : s + HISTORY_PAGE));
      return;
    }
    // moreError 时即使 hasMore 已判成 false（尾页/失败页混在一起），也要放行手动重试
    if (busy || (!hasMore && !moreError)) return;
    void loadFavoriteBatch(folderId, false);
  }, [kind, busy, hasMore, moreError, folderId, loadFavoriteBatch]);

  /** 足迹只把前 shown 条交给 DOM；收藏的分页结果本身就是全量 */
  const rendered = useMemo(
    () => (kind === "history" && items ? items.slice(0, shown) : items),
    [kind, items, shown]
  );
  const localMore = kind === "history" && items ? shown < items.length : false;

  /** 触底续页。root 传浮层本身：它在内部滚动，按视口算永远不会触发。 */
  const sentinelRef = useInfiniteScroll({
    hasMore: localMore || (kind === "favorite" && hasMore),
    busy,
    count: rendered?.length ?? 0,
    onLoadMore: loadMore,
    // 收藏按批取（一次 60 条）：预读距离拉到 1200px，还没滚到底就先取；足迹本地分段保持默认
    rootMargin: kind === "favorite" ? FAVORITE_PREFETCH_MARGIN : undefined,
    root: scrollerEl,
    failed: Boolean(moreError)
  });

  /** 切换收藏夹：清空重来 + 回到顶部 */
  const pickFolder = useCallback((fid: string) => {
    if (fid === folderId) return;
    if (busy) {
      // 2026-12-13 审计：首屏/上一批还在加载时点 chip 原来被静默忽略，用户以为收藏夹点不动。
      // 记下来，这一批收尾后自动切；期间给一句提示，不让点击消失在空气里。
      pendingFolderRef.current = fid;
      pushToast("正在加载收藏，完成后自动切换", "info");
      return;
    }
    setFolderId(fid);
    loadedRef.current = [];
    setHasMore(false);
    setMoreError("");
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    void loadFavoriteBatch(fid, true);
  }, [folderId, busy, loadFavoriteBatch]);

  // 上一批收尾后，如果用户加载中点过别的收藏夹，自动切过去
  useEffect(() => {
    if (busy) return;
    const fid = pendingFolderRef.current;
    if (!fid) return;
    pendingFolderRef.current = "";
    if (fid !== folderId) pickFolder(fid);
  }, [busy, folderId, pickFolder]);

  /**
   * 管理态删除。
   * 足迹：删本地条目（removeHistory 延迟 0，立即落盘）。
   * 收藏：走官方取消收藏接口 —— 同一个 POST，服务端自己判断是加还是删（见 core/api.toggleFavorite）。
   * 删完立刻从列表移除，不等重新拉取（否则要等一次网络往返才看到变化）。
   */
  const handleRemove = useCallback(async (a: AlbumSummary) => {
    const id = String(a.id);
    if (kind === "history") {
      removeHistory(id);
      delete openTarget.current[id];
      historyRef.current = historyRef.current.filter((x) => String(x.bookId) !== id);
      loadedRef.current = loadedRef.current.filter((x) => String(x.id) !== id);
      setItems((list) => (list ? list.filter((x) => String(x.id) !== id) : list));
      return;
    }
    try {
      await client.toggleFavorite(a.id);
      client.invalidateAlbumCache(); // 写操作后让 /album 的 30s 缓存失效
      loadedRef.current = loadedRef.current.filter((x) => String(x.id) !== id);
      setTotal((t) => Math.max(0, t - 1));
      setItems((list) => (list ? list.filter((x) => String(x.id) !== id) : list));
    } catch (err) {
      pushToast(sessionStore.authStale
        ? "登录已过期：请到设置页重新登录后再试"
        : "取消收藏失败：" + String(err).slice(0, 60), "err");
    }
  }, [kind]);

  return (
    <div
      ref={setScroller}
      className="cache-overlay"
      data-entering={entering ? "" : undefined}
      data-closed={closing ? "" : undefined}
      data-hidden={hidden ? "" : undefined}
    >
      <div className="cache-header">
        <h2>{title}</h2>
        <div className="lib-actions">
          {items && items.length > 0 && (
            <button className="ghost lib-manage" onClick={() => setManage((m) => !m)} aria-pressed={manage}>
              {manage ? "完成" : "管理"}
            </button>
          )}
          <button className="ghost" aria-label="关闭" onClick={onClose}><CloseIcon size={18} /></button>
        </div>
      </div>
      {/* 有自建收藏夹才显示切换条：默认夹（folder_id=0）之外的内容也能看到 */}
      {kind === "favorite" && folders.length > 0 && (
        <div className="lib-folders">
          <button className={"chip" + (folderId === "0" ? " active" : "")} onClick={() => pickFolder("0")}>默认收藏夹</button>
          {folders.map((f) => (
            <button key={f.fid} className={"chip" + (folderId === f.fid ? " active" : "")} onClick={() => pickFolder(f.fid)}>{f.name}</button>
          ))}
        </div>
      )}
      {error && <div className="card err">{error}</div>}
      {!items && !error && <SkeletonGrid />}
      {items && items.length === 0 && <p className="muted cache-empty">还没有内容，去逛一逛吧</p>}
      {items && items.length > 0 && (
        <AlbumGrid
          items={rendered || items}
          onRemove={manage ? handleRemove : undefined}
          onOpen={(album) => onOpenAlbum(openTarget.current[String(album.id)] || album.id)}
        />
      )}
      {items && items.length > 0 && (
        <div className="lib-foot">
          {kind === "favorite" && moreError ? (
            <button className="btn soft sm" disabled={busy} onClick={loadMore}>加载失败，点此重试</button>
          ) : kind === "favorite" && hasMore ? (
            <span className="muted">{busy ? "加载中…" : "已加载 " + items.length + " / " + total}</span>
          ) : kind === "favorite" ? (
            <span className="muted">共 {items.length} 部</span>
          ) : localMore ? (
            <span className="muted">已显示 {(rendered || items).length} / {items.length} 本</span>
          ) : (
            <span className="muted">
              共 {items.length} 本
              {/* 到上限时说明为什么更早的看不到：本地只留最近 HISTORY_MAX 本 */}
              {items.length >= HISTORY_MAX ? "（本地只留最近 " + HISTORY_MAX + " 本，读新的会挤掉最早的）" : ""}
            </span>
          )}
        </div>
      )}
      <div ref={sentinelRef} className="cat-sentinel" aria-hidden="true" />
    </div>
  );
}
