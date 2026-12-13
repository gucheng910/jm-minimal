// 纯展示组件：封面（含 t 签权 URL / 失败重试）+ 标题行，供各处列表复用
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { decodeCover, drawCover, imageOffloadAvailable, isCoverHostBlocked, warmCover } from "../core/imageOffload";
import { albumCoverUrl, rememberCoverUpdateAt } from "../core/coverUrl";
import { effectiveCoverPrefetch } from "../core/net/profile";
import { isLowFx } from "../core/lowfx";
import { albumMatchesBlocked, loadBlockedTags } from "../core/tagBlock";
import { DEFAULT_LIST_LAYOUT, listSubtitle } from "../core/listLayout";
import type { ListLayoutConfig } from "../core/listLayout";
import type { AlbumSummary } from "../core/types";

// 封面 URL 的构造已挪到 core/coverUrl（18+ 门的预取也要用，见 core/prewarm）；
// 这里 re-export 保持历史导入路径不变（ContentView / AlbumDetail 都从这里取）。
export { albumCoverUrl };

/** 本会话已经成功亮过一帧的封面 URL：重挂载（切 tab 回来/深滚返回/详情返回）时不再播淡入——
 *  图其实在缓存里，动画重播才是“加载出来又重新加载一次”的闪烁来源。 */
const knownCoverUrls = new Set<string>();
function markCoverKnown(u: string): void {
  if (!u) return;
  knownCoverUrls.add(u);
  if (knownCoverUrls.size > 800) knownCoverUrls.clear();
}

/**
 * 封面解码的**可见性门控**（2026-12-12 复审）。
 *
 * 原来的解码 effect 只要卡片挂上就 decode，而一页 PAGE_SIZE = 80 张、可视只有 ~13 张：
 * 首次进首页就多解约 6 倍；每 append 一页再 +80 张，每张 canvas 后备存储 ≈ 252KB
 * → 3 页 60MB / 5 页 100MB（content-visibility 只省绘制，不释放 canvas 的像素存储）。
 * 每张卡还各自 new 一个 IntersectionObserver（只用于重试），400 卡 = 400 个观察器。
 *
 * 现在共享一个观察器 + 两个阈值：
 *   · 进入视口 ±200px → 才解码；
 *   · 离视口两屏以上（>2000px）→ 把 canvas 后备存储清零，滚回来再画（IDB 命中，0 网络）。
 * 只在"远"时释放：近处就释放会让来回轻扫反复重解，白耗电。
 */
const COVER_FAR_PX = 2000;
const coverWatchers = new Map<Element, (visible: boolean, far: boolean) => void>();
let coverIO: IntersectionObserver | null = null;
function ensureCoverIO(): IntersectionObserver | null {
  if (coverIO) return coverIO;
  if (typeof IntersectionObserver === "undefined") return null;
  coverIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const cb = coverWatchers.get(e.target);
      if (!cb) continue;
      const r = e.boundingClientRect;
      const far = !e.isIntersecting && (r.top > COVER_FAR_PX || r.bottom < -COVER_FAR_PX);
      cb(e.isIntersecting, far);
    }
  }, { rootMargin: "200px 0px" });
  return coverIO;
}
/** 观察一张封面；返回取消函数 */
function observeCover(el: Element, cb: (visible: boolean, far: boolean) => void): () => void {
  const io = ensureCoverIO();
  if (!io) return () => { /* 无 IO：调用方按"永远可见"处理 */ };
  coverWatchers.set(el, cb);
  io.observe(el);
  return () => {
    coverWatchers.delete(el);
    io.unobserve(el);
  };
}

function Cover({ url, alt, treatment }: { url?: string; alt: string; treatment?: "blur" | "gray" | null }) {
  const [tries, setTries] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const timer = useRef<number | null>(null);
  /**
   * 封面是否退回老的 `<img>` 路径。
   * 默认取反于「有没有 Worker 通道」：现代内核先走 canvas（Worker 里 fetch + 解码 + 降采样）。
   * 图床被确认拉黑（不给 CORS）或 Worker 连试多次失败才退回 `<img>`；单次超时只退避续试，
   * 不再「一次超时就永久放弃这条通道」（慢网下超时太常见，误伤面太大）。
   */
  const [useImg, setUseImg] = useState(() => !imageOffloadAvailable());
  const boxRef = useRef<HTMLSpanElement | null>(null);
  /** 敏感封面长按临时看清（3 秒后恢复模糊） */
  const [revealed, setRevealed] = useState(false);
  const revealTimer = useRef<number | null>(null);
  useEffect(() => () => { if (revealTimer.current) window.clearTimeout(revealTimer.current); }, []);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /** 已解码且画布有效（远处释放后置回 false，滚回来可重解） */
  const decodedRef = useRef(false);
  /** 在预热带内 */
  const visibleRef = useRef(false);
  /** 可见性变化计数：IO 回调不参与 React 渲染，靠它驱动解码 effect 重跑 */
  const [visTick, setVisTick] = useState(0);
  const full = url || "";
  const known = knownCoverUrls.has(full);
  const triesRef = useRef(tries);
  triesRef.current = tries;
  const loadedRef = useRef(false);
  loadedRef.current = loaded;
  /**
   * 统一续载：退避重试但**永不判死**——慢网下一次超时/挂起不代表图已坏，
   * 只要卡片还挂在列表上就周期性再试（封顶 45s 一次）；滚出又滚回来时由可见性 effect 立刻补一脚。
   *（旧实现 tries>=6 就永久占位：用户在列表里停留两分钟，封面就再也不会自己活过来。）
   */
  const scheduleRetry = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    const t = triesRef.current;
    if (t >= 12) return; // 续载封顶：试满约 12 次（≈5 分钟）就停，滚出再滚回来由可见性 effect 补一脚；常驻轮询只会持续抢带宽
    const ladder = [800, 1600, 3200, 8000, 20000];
    const delay = t < ladder.length ? ladder[t] : 45000;
    timer.current = window.setTimeout(() => setTries((x) => x + 1), delay);
  }, []);
  const src = full && tries > 0 ? full + (full.includes("?") ? "&" : "?") + "retry=" + tries : full;

  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  // 卡片被复用 / URL 换了：重试计数与通道选择都归零，别把上一张封面的"失败史"带到这一张
  useEffect(() => {
    setTries(0);
    setLoaded(false);
    setUseImg(!imageOffloadAvailable());
    decodedRef.current = false;
  }, [full]);

  // <img> 挂起看门狗：慢 CDN 上连接挂死时既不 load 也不 error，只靠 onError 永远等不到续载——
  // 10s 还没就绪就当失败走续载（顺带换 retry= 参数绕开失败缓存）；已就绪则直接放行。
  useEffect(() => {
    if (!useImg || !full) return;
    const id = window.setTimeout(() => {
      const el = imgRef.current;
      if (el && !(el.complete && el.naturalWidth > 0)) scheduleRetry();
    }, 10000);
    return () => window.clearTimeout(id);
  }, [src, useImg, full, scheduleRetry]);

  // 滚出过又滚回来、还没加载出来：立刻补一脚重试，不干等退避（列表复用/深滚回来时最常见）
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !full || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => {
      for (const e of es) {
        if (e.isIntersecting && !loadedRef.current && triesRef.current > 0) {
          if (timer.current) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setTries((x) => x + 1), 250);
        }
      }
    }, { threshold: 0.1 });
    io.observe(box);
    return () => io.disconnect();
  }, [full]);

  /**
   * 淡入只做 opacity（140ms，零位移）：弱网下列表里的封面是逐张"蹦"出来的。
   * 用动画而不是 transition 是因为要「在图片就绪之后」才开始淡入；
   * 命中浏览器缓存时 onLoad 可能在 React 挂上监听之前就触发，所以补一次 complete 检查。
   * （canvas 路径没有这个竞态：画布是我们自己画的，画完才 setLoaded。）
   */
  useEffect(() => {
    if (useImg === false) return;
    setLoaded(false);
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) { markCoverKnown(full); setLoaded(true); }
  }, [src, useImg]);

  /**
   * Worker 路径：量出**这一张的实际显示盒**（列表 56×72、网格按列数不同），
   * 让 Worker 直接解到这个尺寸（×dpr，封顶 2）—— 列表里的封面原图常见 600×800，
   * 而这里只需要 ~112×144 个像素。解码与缩放全在 Worker 里，主线程只做一次 drawImage。
   */
  useEffect(() => {
    const box = boxRef.current;
    if (!box || useImg || !full) return;
    if (typeof IntersectionObserver === "undefined") { visibleRef.current = true; return; }
    return observeCover(box, (visible, far) => {
      visibleRef.current = visible;
      if (visible) {
        if (!decodedRef.current) setVisTick((x) => x + 1);
        return;
      }
      if (!far) return;
      const cv = canvasRef.current;
      if (cv && cv.width > 1) { cv.width = 0; cv.height = 0; }
      decodedRef.current = false;
      setLoaded(false);
    });
  }, [full, useImg]);

  useEffect(() => {
    if (useImg || !full) return;
    /** 只在预热带内解码（IO 不可用时上面的 effect 把它置为 true，保持原行为） */
    if (!visibleRef.current) return;
    const canvas = canvasRef.current;
    const box = boxRef.current;
    if (!canvas || !box) return;
    const rect = box.getBoundingClientRect();
    const boxW = rect.width || 56;
    const boxH = rect.height || 72;
    const dpr = Math.min(2, Math.max(1, typeof devicePixelRatio === "number" ? devicePixelRatio : 1));
    canvas.width = Math.max(1, Math.round(boxW * dpr));
    canvas.height = Math.max(1, Math.round(boxH * dpr));
    setLoaded(false);
    decodedRef.current = true;
    let cancelled = false;
    void decodeCover(full, boxW, boxH).then((bmp) => {
      if (cancelled) { try { bmp?.close(); } catch { /* ignore */ } return; }
      if (!bmp) {
        // 超时/慢网不等于这条路不通：先退避续试 Worker（图床被确认拉黑后才永久退回 <img>）；
        // 试满 2 次仍不行就退回 <img>（那边是浏览器自己的并行加载栈，慢图床上比 Worker 队列更快）
        if (isCoverHostBlocked(full) || triesRef.current >= 1) setUseImg(true);
        else scheduleRetry();
        return;
      }
      const target = canvasRef.current;
      if (target) drawCover(target, bmp);
      try { bmp.close(); } catch { /* ignore */ }
      markCoverKnown(full);
      setLoaded(true);
    });
    return () => { cancelled = true; };
  }, [full, useImg, tries, scheduleRetry, visTick]);

  // ⚠️ 所有 Hook 必须在这行之前：`setting` 迟到时封面 URL 会从空串变成真实地址，
  // 若提前 return 掉就变成「两次渲染的 Hook 数量不同」——React 会直接抛错整屏白。
  // （2026-09-13 oxlint 的 react-hooks/rules-of-hooks 抓到的真实缺陷）
  if (!full) return <div className="thumb empty"><span>{alt}</span></div>;

  return (
    <span
      className={"thumb-box" + (treatment && !revealed ? " is-treated-" + treatment : "")}
      ref={boxRef}
      onContextMenu={treatment ? (e) => {
        e.preventDefault();
        setRevealed(true);
        if (revealTimer.current) window.clearTimeout(revealTimer.current);
        revealTimer.current = window.setTimeout(() => setRevealed(false), 3000);
      } : undefined}
    >
      {useImg ? (
        <img ref={imgRef} className={"thumb" + (loaded ? " in" : "") + (known ? " known" : "")} key={src} src={src} alt={alt} loading="lazy" decoding="async"
          onLoad={() => { markCoverKnown(full); setLoaded(true); if (timer.current) { window.clearTimeout(timer.current); timer.current = null; } }}
          onError={() => scheduleRetry()} />
      ) : (
        /* 与 <img> 同一个 .thumb 类：尺寸/fade-in/圆角全靠同一套 CSS，
           像素由 Worker 解到「显示盒 × dpr」，cover 裁切在 drawCover 里做（不拉变形）。
           无障碍：书名本来就由同级的 .thumb-fallback 与 .title 读出来了，
           这里只是画，标 aria-hidden 免得读屏把同一本书念两遍。 */
        <canvas ref={canvasRef} className={"thumb" + (loaded ? " in" : "") + (known ? " known" : "")} aria-hidden="true" />
      )}
      <span className="thumb-fallback"><span>{alt}</span></span>
    </span>
  );
}

/**
 * 首屏/翻页的封面预取。
 *
 * 两条路：
 *   · 有 Worker（现代内核）：`warmCover` 在 Worker 里取字节并**落进持久缓存**，不解码、不回传位图。
 *     真正滚到那张时就是缓存命中 → 0 网络。这是"封面一下就出来"的关键。
 *   · 没有 Worker（老内核）：退回原来的 `new Image()`（只发请求、等浏览器缓存）。
 *
 * 预热是**低优先级**的（core/imageOffload 的两条队列）：正在显示的那几张永远排在前面。
 *
 * 默认张数读网络策略（core/net/profile 的 effectiveCoverPrefetch：Wi-Fi 8、4G 7、3G 6、2G 3、
 * 省流 2；低配机在 max 档压回 6）。显式传 count 时以参数为准。
 */
export function prefetchCovers(list: AlbumSummary[], count = effectiveCoverPrefetch()): void {
  try {
    for (const a of list.slice(0, count)) {
      const url = albumCoverUrl(a);
      if (!url) continue;
      if (imageOffloadAvailable()) {
        void warmCover(url).then((ok) => {
          // 这个图床给不了 CORS：预热这条路不通，退回 <img> 预取（至少让 HTTP 缓存有货）
          if (!ok) prefetchViaImg(url);
        });
      } else {
        prefetchViaImg(url);
      }
    }
  } catch { /* ignore */ }
}

/** 老路径：只发请求，把货塞进浏览器 HTTP 缓存（不解码） */
function prefetchViaImg(url: string): void {
  if (!url.startsWith("http")) return;
  try {
    const im = new Image();
    im.decoding = "async";
    im.src = url;
  } catch { /* ignore */ }
}

/** 共享元素转场命名：只给被点卡片的封面框命名，900ms 后自动清除（防残留命名污染下一次转场）。
 *  无 View Transitions 的内核直接跳过（命名无处生效）；低配同样跳过（快照有位图成本）。 */
let coverNameTimer = 0;
/** 当前挂着 jm-cover 的卡片封面框：返回列表时由 ContentView 主动清掉（见 clearCoverTransitionName） */
let namedCoverEl: HTMLElement | null = null;
/**
 * 与封面一起参与共享元素转场的卡片标题（jm-title）。
 * 「封面 + 标题」是读者认一部作品的两件东西：让它们各自从卡片的位置飞到详情页，
 * 比只让封面飞、标题整页换过去更连贯（视线本来就从封面移到标题）。
 */
let namedTitleEl: HTMLElement | null = null;

/**
 * 立刻清掉列表侧残留的 `jm-cover` 命名。
 *
 * 为什么必须有：列表改成「详情期间常驻」之后，卡片与详情头图会**同时**存在于文档里。
 * 两者都叫 jm-cover 时浏览器判定重名 → 整段 View Transition 被跳过（硬切）。
 * 原来列表会卸载，天然只可能有一个；现在必须由返回路径显式清一次。
 */
export function clearCoverTransitionName(): void {
  if (coverNameTimer) { window.clearTimeout(coverNameTimer); coverNameTimer = 0; }
  const cover = namedCoverEl;
  const title = namedTitleEl;
  namedCoverEl = null;
  namedTitleEl = null;
  if (cover) { try { cover.style.setProperty("view-transition-name", ""); } catch { /* ignore */ } }
  if (title) { try { title.style.setProperty("view-transition-name", ""); } catch { /* ignore */ } }
}

function nameCoverForTransition(root: HTMLElement): void {
  try {
    if (isLowFx()) return;
    if (!("startViewTransition" in document)) return;
    const box = root.querySelector<HTMLElement>(".thumb-box");
    if (!box) return;
    // 封面还没就绪（.thumb.in 未上身：canvas 未画完 / <img> 未加载完）就不命名 morph：
    // 命名元素在转场期间被快照替换，未就绪时会一直顶着占位图、转场结束才突然出图——又一处"蹦"
    if (!box.querySelector(".thumb.in")) return;
    // 上一张卡片的名字先摘掉：同名元素在同一个快照里出现两次会让浏览器跳过整段转场
    if (namedCoverEl && namedCoverEl !== box) {
      try { namedCoverEl.style.setProperty("view-transition-name", ""); } catch { /* ignore */ }
    }
    namedCoverEl = box;
    box.style.setProperty("view-transition-name", "jm-cover");
    /**
     * 标题也一起命名。**被省略号截断时不命名** —— 卡片标题是单行 clamp，
     * 截断时 morph 会把「前半句」拉到详情标题的位置再突然换成全名，比不做还糟。
     * 判据用 scrollWidth > clientWidth（`.list-item .title` 是 nowrap + ellipsis）。
     */
    const title = root.querySelector<HTMLElement>(".title");
    if (title && title.scrollWidth <= title.clientWidth + 1) {
      if (namedTitleEl && namedTitleEl !== title) {
        try { namedTitleEl.style.setProperty("view-transition-name", ""); } catch { /* ignore */ }
      }
      namedTitleEl = title;
      title.style.setProperty("view-transition-name", "jm-title");
    }
    if (coverNameTimer) window.clearTimeout(coverNameTimer);
    coverNameTimer = window.setTimeout(() => { clearCoverTransitionName(); }, 900);
  } catch { /* ignore */ }
}

/**
 * 让「刚被返回的那张卡片」接住封面：一次性 1.5% 的收拢（180ms，不循环）。
 * 由 ContentView 在详情退场收尾时调用 —— 它是物体落地的收尾动作，
 * 与封面 morph 是同一套物理直觉；低配 / reduce 时调用方不会走到这里。
 */
export function pulseCardLanding(albumId: number | string): void {
  try {
    const cards = document.querySelectorAll<HTMLElement>('.list-item[data-album-id="' + String(albumId) + '"]');
    for (const el of Array.from(cards)) {
      el.dataset.landed = "1";
      window.setTimeout(() => {
        if (el.isConnected) delete el.dataset.landed;
      }, 220);
    }
  } catch { /* ignore */ }
}

export const AlbumCard = memo(function AlbumCard({ album, onOpen, onRemove, layout, skeleton }: {
  album: AlbumSummary;
  onOpen: (a: AlbumSummary) => void;
  /**
   * 给了就显示右上角删除角标（足迹/收藏的「管理」模式用）。
   * 用 span[role=button] 而不是 <button>：外层卡片本身就是 button，里面再嵌 button 是非法 HTML。
   */
  onRemove?: (a: AlbumSummary) => void;
  /**
   * 列表页展示编排（副标题写哪几个字段、什么顺序）。由 AlbumGrid 统一传入 ——
   * 它是所有卡片网格的唯一入口，订阅一次就够，不必每张卡片各订一份。
   * 不传时按默认顺序渲染，与改造前逐字一致。
   */
  layout?: ListLayoutConfig;
  /**
   * 占位渲染（**只在「自定义 UI」的画布/缩略图传 true**）：不生成封面 URL、不加载图片，
   * 直接渲染"失败回退"式的文字占位（灰底 + 居中书名），与图片加载失败时露出的那一层**同一套视觉**。
   * 不传 = false → 线上所有列表逐字不变。
   */
  skeleton?: boolean;
}) {
  const cfg = layout || DEFAULT_LIST_LAYOUT;
  const subtitle = listSubtitle(cfg, album);
  const treated = cfg.coverTreatment !== "off" && albumMatchesBlocked(album, loadBlockedTags()) ? cfg.coverTreatment : null;
  return (
    <button className="list-item" data-album-id={String(album.id)} onClick={(e) => { rememberCoverUpdateAt(album.id, album.update_at || album.adddate); nameCoverForTransition(e.currentTarget); onOpen(album); }}>
      {skeleton ? (
        /* 与 Cover 的失败回退层同构：.thumb-box（有尺寸）+ .thumb-fallback（铺满 + 居中文字）。
           刻意**不**走 Cover：连 albumCoverUrl 都不调用，杜绝任何真实封面请求。 */
        <span className="thumb-box">
          <span className="thumb-fallback"><span>{album.name}</span></span>
        </span>
      ) : (
        <Cover url={albumCoverUrl(album)} alt={album.name} treatment={treated} />
      )}
      {onRemove && (
        <span
          className="card-remove"
          role="button"
          tabIndex={0}
          aria-label={"删除 " + album.name}
          onClick={(e) => { e.stopPropagation(); onRemove(album); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onRemove(album); }
          }}
        >×</span>
      )}
      <div>
        <div className="title">{album.name}</div>
        {/* 空内容由 CSS 的 `.list-item .muted:empty { display:none }` 收掉，这里不做判断 */}
        <div className="muted">{subtitle}</div>
      </div>
    </button>
  );
});
