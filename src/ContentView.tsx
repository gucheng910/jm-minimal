import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnimationEvent, TransitionEvent } from "react";
import { useBackHandler } from "./hooks/useBackHandler";
import { useRestoreListScroll } from "./hooks/useRestoreListScroll";
import { forgetListY, recallListPage, rememberListPage, rememberListY } from "./core/listScroll";
import { navTransition, vtAvailable } from "./core/viewTransition";
import { bindDetailScroller, detailScrollY, setDetailScrollY } from "./core/detailScroll";
import { isLowFx } from "./core/lowfx";
import { emit, on } from "./core/bus";
import { client } from "./core/api";
import ReaderPanel from "./Reader";
import { pushToast } from "./ui/toast";
import { useWeekRank } from "./hooks/useWeekRank";
import { useCategoryFeed } from "./hooks/useCategoryFeed";
import { useSearchFeed } from "./hooks/useSearchFeed";
import SearchFeed from "./pages/SearchFeed";
import AlbumDetailPage from "./pages/AlbumDetail";
import HomeFeed from "./pages/HomeFeed";
import { SkeletonGrid } from "./ui/SkeletonGrid";
import PullToRefresh from "./ui/PullToRefresh";
import { useHomeFeed } from "./hooks/useHomeFeed";
import { useAlbumDetail } from "./hooks/useAlbumDetail";
import { useLoggedIn } from "./hooks/useLoggedIn";
import CategoryFeed from "./pages/CategoryFeed";
import WeekRank from "./pages/WeekRank";
import { albumCoverUrl, clearCoverTransitionName, pulseCardLanding } from "./ui/AlbumCard";
import { coverScreenAt, coverScreenNow, curtainSupported, dropCurtain, revealScreen } from "./core/curtain";
import { prefersReducedMotion } from "./core/spring";
import { SearchResultPage } from "./ui/SearchResultPage";
import type { SRKind } from "./ui/SearchResultPage";
import { KIND_META } from "./ui/SearchResultPage";
import { announceStartupReady, gatePassed } from "./core/startup";
import { takePrewarmedRecommend } from "./core/prewarm";
import { bookIdOf } from "./core/series";
import { hasOpenSheet } from "./core/uiLocks";
import { useBodyScrollLock } from "./hooks/useBodyScrollLock";
import { bookMetaFromDetail, chapterLabel } from "./core/offlineMeta";
import type { AlbumDetail, AlbumSummary } from "./core/types";
import { isSearch, lastDetail, patchScreen, popScreen, pushScreen, topScreen } from "./core/navStack";
import type { Screen, SearchScreen } from "./core/navStack";
import { DNS_HINT } from "./core/platform";

type Mode = "home" | "detail" | "reader" | "week";

/** 搜索层退场动画时长：与 --t-page 一致（弹栈后要留它挂一拍才能播完"向右滑出"） */
const SR_EXIT_MS = 340;

interface ContentViewProps { initialAction?: string }

export default function ContentView({ initialAction = "" }: ContentViewProps = {}) {
  const pageMode = initialAction === "categories" ? "categories" : initialAction === "search" ? "search" : "home";
  const [mode, setMode] = useState<Mode>("home");
  /**
   * 详情层退场中：给**同一个**详情浮层挂 `.out`（右移滑出），播完才卸载并清详情数据。
   *
   * 与上一版的区别：上一版在返回时「另起一份详情组件塞进浮层」，于是同一次提交里要
   * 重新挂载整屏列表 + 完整第二份详情页，动画窗口（290ms 墙钟）被这次挂载吃光 → 真机表现为
   * 「没有动画的硬切」。现在列表常驻、详情浮层也一直挂着，退场只是给已在屏上的元素加一个 class，
   * 没有任何挂载成本，动画起点与点击时刻对齐。
   */
  const [detailLeaving, setDetailLeaving] = useState(false);
  /** 详情层入场动画（仅在这次导航**不会**走 View Transitions 时置位，见 openDetail） */
  const [detailEnter, setDetailEnter] = useState(false);
  const detailLayerRef = useRef<HTMLDivElement | null>(null);
  const detailLeavingRef = useRef(false);
  detailLeavingRef.current = detailLeaving;
  /** ref 回调必须稳定：否则每次渲染 React 都会先解绑再绑定，滚动容器会瞬间丢失 */
  const setDetailLayerRef = useCallback((el: HTMLDivElement | null) => {
    detailLayerRef.current = el;
    bindDetailScroller(el);
  }, []);
  // ---- 页面栈（导航的唯一真相）----
  // 详情层与搜索层放进同一个栈，栈顶 = 当前屏幕，返回 = 弹一层：
  //   列表 → 详情A → 搜索X → 详情B → 搜索Y
  //   返回：       A  ←  X  ←  B  ←  Y        （每弹一层正好是链路上的前一屏）
  // 因为"返回该回哪里"由栈本身回答，这里不再需要 detailFrom / srParent / srOpen 这些互相牵制的状态
  // （上一版就是因为它们会不一致，导致真机"回错页面、搜索页内容串了"）。
  // 纯函数与不变量见 core/navStack.ts（有单元测试守着那条返回链）。
  const [screens, setScreens] = useState<Screen[]>([]);
  /** 正在退场的搜索层：弹栈后还要挂一拍，才能播完"向右滑出"的退出动画 */
  const [leaving, setLeaving] = useState<SearchScreen | null>(null);
  /** 这次露出的方向：push=新层从右拉入 / pop=被露出的层从左归位（进入动效的反方向） */
  const [srNavDir, setSrNavDir] = useState<"push" | "pop">("push");
  /**
   * 「这次要让哪一层搜索层**直接到位**」：从压在其上的详情返回时置为该层 id。
   * 只在紧接着的那一次 open 生效，随后自动清掉（见下方 effect），
   * 否则同一层下次被真正推入时也会被吞掉入场动画。
   */
  const [srInstantId, setSrInstantId] = useState(0);
  useEffect(() => {
    if (!srInstantId) return;
    const t = window.setTimeout(() => setSrInstantId(0), 300);
    return () => window.clearTimeout(t);
  }, [srInstantId]);
  const navIdRef = useRef(0);
  const leavingTimerRef = useRef(0);
  /**
   * 连点保护：一次进入动画只有 ~320ms，没播完就再点一下会「连着压两层」——
   * 在搜索层的结果里连点两张卡片会压两层详情层，返回时先退回上一部漫画（真机"点多了还错乱"）。
   * 从列表进入是整栈替换（幂等），不需要锁；只有「压栈」类导航用这个短锁。
   */
  const navLockRef = useRef(0);
  /**
   * 活着的层 id 集合，**在派发时就同步维护**（不是渲染期镜像）。
   * 异步回包只认它：搜索层刚压入、React 还没重渲时，它的 id 已经在里面了，
   * 因此"命中缓存的秒回包"不会被误判成过期丢掉（上一版正是这里出问题 → 空骨架/内容串了）。
   */
  const liveIdsRef = useRef<Set<number>>(new Set());
  /** 最新栈的只读镜像：只用于事件处理器里"读当前栈" */
  const screensRef = useRef<Screen[]>([]);
  screensRef.current = screens;
  const top = topScreen(screens);
  /** 顶层是搜索层 → 覆盖层开着（详情页被压在背后） */
  const srOpen = isSearch(top);
  const openSearchId = srOpen ? top.id : 0;
  /** 当前该渲染的那一屏详情（栈里最靠上的详情层） */
  const shownDetail = lastDetail(screens);
  // 详情页数据与动作：详情/评论/收藏/购买/切章/阅读器数据
  const album = useAlbumDetail({
    // 栈里那层详情的快照一并刷新（避免返回时拿到旧数据）
    onDetailChanged: (next) => {
      if (!next) return;
      // 详情切章/阅读器落话都会改变 detail.id（合法变化）；按 id 匹配永远 miss，
      // 返回时 syncDetailTo 会把详情静默打回旧章。改为无条件 patch 最靠上的详情层
      //（2026-12-12 审查）。
      setScreens((s) => {
        // 从栈顶往下找第一个详情层
        for (let i = s.length - 1; i >= 0; i--) {
          if (s[i].k === "detail") return patchScreen(s, s[i].id, { snap: next });
        }
        return s;
      });
    },
    // 阅读数据取不到 → 退回详情（只在"读者还停在详情/阅读器"时退；已经回列表就别拽回来）
    onReadFail: () => {
      if (modeRef.current === "reader" || modeRef.current === "detail") setMode("detail");
    }
  });
  // 列表已有内容、只是刷新/分页失败时的提示：只 toast，不把整屏顶成错误态
  const staleFail = useCallback((msg: string) => pushToast(msg, "err"), []);
  const cat = useCategoryFeed(staleFail);
  // 首页内容流：列表/分页/错误都在 hook 内；onListShown 负责「是否切回 home」的编排
  const home = useHomeFeed({
    onListShown: () => {
      // 用户已主动进入详情/阅读器时，不把首页预取结果打回 home
      // （修复：从设置页收藏/足迹点进详情，被冷启动测速后的 showList 抢回首页）
      if (modeRef.current === "detail" || modeRef.current === "reader") return;
      setMode("home");
    },
    onRandomFail: () => pushToast("内容加载失败，建议先配 DNS，配置后删除后台重进生效", "err", "goto-dns"),
    onStaleFail: staleFail
  });
  const week = useWeekRank(staleFail);
  // 搜索纯数字 JM 号时服务端返回 redirect_aid → 直接打开详情页
  const search = useSearchFeed((aid) => { void openDetail({ id: aid } as AlbumSummary); }, staleFail);
  // 同步 mode 的 ref：异步回调里判断用户是否已主动进入详情/阅读器（防止首页预取把页面打回 home）
  const modeRef = useRef<Mode>("home");
  useEffect(() => { modeRef.current = mode; }, [mode]);

  useEffect(() => {
    emit("jm:immersive", mode === "reader");
  }, [mode]);

  // 搜索页在前台时锁住底层详情页的滚动（搜索页自带滚动容器）
  useBodyScrollLock(srOpen);
  // 详情浮层在前台时锁住底层列表：浮层自带滚动容器，老内核没有 overscroll-behavior，
  // 滚到头会把背后的列表一起带着滚（列表位置就是"返回后停在哪"，必须钉死）。
  // 退场途中也保持锁：动画播完前列表不该被拖动。
  useBodyScrollLock(mode === "detail" || detailLeaving);
  // 兜底：把"活层 id 集合"对齐到已提交的栈（真正的时效性靠派发时的 markLive，
  // 这里只负责兜住冷启动 / 直接 setScreens 这类没走 markLive 的路径）
  useEffect(() => {
    liveIdsRef.current = new Set(screens.map((s) => s.id));
  }, [screens]);

  // setting/图床配置迟到时刷新封面（例如测速兜底后才拿到 img_host）
  const [settingTick, setSettingTick] = useState(0);
  useEffect(() => {
    const h = () => setSettingTick((t) => t + 1);
    return on("jm:setting", h);
  }, []);

  // 首页分段：推荐（随机推荐接口）/ 最新 / 每周必看
  const [homeFeed, setHomeFeed] = useState<"random" | "latest" | "weekly">("random");
  function pickHomeFeed(key: string) {
    if (key === "weekly") {
      // 就地渲染周榜：只切分段，不切 tab。
      // 以前这里走 gotoPage("ranking") → App 收到 jm:goto 会 setTab("categories")，
      // 于是"点每周必看"实际是把用户甩到分类页，周榜只是顺带渲染在那儿。
      setHomeFeed("weekly");
      if (!week.payload) void week.open(); // 已有数据就直接复用，不重复拉
      return;
    }
    const next = key === "latest" ? "latest" : "random";
    setHomeFeed(next);
    if (next === "latest") void home.loadLatest();
    else void home.loadRandom();
  }

  // 离开详情页的序号：每次离开详情/周榜递增，进入详情页时同步递增
  // 用于在离开后拦截仍在运行的 getAlbum/getAlbumComments 回调
  const commentReqIdRef = useRef(0);

  /**
   * 列表位置的短时抑制窗口：导航本身会引起程序化滚动（`scrollTo(0,0)`），
   * 那些 scroll 事件不能当成"用户把列表拖到了顶部"记下来。
   */
  const scrollSaveSuppressUntilRef = useRef(0);

  /**
   * 保存待恢复的滚动位置。**只存在内存里（临时）**：列表位置是"这一趟浏览的上下文"，
   * 不是长期数据 —— 退出应用重进首页就该回到顶部，所以不落 localStorage/sessionStorage。
   *
   * 存在 `core/listScroll` 的模块级 Map 里而不是组件 ref：App 按 tab 条件渲染 ContentView，
   * 切 tab 就卸载重建，ref 会随卸载归零（真机"部分列表回来在顶部"就是这个原因，见 listScroll.ts）。
   */
  function saveScrollTarget(y: number) {
    // 紧跟着的那次程序化滚动（详情页/切 tab 都要回顶）不该覆盖刚记下的真实位置
    scrollSaveSuppressUntilRef.current = Date.now() + 500;
    rememberListY(pageMode, y);
  }

  /** 列表可见时持续记录位置：任何时刻卸载（切 tab）都能接上，不依赖"离开前的那一次调用" */
  useEffect(() => {
    if (mode !== "home") return; // 详情/阅读器/周榜的滚动不是列表位置，别污染
    let raf = 0;
    const onScroll = () => {
      if (Date.now() < scrollSaveSuppressUntilRef.current) return;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        rememberListY(pageMode, window.scrollY);
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [mode, pageMode]);

  // 页数记忆（与像素位置同一把锁）：切 tab 重挂载后列表只回第一页，光有像素位置滚不到——
  // 恢复前要先把页数补齐到离开时那一页（见下方 useRestoreListScroll 的 onNeedMore）。
  // 详情往返不卸载 ContentView、feed 状态还在，这条是无操作；切 tab/冷启动重挂载才生效。
  // ⚠️ 挂载首帧的 page 初值都是 1：必须跳过，否则会把存好的页数冲成 1，恢复时
  // recallListPage 拿到 1、onNeedMore 永不补页（2026-12-12 审查）。
  const homePageMountedRef = useRef(false);
  const catPageMountedRef = useRef(false);
  const searchPageMountedRef = useRef(false);
  useEffect(() => {
    if (!homePageMountedRef.current) { homePageMountedRef.current = true; return; }
    rememberListPage("home", home.page);
  }, [home.page]);
  useEffect(() => {
    if (!catPageMountedRef.current) { catPageMountedRef.current = true; return; }
    rememberListPage("categories", cat.page);
  }, [cat.page]);
  useEffect(() => {
    if (!searchPageMountedRef.current) { searchPageMountedRef.current = true; return; }
    rememberListPage("search", search.page);
  }, [search.page]);

  /**
   * mode 回到 home 时恢复列表位置。
   *
   * 不能"滚一次就完事"：列表这时是重新挂载的，首帧文档高度往往还不够（卡片/分页还没出），
   * `scrollTo` 会被截断；原实现只补到 400ms，真机慢一点就三次全落空 → 停在顶部。
   * 现在的策略见 hooks/useRestoreListScroll（等高度够了再滚 + 守 8s + 用户一动手就放弃）。
   */
  useRestoreListScroll(mode === "home", pageMode, {
    onNeedMore: () => {
      // 高度不够 = 还没补载到离开时那一页：触发当前列表的下一页（各 feed 自带 busy/hasMore 守卫）。
      // 已到记忆页数、没有下一页、或正在加载时返回 false，恢复逻辑继续等高度（8s 窗口耗尽放弃）。
      const feed = pageMode === "categories" ? cat : pageMode === "search" ? search : home;
      if (!feed.hasMore || feed.busy || feed.page >= recallListPage(pageMode)) return false;
      feed.loadMore();
      return true;
    },
  });

  /**
   * 切 tab / 离开列表之前，外壳会先发这个事件（App 的 navTo / 返回键 / 收藏浮层）。
   * 必须在它随后那次 `scrollTo(0,0)` **之前**把真实位置记下来 —— 否则等 scroll 事件到达时
   * 读到的已经是 0（"回到列表顶部"的另一半原因）。
   */
  useEffect(() => {
    return on("jm:saveListPos", () => {
      if (modeRef.current === "home") saveScrollTarget(window.scrollY);
    });
  }, []);

  /**
   * 标签胶囊 → 搜索层的「生长原点」：id 是那一层的 screen id，rect 是胶囊当时的屏幕矩形。
   * 只有点标签进来的那一层有；作者/登场人物、分类页热词等入口没有原点，仍走原来的从右滑入。
   */
  const srOriginRef = useRef<{ id: number; rect: { x: number; y: number; w: number; h: number } } | null>(null);

  /** 清空整条页面栈（离开详情页 / 回首页 / 切到别的 tab 时调用） */
  function clearNav() {
    markLive([]);
    if (leavingTimerRef.current) { window.clearTimeout(leavingTimerRef.current); leavingTimerRef.current = 0; }
    setLeaving(null);
    setScreens([]);
  }

  /** 熄灯这套动效能不能跑：要在真实 DOM 上、非低配、且没开「减少动态效果」 */
  function canCurtain(): boolean {
    return curtainSupported() && !isLowFx() && !prefersReducedMotion();
  }

  /**
   * 揭幕时机（v3.20）：**等换屏后的那棵树真正提交**再揭开，而不是数固定的帧数。
   *
   * 下面那个依赖 `mode` 的 effect 天然晚于子组件挂载 —— 慢设备上阅读器要 300ms 才画出来，
   * 固定等两帧会在半成品上揭幕（先黑、再闪一下骨架）；用提交信号则是「画好了才开灯」，
   * 快设备上也不会白等。
   */
  const revealPendingRef = useRef(false);
  const revealTimerRef = useRef(0);
  /**
   * 一次「熄灯换屏」正在途中（包含 200ms 扩圈与 160ms 揭幕）。
   * 期间忽略重复的进出请求 —— 否则第二下会把已经黑掉的幕布重置成 scale(0)，
   * 等于在换屏途中把阅读器闪一下（真机上表现为「黑一下又回来」）。
   */
  const curtainSwappingRef = useRef(false);
  /** 标记「这次换屏后要揭幕」，并挂一个 1.2s 兜底：换屏没成功也绝不留黑屏 */
  function armReveal(): void {
    if (revealPendingRef.current) return; // 已经在等揭幕：别重置兜底计时（连点返回时会被调两次）
    revealPendingRef.current = true;
    if (revealTimerRef.current) window.clearTimeout(revealTimerRef.current);
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = 0;
      if (!revealPendingRef.current) return;
      revealPendingRef.current = false;
      curtainSwappingRef.current = false;
      void revealScreen(120);
    }, 1200);
  }
  useEffect(() => {
    if (!revealPendingRef.current) return;
    revealPendingRef.current = false;
    curtainSwappingRef.current = false;
    if (revealTimerRef.current) { window.clearTimeout(revealTimerRef.current); revealTimerRef.current = 0; }
    // 一帧：让刚提交的那棵树画出首帧，再淡出幕布（同一帧里揭幕会露出半成品）
    requestAnimationFrame(() => { void revealScreen(160); });
  }, [mode]);

  /**
   * 进阅读器：从点击点「熄灯」——黑圆扩满屏幕后才换屏，然后在黑底上揭幕露出骨架。
   *
   * 为什么值得：阅读器是黑底场景，「关灯」是它的物理隐喻（见 core/curtain 的文件头）。
   * 低配 / 减少动态效果 / 环境不支持时直接切屏，行为与改造前逐字一致。
   */
  function enterReader(pt?: { x: number; y: number }) {
    if (curtainSwappingRef.current) return; // 熄灯途中再点：忽略（见 curtainSwappingRef）
    // startRead 返回 false = 详情明确「付费未购」（已弹提示）：不要切到阅读器，否则先闪一下空阅读器
    if (!album.startRead()) return;
    if (!canCurtain()) { setMode("reader"); return; }
    curtainSwappingRef.current = true;
    const vw = window.innerWidth || 360;
    const vh = window.innerHeight || 640;
    const x = pt ? Math.min(Math.max(pt.x, 0), vw) : vw / 2;
    const y = pt ? Math.min(Math.max(pt.y, 0), vh) : vh * 0.62;
    // 200ms 盖满：比 220 短一拍，总感知时长（盖满 + 一帧 + 160ms 揭幕）压在 0.4s 内
    void coverScreenAt(x, y, 200).then(() => {
      // 等待期间用户可能已经返回/切走：别把阅读器硬塞进来
      if (modeRef.current !== "detail") { curtainSwappingRef.current = false; void revealScreen(120); return; }
      armReveal();
      setMode("reader");
    });
  }

  function exitReaderToDetail() {
    if (curtainSwappingRef.current) return; // 熄灯途中再按返回：忽略
    const back = () => {
      album.setRead(null);
      setMode("detail");
      // 阅读器滚动很长：回到详情需先回到页面顶部（进度已由阅读器自行保存，不影响）
      // ⚠️ 详情是独立浮层，滚的是它自己的容器（core/detailScroll），不是 window
      requestAnimationFrame(() => setDetailScrollY(0));
    };
    if (!canCurtain()) { back(); return; }
    curtainSwappingRef.current = true;
    // 「灯亮」：阅读器本来就是黑的，先**瞬间**压黑（看不出跳变），切回详情后再把黑幕淡掉 ——
    // 纸色从黑里显影出来，是进场「熄灯」的严格倒放。揭幕同样等详情树提交。
    coverScreenNow();
    armReveal();
    back();
  }

  // 组件卸载兜底：别把一块黑留在屏上（进场途中切 tab / 报错重置都走这里）
  useEffect(() => () => {
    if (revealTimerRef.current) { window.clearTimeout(revealTimerRef.current); revealTimerRef.current = 0; }
    dropCurtain();
  }, []);

  /**
   * 摘掉**详情浮层侧**的共享元素命名（封面 jm-cover / 标题 jm-title）。
   *
   * 为什么每次压栈前都要摘：搜索层压在详情上时，旧详情仍然挂载 —— 它那份命名会和
   * 被点卡片刚挂上的新命名**重名**，浏览器看到同名元素就跳过整段 View Transition（硬切），
   * 连推拉和顶栏都不动。返回列表时也要摘，理由相同（列表常驻）。
   */
  function clearDetailTransitionNames(): void {
    const layer = detailLayerRef.current;
    if (!layer) return;
    try {
      layer.querySelectorAll<HTMLElement>(".d-cover, .d-title").forEach((el) => el.style.setProperty("view-transition-name", ""));
    } catch { /* ignore */ }
  }

  /** 复制 JM 号（详情页按钮） */
  function copyJmId() {
    if (!album.detail) return;
    navigator.clipboard.writeText(String(album.detail.id));
    pushToast("JM号已复制", "ok");
  }

  /** 用「接下来还在栈里的层」重建活层 id 集合（派发时同步调用；异步回包守卫只认它） */
  function markLive(st: Screen[]) {
    liveIdsRef.current = new Set(st.map((s) => s.id));
  }

  /** 连点保护：距上次「压栈类导航」不足 350ms 就忽略这一下（见 navLockRef 的说明） */
  function tapLocked(): boolean {
    const now = Date.now();
    if (now - navLockRef.current < 350) return true;
    navLockRef.current = now;
    return false;
  }

  /**
   * 把详情页同步到栈里「最靠上的详情层」：内容 + 评论 + 滚动位置。
   * 只有真的换了一部才动（同一部不重复拉评论），避免返回时出现"内容串了"。
   */
  function syncDetailTo(st: Screen[]) {
    const d = lastDetail(st);
    if (!d) return;
    const cur = album.detail;
    if (cur && String(cur.id) === String(d.snap.id)) return;
    const reqId = ++commentReqIdRef.current;
    album.set(d.snap);
    album.setComments(null);
    client.getAlbumComments(d.snap.id, 1)
      .then((c) => { if (commentReqIdRef.current === reqId) album.setComments(c); })
      .catch(() => { /* 评论拉取失败不影响详情页 */ });
    const y = d.scroll;
    // 详情层一直挂载（只是换了一屏数据），它的滚动容器可以直接摆位；
    // 真正的兜底是下面那个 useLayoutEffect（按屏 id 摆位，赶在绘制之前）
    requestAnimationFrame(() => setDetailScrollY(y));
  }

  /**
   * 返回「已记回当前详情层滚动位置」的栈。
   * 必须和随后的压栈合成**一次** setScreens：分两次派发时后一次是整数组覆盖，前一次的记录会被丢掉。
   */
  function withDetailScrollSaved(st: Screen[]): Screen[] {
    if (modeRef.current !== "detail") return st;
    const cur = lastDetail(st);
    if (!cur) return st;
    // ⚠️ 详情页是独立滚动浮层：读 window.scrollY 拿到的是背后列表的位置
    const y = detailScrollY();
    return y === cur.scroll ? st : patchScreen(st, cur.id, { scroll: y });
  }

  /**
   * 返回：弹掉栈顶一层 —— 全应用唯一的"后退"入口（返回键、详情页返回、搜索页返回都走它）。
   *   · 弹掉详情层 → 露出下层（搜索层或列表）；
   *   · 弹掉搜索层 → 它向右滑出（留一拍播完动画），露出它背后的详情层。
   * 露出搜索层时方向置 pop：让它从左归位，是"进入"的反方向，而不是再"从右拉入"一次。
   */
  function goBack() {
    const st = screensRef.current;
    if (!st.length) return;
    const { rest, popped } = popScreen(st);
    if (!popped) return;

    if (popped.k === "search") {
      if (leavingTimerRef.current) window.clearTimeout(leavingTimerRef.current);
      setLeaving(popped); // 挂一拍，播完"向右滑出"
      leavingTimerRef.current = window.setTimeout(() => { setLeaving(null); leavingTimerRef.current = 0; }, SR_EXIT_MS);
      setSrNavDir("push");
    } else {
      setSrNavDir("pop");
      /**
       * 🚨 从「压在搜索层上面的详情」返回：搜索层必须**原地出现**。
       * 原来只靠 open 从 false 翻回 true，于是 SearchResultPage 会重播一次入场过渡
       * （而且方向是 pop = 从左滑入）—— 详情正在向右退场的同一时刻，
       * 用户看到二级列表又滑过来盖了一次一级列表。这里把该层标记为 instant。
       */
      const nextTop = rest.length ? rest[rest.length - 1] : null;
      if (nextTop && nextTop.k === "search") setSrInstantId(nextTop.id);
    }

    markLive(rest);
    setScreens(rest);

    if (rest.length === 0) {
      // 栈空 = 回到底层列表
      if (lastDetail(st) || modeRef.current === "detail") {
        // 之前展示的是详情 → 详情浮层右移滑出，列表在它下面**原样不动**。
        //
        // 手动退场（不走 View Transitions）：详情与列表都常驻，没有"重新挂载 + 滚动恢复"，
        // 也就没有任何一帧会出现"列表在顶部再跳回原位"；退场只是给已在屏上的浮层加一个 class，
        // 动画起点与点击时刻对齐，不受挂载耗时影响。
        const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        // 退场前把两侧的 jm-cover 命名都摘掉：列表常驻之后，卡片与详情头图会同时存在，
        // 退场途中用户再点一张卡片（列表可点）会让下一次 push 的 VT 判定重名而整段跳过。
        clearCoverTransitionName();
        clearDetailTransitionNames();
        /**
         * 详情滑出收尾（.detail-layer.out 的 transform 是 --t-nav 280ms）后，
         * 让被点的那张卡片「接住」封面：一次性 1.5% 收拢（见 AlbumCard.pulseCardLanding）。
         * 低配 / reduce 不做 —— 那两种情况下详情是瞬切的，没有「飞回来」可接。
         */
        if (!isLowFx() && !reduceMotion) {
          const landId = lastDetail(st)?.snap.id;
          if (landId != null) window.setTimeout(() => { try { pulseCardLanding(landId); } catch { /* ignore */ } }, 300);
        }
        if (isLowFx() || reduceMotion) {
          album.set(null);
          album.leave(); // 作废仍在执行的详情请求（防止回包干扰滚动恢复）
          setDetailEnter(false);
          setMode("home");
        } else {
          album.leave(); // 作废在途详情请求；数据先不 null，浮层还要播完退场
          // 入场动画还没播完就返回：先摘掉 .enter，否则 keyframes 的 fill 会一直按住 transform，
          // 退场的 transition 抢不到这个属性
          setDetailEnter(false);
          setDetailLeaving(true); // 浮层挂 .out → transform 滑出；收尾见 finishDetailExit
          setMode("home");
        }
        setSrNavDir("push");
      } else {
        // 底层本来就是列表（分类页/搜索 tab 点标签打开搜索层的场景）：只让搜索层自己滑出，不叠加整屏转场
        setMode("home");
      }
      return;
    }
    syncDetailTo(rest);
  }

  /**
   * 详情页作者/标签 → 压入一层只读搜索结果页（压在当前详情之上）。
   * `origin` = 被点标签胶囊的屏幕矩形：搜索层从它「生长」出来（关掉时缩回同一处）。
   */
  function openSpecialSearch(kind: SRKind, text: string, origin?: { x: number; y: number; w: number; h: number }) {
    const q = text.trim();
    if (!q) return;
    if (tapLocked()) return; // 连点同一处标签不重复压层
    const id = ++navIdRef.current;
    const scr: SearchScreen = {
      k: "search", id, srKind: kind, text: q,
      items: [], page: 1, hasMore: false, busy: true, error: ""
    };
    const next = pushScreen(withDetailScrollSaved(screensRef.current), scr);
    markLive(next); // 先登记 id 再发请求：命中缓存的秒回包不会被误判成过期
    // 只有点标签（带原点）才有「生长」入场；其余入口按老路从右滑入
    srOriginRef.current = origin ? { id, rect: origin } : null;
    setScreens(next);
    setSrNavDir("push");
    void loadSrPage(id, q, kind, 1);
  }

  /**
   * 回填某一层搜索结果。守卫用 liveIdsRef（**派发时**登记，不依赖渲染时机）：
   * 该层已被弹掉/被深度裁掉 → 回包丢弃，绝不串到别的层。
   */
  async function loadSrPage(id: number, q: string, kind: SRKind, p: number) {
    if (!client.apiBase) {
      try { await client.init(); } catch { /* 静默：详情页摘要仍可看 */ }
    }
    if (!liveIdsRef.current.has(id)) return;
    try {
      const r = await client.search(q, p, 0, KIND_META[kind].searchType);
      if (!liveIdsRef.current.has(id)) return;
      const content = r.content || [];
      const total = Number(r.total || 0);
      setScreens((s) => {
        const cur = s.find((x) => x.id === id);
        if (!cur || cur.k !== "search") return s;
        const items = p > 1 ? [...cur.items, ...content] : content;
        // content 为空即到底：避免服务端重复返回同一页时无限滚动打转
        const hasMore = content.length > 0 && items.length < total;
        return patchScreen(s, id, { items, page: p, hasMore, busy: false, error: "" });
      });
    } catch (err) {
      if (!liveIdsRef.current.has(id)) return;
      const msg = String(err).slice(0, 140);
      setScreens((s) => patchScreen(s, id, { busy: false, error: msg }));
    }
  }

  /** 某一层滚到底：续它自己的下一页 */
  function loadMoreSr(id: number) {
    const cur = screensRef.current.find((s) => s.id === id);
    if (!cur || cur.k !== "search" || cur.busy || !cur.hasMore) return;
    setScreens((s) => patchScreen(s, id, { busy: true }));
    void loadSrPage(id, cur.text, cur.srKind, cur.page + 1);
  }

  // 返回键处理器要"只注册一次"，因此它的三个动作走 ref 镜像（见下方注释）
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  const exitReaderRef = useRef(exitReaderToDetail);
  exitReaderRef.current = exitReaderToDetail;
  const weekRef = useRef(week);
  weekRef.current = week;

  /**
   * 返回键：**只注册一次**（依赖为空）。
   * 本文件开头那段注释写明 `jm:back` 是按监听器注册顺序派发的，一旦因依赖变化重注册，顺序就会乱
   * （真机踩过：父级先消费 → 直接退出阅读器）。上一版把栈塞进了依赖，等于每次压/弹层都重注册，
   * 正是"返回时回错页面"的来源之一。所以这里全部通过 ref 读最新状态。
   */
  useBackHandler(() => {
    // 阅读器内弹窗开着时不要消费返回键（由阅读器自己关弹窗）
    if (hasOpenSheet()) return false;
    const m = modeRef.current;
    if (m === "reader") {
      client.finishFastTrack();
      exitReaderRef.current();
    } else if (m === "week") {
      weekRef.current.reset();
      setMode("home");
    } else if (screensRef.current.length > 0) {
      goBackRef.current(); // 返回 = 弹一层，全应用唯一入口
    } else {
      // home 等其他模式不消费返回键，让 App.tsx 处理两次返回退出
      return false;
    }
  }, []);

  // 搜索 tab 挂载时：读搜索记录 + 拉热词（逻辑在 useSearchFeed 内）
  useEffect(() => {
    if (pageMode !== "search") return;
    void search.init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageMode]);

  /**
   * 事件订阅类 effect 必须「只注册一次」：`jm:back` 是按**监听器注册顺序**派发的，
   * 一旦因为依赖变化重新注册，顺序就会被打乱（真机踩过：父级先消费 → 直接退出阅读器）。
   * 但它们要用到 home / cat / album 这些「每次渲染都是新对象」的 hook 返回值，
   * 塞进依赖就等于每渲染重注册一次。用 ref 镜像最新的一份：
   * 既不重注册，也不会读到过期闭包（这也是本项目在 App.tsx 里已经用过的写法）。
   */
  const homeRef = useRef(home);
  homeRef.current = home;
  const catRef = useRef(cat);
  catRef.current = cat;
  const albumRef = useRef(album);
  albumRef.current = album;

  /** 详情层退场收尾：摘掉 .out，mode 仍是 home 才清详情数据（退场途中又进了新详情时不误清） */
  const finishDetailExit = useCallback(() => {
    setDetailLeaving(false);
    if (modeRef.current === "home") albumRef.current.set(null);
  }, []);

  /**
   * 退场收尾的兜底定时器。
   *
   * 从「.out 已提交」起算（不是从点击那一刻起算）：transitionend 在元素被 display:none、
   * 动画被打断、老内核事件不冒泡等情况下可能永远不来，必须有兜底；
   * 而 460ms 对 280ms 的动画留足了余量，正常路径上 transitionend 早就先到了。
   */
  useEffect(() => {
    if (!detailLeaving) return;
    const t = window.setTimeout(finishDetailExit, 460);
    return () => window.clearTimeout(t);
  }, [detailLeaving, finishDetailExit]);

  /** transitionend 只认浮层自己的 transform（子元素冒泡上来的不算） */
  const onDetailTransitionEnd = useCallback((e: TransitionEvent<HTMLDivElement>) => {
    if (!detailLeavingRef.current) return;
    if (e.target !== e.currentTarget) return;
    if (e.propertyName !== "transform") return;
    finishDetailExit();
  }, [finishDetailExit]);

  /** 无 VT 内核的入场动画播完：摘掉 .enter，之后的退场改由 transition 接管 */
  const onDetailAnimationEnd = useCallback((e: AnimationEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    setDetailEnter(false);
  }, []);

  /**
   * 详情层挂载 / 换屏后把滚动位置摆正。
   *
   * 必须用 layout effect：浮层在 mode 切到 detail 的那一次提交里才挂载，
   * 而 `window.scrollTo(0,0)` 那种写法在非 flushSync 路径下会赶在提交之前执行 →
   * 打到**列表**身上（列表位置被清零，返回后停在顶部）。
   * 这里在 DOM 就位之后、浏览器绘制之前写浮层自己的 scrollTop，任何时序都不会误伤列表。
   */
  useLayoutEffect(() => {
    if (mode !== "detail") return;
    const d = lastDetail(screensRef.current);
    setDetailScrollY(d ? d.scroll : 0);
  }, [mode, shownDetail?.id]);
  /** openDetail 定义在下方（const + useCallback），依赖数组里直接引用会撞上 TDZ，所以也走 ref */
  const openDetailRef = useRef<(a: AlbumSummary, from?: "list" | "search") => void>(() => { /* 挂载后立即被覆盖 */ });
  /** openWeek 是函数声明（会提升），可以直接镜像 */
  const openWeekRef = useRef(openWeek);
  openWeekRef.current = openWeek;

  useEffect(() => {
    const handler = (action: string) => {
      if (action === "categories") {
        // 分类页默认停留在“最新A漫”并自动加载一次列表（先确保 apiBase 就绪）
        (async () => {
          try {
            if (!client.apiBase) await client.init();
            await catRef.current.openCategories();
            await catRef.current.load("", "", 1, true, "");
          } catch { /* useCategoryFeed 内部已记录错误 */ }
        })();
      }
      if (action === "latest") { void homeRef.current.loadLatest(); }
      if (action === "ranking") { openWeekRef.current(); }
      if (action === "search") {
        setMode("home");
        window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
        setTimeout(() => document.querySelector<HTMLInputElement>(".searchbar input")?.focus(), 120);
      }
    };
    return on("jm:nav", handler);
  }, []);

  /**
   * 底栏「首页」在**有层的时候**只做一件事：退回首页列表（不刷新、不回顶）。
   *
   * 以前 App 的 goHome 无条件 `scrollTo(0,0)` + `jm:refreshHome`，于是"在详情页点底栏首页"
   * 的结果是：列表被换成一批新的随机推荐、并且停在顶部 —— 看起来和"位置丢失"一模一样。
   * 位置恢复（core/listScroll）已经记着真实位置，这里只要别去动它。
   */
  useEffect(() => {
    if (pageMode !== "home") return;
    return on("jm:exitToHome", (st) => {
      const layered = modeRef.current === "reader" || modeRef.current === "detail" || screensRef.current.length > 0;
      if (!layered) return; // 真在列表页：交给外壳走"刷新 + 回顶"那条老路
      st.handled = true;
      albumRef.current.setRead(null);
      albumRef.current.set(null);
      clearNav();
      albumRef.current.setComments(null);
      setMode("home");
    });
  }, [pageMode]);

  useEffect(() => {
    if (pageMode !== "home") return;
    const handler = () => {
      // 底部“首页”再次点击：从详情/阅读退回列表并刷新首页推荐
      albumRef.current.setRead(null);
      albumRef.current.set(null);
      clearNav();
      albumRef.current.setComments(null);
      // 列表内容马上换成一批新的随机推荐：旧位置没有意义，而且 setMode("home") 会触发恢复，
      // 不清掉会把刚刷新的列表又拽回旧位置（见 core/listScroll）
      forgetListY("home");
      scrollSaveSuppressUntilRef.current = Date.now() + 500;
      setMode("home");
      window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
      void homeRef.current.loadRandom();
    };
    return on("jm:refreshHome", handler);
  }, [pageMode]);

  useEffect(() => {
    return on("jm:openAid", (raw) => {
      const aid = String(raw || "");
      if (!aid || pageMode !== "home") return;
      openDetailRef.current({ id: aid } as AlbumSummary);
    });
  }, [pageMode]);

  /**
   * 退出详情页时通知外壳（把先前被详情盖住的收藏/足迹浮层揭开，回到原列表）。
   * 用 mode 的迁移判定，比在每个退出口各插一句可靠：
   *   · 详情 → 读者：不算（用户还在看，浮层继续藏着）
   *   · 读者 → 详情：不算（回到详情页，浮层继续藏着）
   *   · 详情 → home 等：才算真正退出
   * 本 effect 只 emit、不订阅，不受「jm:back 按注册顺序派发」那条约束影响。
   */
  const prevModeRef = useRef<Mode>(mode);
  useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = mode;
    if (prev === "detail" && mode !== "detail" && mode !== "reader") emit("jm:detailClosed");
  }, [mode]);

  useEffect(() => {
    let alive = true;
    (async () => {
      /**
       * 「启动阶段结束」这个信号必须在**每条出口**上都发一次。
       * `App.confirmGate` 在等 `startupReady`，只要漏发，18+ 确认按钮就要转满 35 秒的
       * 兜底超时才放行 —— 表现为「点了确认一直转圈」，且不报错。
       *
       * 原来只在 `pageMode === "home" && !aid` 这一条路径里发，于是两条出口永远漏发：
       *   · 深链冷启动 `?aid=xxx`（直接进详情）；
       *   · 分类 / 搜索 tab 的冷启动（各自提前 return 或走别的分支）。
       *
       * 这里的 finally 只兜住其余出口：`announceStartupReady` 内部只 resolve 一次，
       * 重复调用是空操作，所以正常路径上那次**提前发**（首屏不必等推荐接口）仍然生效。
       */
      let speedOk = true; // 没测过就当没问题，避免深链/分类/搜索路径误报「线路失败」
      try {
        // 18+ 门放行后才开始网络启动（点击确认后由 App 放行），避免后台提前跑完造成“秒进”
        await gatePassed;
        if (!client.apiBase) await client.init();
        if (initialAction === "categories") {
          try { await client.getSetting(); } catch { /* 不阻塞分类加载 */ }
          await catRef.current.openCategories();
          return;
        }
        if (initialAction === "search") {
          setMode("home");
          if (!client.setting) client.getSetting().catch(() => { /* ignore */ });
          setTimeout(() => document.querySelector<HTMLInputElement>(".searchbar input")?.focus(), 120);
        }
        const aid = new URLSearchParams(window.location.search).get("aid");
        if (pageMode === "home" && !aid) {
          /**
           * 🔻 v3.13 修的是「切到首页一片空白」：这一整段**不点亮骨架屏**。
           *
           * 骨架的判据是 `busy && items.length === 0`（`ui/blocks/AlbumFeed`），而首页有两条加载路径：
           *   · `home.loadRandom/loadLatest` —— 它们自己会 `setBusy(true)`（那条路径一直是对的）；
           *   · **这一段启动流程** —— 直接调 `client.getRandomRecommend()`，过去没有任何东西
           *     告诉列表"正在请求"，于是"空列表 + busy=false" = 骨架不画、网格也空 = **整片空白**。
           * 用户实测的两个入口正是本条：从分类页切回首页、以及过完 18+ 门刚进首页。
           *
           * 熄灭放在最外层那个 `finally` 里（见该 effect 末尾）——那里本来就是"每条出口都要走一次"
           * 的地方，`endExternal()` 幂等，比在分支里再套一层 try/finally 少一层缩进。
           */
          homeRef.current.beginExternal();
          // 每次冷启动都自动选优（18+ 确认页期间后台完成）
          // 启动顺序（实测结论）：
          //  1) 先恢复记忆里的最优（一次本地读 + 一次正文图探测），远快于完整测速；
          //  2) 记忆不可用时**不再阻塞首屏**等完整测速 —— 那是 15 次业务请求 + N 次图床探测，
          //     弱网下要好几秒。先用 setting 给的默认图床把首屏画出来，测速在后台跑完再静默换源
          //     （换源后 getSetting 会发 jm:setting，列表按新图床重新出封面）。
          //  3) 记忆可用时也在后台纠正一次（线路会随时段劣化）。
          speedOk = false;
          try { speedOk = await client.restoreBestSelection(); } catch { speedOk = false; }
          if (!speedOk) {
            if (!client.setting) {
              try { await client.getSetting(); } catch { /* 尽力而为：封面图床域名 */ }
            }
            speedOk = Boolean(client.setting);
            window.setTimeout(() => { void client.autoSelectBest().catch(() => false); }, 800);
            // 老设备/弱网冷启动第一次常常全超时：10 秒后再试一次
            window.setTimeout(() => { void client.autoSelectBest().catch(() => false); }, 10000);
          } else {
            // 记忆可用：后台刷新一次，换到更快的线路/图源（同样由 jm:setting 驱动封面刷新）
            window.setTimeout(() => { void client.autoSelectBest().catch(() => false); }, 1500);
          }
          // 兜底：setting 仍未就绪时补一次（封面图床域名）
          if (!client.setting) {
            try { await client.getSetting(); } catch { /* 尽力而为 */ }
          }
          // 通知 18+ 门：启动阶段结束（有可用图床/线路即放行），不再按"测速是否完成"卡首屏
          announceStartupReady({ speedOk });
          let list: AlbumSummary[] | null = null;
          // 18+ 门上已经预取过的首屏列表（core/prewarm）：拿到就直接用，**不会再请求一次**。
          // 没预取（还没开始 / 失败 / 已被取走）就照原样自己拉。
          const prewarmed = takePrewarmedRecommend();
          const r1 = await (prewarmed ?? client.getRandomRecommend().catch(() => null)).catch(() => null);
          if (alive && Array.isArray(r1)) {
            list = r1 as AlbumSummary[];
          } else {
            await new Promise((res) => setTimeout(res, 900));
            const r2 = await client.getRandomRecommend().catch(() => null);
            if (alive && Array.isArray(r2)) list = r2 as AlbumSummary[];
          }
          if (alive && list) {
            homeRef.current.setError("");
            homeRef.current.show(list, "latest", false, 1);
          } else if (alive && !homeRef.current.hasItems()) {
            // 已经有内容在屏上（最优记忆/后台刷新先到了）就不再占用整屏错误态，否则会出现"内容明明在却报网络错误"
            homeRef.current.setError("网络连接失败，推荐内容加载不出来。" + DNS_HINT + "；若仍失败再考虑使用魔法。");
            pushToast("内容加载失败，建议先配 DNS，配置后删除后台重进生效", "err", "goto-dns");
          }
        }
        if (aid) {
          const d = await client.getAlbumFull(aid);
          if (alive && d) {
            const id = ++navIdRef.current;
            liveIdsRef.current = new Set([id]);
            setScreens([{ k: "detail", id, snap: d, scroll: 0 }]);
            albumRef.current.set(d);
            setMode("detail");
            albumRef.current.setComments(null);
            void albumRef.current.loadComments(d.id);
          }
        }
      } catch (err) {
        if (alive && !homeRef.current.hasItems()) homeRef.current.setError(String(err));
      } finally {
        announceStartupReady({ speedOk }); // 兜住所有没提前发的出口（见上）
        // 同理兜住"熄灭骨架"：正常路径上它早就该结束了（推荐已落地），这里只是保证
        // **没有任何一条出口能把骨架永久留在屏上**（异常、提前 return、卸载都算）。幂等。
        homeRef.current.endExternal();
      }
    })();
    return () => { alive = false; };
    // initialAction / pageMode 在本组件的生命周期内是常量（App 按 tab 传不同的 key，切 tab 即重新挂载），
    // 放进依赖只是为了让"依赖完整"，不会造成重复执行。
  }, [initialAction, pageMode]);

  /** 打开周榜：数据与分页都在 useWeekRank 内，这里只负责记滚动位置与切页 */
  async function openWeek() {
    if (mode === "home") saveScrollTarget(window.scrollY); // 记住打开周榜前列位置
    if (await week.open()) setMode("week");
  }

  function retryHomeFeed() {
    // 与底部导航点击「首页」时的刷新逻辑完全一致（复用 jm:refreshHome 事件）
    album.setRead(null);
    album.set(null);
    clearNav();
    album.setComments(null);
    // 重试 = 列表内容重来一遍：旧位置作废（理由同 jm:refreshHome）
    forgetListY("home");
    scrollSaveSuppressUntilRef.current = Date.now() + 500;
    setMode("home");
    window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
    // 按当前分段重载：在「最新」上重试就不该把列表换成随机推荐
    if (homeFeed === "weekly") void week.open();
    else if (homeFeed === "latest") void home.loadLatest();
    else void home.loadRandom();
  }

  // from="list"：从任意列表进入（整栈重置）；from="search"：从搜索层的结果点进（详情层压在搜索层之上）
  const openDetail = useCallback(async (item: AlbumSummary, from: "list" | "search" = "list") => {
    /**
     * 退场途中（280ms 右滑）再点下一张卡：此刻详情层正停在 translateX(约 50%)，
     * 新转场的"旧页面快照"会抓到**列表 + 半张悬在屏幕外的详情页**。
     * 直接忽略这一下 —— 松手后再点一次即可，比拍一张脏快照好。
     */
    if (detailLeavingRef.current) return;
    // 从搜索层点进是「压栈」：连点两张卡片会压两层，返回时先退回上一部（错乱）。这里挡掉连点。
    // from="list" 是整栈替换（幂等），不加锁，避免影响正常快速操作。
    if (from === "search" && tapLocked()) return;
    // 记住"进入详情前列表停在哪"，返回时恢复。
    // 🚨 必须判 mode === "home"：from="list" 只说明"这次不做压栈叠加"，
    // 并不代表此刻屏幕上就是列表 —— 详情页的「相关漫画」(ContentView 的 onOpenRelated) 也走 from="list"，
    // 那一刻的 window.scrollY 是**详情页**的滚动量；若存进去，返回列表时就会把列表滚到那个值
    // （真机表现："进入详情后返回，外面的列表自己滚动/跳位"，2026-09-24 用 driver-scrollleak 复现）。
    // mode === "home" 恰好等价于"底部那个基础列表分支正在显示"（首页 / 分类 / 搜索 tab 都是 home），
    // 同时也排除了周榜页（mode === "week"）这个同类污染源。
    if (from === "list" && modeRef.current === "home") saveScrollTarget(window.scrollY);
    // 旧详情的 jm-cover / jm-title 必须先摘（搜索层压详情时两者会同时在快照里 → 重名 → 整段 VT 跳过）
    clearDetailTransitionNames();
    // 乐观渲染：用列表页已有摘要立刻展示详情页，不等 API
    const snapshot = { ...item, name: item.name || "" } as unknown as AlbumDetail;
    let reqId = 0;
    const enterDetail = () => {
      reqId = album.begin(snapshot); // 乐观快照 + 作废旧请求
      const scr: Screen = { k: "detail", id: ++navIdRef.current, snap: snapshot, scroll: 0 };
      if (from === "list") {
        // 从列表进入 = 整栈重置为这一屏详情
        markLive([scr]);
        setLeaving(null);
        setScreens([scr]);
      } else {
        // 从搜索层的结果点进：详情层压上去，返回先回到那个搜索层（它仍在栈里）
        const next = pushScreen(withDetailScrollSaved(screensRef.current), scr);
        markLive(next);
        setScreens(next);
        // 又要压一层详情了：上一次的「直接到位」标记必须作废，否则它会在
        // 300ms 内误作用到"下一次从详情返回"的那一层上（该播的入场被吞掉）。
        setSrInstantId(0);
      }
      setSrNavDir("push");
      setMode("detail");
      /**
       * 🚨 共享元素重名会**让整段 View Transition 被浏览器跳过**（实测：快照里出现两个
       * `jm-cover` 时动画条数归零，页面直接硬切，连推拉和顶栏都不动）。
       *
       * 为什么现在才会重名：列表已改成「详情期间常驻」，被点的卡片在 click 时就已经挂上
       * `jm-cover`（见 AlbumCard.nameCoverForTransition），而详情头图加载后也会挂同一个名字，
       * 两者在**新快照**里同时存在 → 重名 → 跳过。
       *
       * 这里的位置正是解药：本函数跑在 startViewTransition 的 update 回调里 ——
       * **旧快照已经拍完**（卡片的名字还有效，morph 的起点在），**新快照还没拍**。
       * 此刻摘掉列表侧的名字，新状态就只剩详情头图一个，配对成功。
       */
      clearCoverTransitionName();
      // 详情页真正渲染出来的这一刻通知外壳：可以把收藏/足迹浮层藏到后面了。
      // 不能在点击瞬间就藏 —— 那 120ms 里详情还没出来，中间会先露一下主页。
      // 上一版退场还没播完就又点进来：同一个浮层直接摘掉 .out，从当前位移滑回原位（transition 可打断）
      setDetailLeaving(false);
      emit("jm:detailOpened");
      // ⚠️ 这里**不能**再写 window.scrollTo(0, 0)：
      //    详情浮层的滚动位置由上面那个 useLayoutEffect 摆正（它才认得浮层自己的滚动容器）；
      //    在非 flushSync 路径下此刻浮层还没提交，写 window 会把**列表**滚到顶部。
    };
    // 这次导航会不会真的走 View Transitions：不会（老内核 / 低配 / 减少动态效果 / 页面不可见）
    // 就自己给详情层补一段 CSS 入场动画，否则老内核上「进入详情」永远是瞬切。
    const manualEnter = !vtAvailable();
    setDetailEnter(manualEnter);
    // 列表 → 详情、搜索结果 → 详情，都走同一套推拉转场（旧页后退、新页从右滑入）。
    // 必须 await：转场回调是异步执行的，若不等它落地就发起请求，
    // 响应可能先回来并被随后的乐观快照覆盖（详情页会缺标签/简介）
    await navTransition("push", enterDetail);
    // 兜底：animationend 丢失（元素被卸载 / 老内核）时也要把 .enter 摘掉，
    // 否则详情层会停在动画末帧的 fill 状态上、后续退场的 transition 被它压住。
    if (manualEnter) window.setTimeout(() => setDetailEnter(false), 420);
    // 并行拉取完整详情 + 评论（reqId 守卫在 hook 内，离开/切章后自动丢弃回包）
    await album.load(item.id, reqId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 让上面那几个「只注册一次」的事件订阅拿到最新的 openDetail（openDetail 本身是 useCallback([])，
  // 这里同步镜像只是为了绕开 TDZ，不改变它的稳定性）
  openDetailRef.current = openDetail;

  /** 搜索结果页里的卡片点击 → 详情页（背后保留搜索页） */
  const openAlbumFromSearch = useCallback((a: AlbumSummary) => { void openDetail(a, "search"); }, [openDetail]);
  /**
   * 详情页「相关漫画」的 onOpen 必须 useCallback 稳定：内联箭头每次渲染都是新身份，
   * 会把 AlbumGrid 与 12 张 AlbumCard 的 memo 全部击穿（每次详情重渲 = 12 张卡全量重渲）。
   */
  const openRelated = useCallback((a: AlbumSummary) => { void openDetail(a, "list"); }, [openDetail]);

  const logged = useLoggedIn();

  /**
   * 阅读器用书级元数据：必须 memo（否则每次渲染都是新对象，
   * 阅读器里依赖它的 effect 会每渲染一次重扫一遍 Cache API —— 1.7.2 卡顿根因之一）。
   */
  const readerBookMeta = useMemo(() => {
    const d = album.detail;
    if (!d) return undefined;
    const bookId = bookIdOf(d);
    return bookMetaFromDetail(d, albumCoverUrl({ id: bookId, name: d.book_name || d.name || "", update_at: d.addtime, image: d.image }));
  }, [album.detail]);

  /**
   * 只读搜索层：详情页的作者/标签/登场人物、分类页「更多分类」里点的词，都走它。
   * 栈里**每一层都挂载**（各自保有滚动位置与已加载分页，返回时不丢位置），只有栈顶那层是 open；
   * 正在退场的那层（leaving）也挂一拍，用来播完"向右滑出"。层级按栈序用 z-index 递增。
   */
  const overlays: SearchScreen[] = [];
  for (const s of screens) if (s.k === "search") overlays.push(s);
  if (leaving) overlays.push(leaving);
  const searchLayer = (
    <>
      <div className={"page-scrim" + (srOpen ? " on" : "")} aria-hidden="true" />
      {overlays.map((s, i) => (
        <SearchResultPage
          key={"sr" + s.id}
          open={s.id === openSearchId}
          navDir={srNavDir}
          instant={s.id === srInstantId}
          zIndex={200 + i}
          kind={s.srKind}
          text={s.text}
          origin={srOriginRef.current && srOriginRef.current.id === s.id ? srOriginRef.current.rect : null}
          items={s.items}
          busy={s.busy}
          error={s.error}
          hasMore={s.hasMore}
          resetKey={s.srKind + ":" + s.text + ":" + s.id}
          coverTick={settingTick}
          onBack={goBack}
          onOpenAlbum={openAlbumFromSearch}
          onLoadMore={() => loadMoreSr(s.id)}
        />
      ))}
    </>
  );

  if (mode === "week" && week.payload) {
    return (
      <>
      <WeekRank
        payload={week.payload}
        items={week.items}
        issue={week.issue}
        type={week.type}
        busy={week.busy}
        error={week.error}
        gridKey={"week" + settingTick}
        onIssueChange={week.setIssue}
        onTypeChange={week.setType}
        onLoad={() => { void week.load(week.issue, week.type, 1, true); }}
        onLoadMore={week.loadMore}
        hasMore={week.hasMore}
        onOpenAlbum={openDetail}
        onBack={() => { week.reset(); setMode("home"); }}
      />
      {searchLayer}
      </>
    );
  }

  // ⚠️ 详情不再走「mode === "detail" 就整屏换掉列表」的提前 return：
  //    列表与详情现在是**同时挂载**的（详情 = 盖在列表上的固定浮层），见下方 detailLayer。
  //    这是本次改写的核心：返回时列表不重新挂载、不重播入场动画、不需要恢复滚动，
  //    详情退场只是给一个已在屏上的元素加 class —— 没有任何一帧会露馅。

  if (mode === "reader" && album.read) {
    const d = album.detail;
    const chapter = d?.series?.find((s) => String(s.id) === String(album.read!.id));
    return (
      <ReaderPanel
        albumId={album.read.id}
        pages={album.read.images}
        title={album.read.name || d?.name || ""}
        scrambleId={album.read.scramble_id}
        onBack={exitReaderToDetail}
        meta={{
          author: Array.isArray(d?.author) ? d!.author.join("/") : (typeof d?.author === "string" ? d.author : ""),
          cover: d ? albumCoverUrl({ id: d.id, name: d.name || "", update_at: d.addtime, image: d.image }) : ""
        }}
        bookMeta={readerBookMeta}
        chapterName={chapterLabel(chapter)}
        chapterSort={chapter ? Number(chapter.sort) || undefined : undefined}
        onChapterChange={album.setCurrentChapter}
      />
    );
  }

  // 原来这里有个 gotoPage(action) → emit("jm:goto")，唯一用途是把「每周必看」交给 App 处理，
  // 而 App 那一步是 setTab("categories") —— 也就是"点每周必看却被甩到分类页"的来源。
  // 现在每周必看在首页内联渲染，这条跳转链没有调用方了，删掉。
  // （App 侧对 jm:goto 的订阅与 core/bus 里的事件类型保持不动；独立周榜页 mode === "week" 也照旧保留，
  //   仍可由 jm:nav "ranking" 触发。）

  /**
   * 详情层：盖在列表上的固定浮层，**自带滚动容器**。
   *
   *  · 正常态（mode === "detail"）：浮层在前台，底层列表被 body 滚动锁钉在原位；
   *  · 退场态（detailLeaving）：同一个元素挂 `.out` 右移滑出，露出一直在原位的列表；
   *  · 入场态（detailEnter）：仅在这次导航不会走 View Transitions 时挂 CSS 入场动画。
   *
   * key 固定为 "detail-page"：否则 React 可能把列表的 DOM 节点复用成详情层
   * （下拉刷新遗留的定时器会把 display:none 打到详情上 → 白屏）。
   */
  const detailData = album.detail;
  const detailVisible = !!detailData && (mode === "detail" ? !!shownDetail : detailLeaving);
  const detailLayer = detailVisible && detailData ? (
    <div
      key="detail-page"
      ref={setDetailLayerRef}
      className={"detail-layer page-push" + (srOpen ? " pushed" : "") + (detailLeaving ? " out" : "") + (detailEnter ? " enter" : "")}
      aria-hidden={srOpen || detailLeaving || undefined}
      onTransitionEnd={onDetailTransitionEnd}
      onAnimationEnd={onDetailAnimationEnd}
    >
      <AlbumDetailPage
        detail={detailData}
        logged={logged}
        busy={album.busy}
        buying={album.buying}
        comments={album.comments}
        commentTotal={album.commentsTotal}
        commentHasMore={album.commentsHasMore}
        commentLoadingMore={album.commentsLoadingMore}
        commentError={album.commentsError}
        onRetryComments={() => { if (detailData) void album.loadComments(detailData.id); }}
        commentText={album.commentText}
        backLabel={isSearch(screens[screens.length - 2] ?? null) ? "返回搜索结果" : "返回列表"}
        onBack={goBack}
        onCopyId={copyJmId}
        onOpenAuthor={(a) => openSpecialSearch("author", a)}
        onOpenTag={(t, o) => openSpecialSearch("tag", t, o)}
        onOpenActor={(a) => openSpecialSearch("character", a)}
            onOpenRelated={openRelated}
        onSwitchChapter={(id) => { void album.switchChapter(id); }}
        onBuy={() => { void album.buy(); }}
        onToggleFavorite={() => { void album.toggleFavorite(); }}
        // startRead 里的付费判定在 enterReader 内完成；这里额外带上点击点，供「熄灯」圆从它扩开
        onRead={enterReader}
        onCommentChange={album.setCommentText}
        onSubmitComment={() => { void album.submitComment(); }}
        onLoadMoreComments={() => { void album.loadMoreComments(); }}
      />
    </div>
  ) : null;

  if (pageMode === "search") {
    return (
      <>
      <SearchFeed
        query={search.query}
        type={search.type}
        order={search.order}
        items={search.items}
        page={search.page}
        total={search.total}
        hasMore={search.hasMore}
        busy={search.busy}
        error={search.error}
        onRetry={search.submit}
        searched={search.searched}
        hotTags={search.hotTags}
        hotErr={search.hotErr}
        history={search.history}
        // key 带上「查询词 + 类型 + 排序 + 图床 tick」：换筛选时列表重挂载，
        // 复用 .list 的 rise-in 作为内容替换的桥接（否则内容是原地瞬间换掉）
        gridKey={"g" + settingTick + "-" + search.query + "-" + search.type + "-" + search.order}
        onQueryChange={search.setQuery}
        onSubmit={search.submit}
        onRunTerm={search.runTerm}
        onTypeChange={search.changeType}
        onSort={search.changeSort}
        onRetryHot={search.retryHot}
        onClearHistory={search.clearHistory}
        onLoadMore={search.loadMore}
        onOpenAlbum={openDetail}
      />
      {searchLayer}
      {detailLayer}
      </>
    );
  }

  if (pageMode === "categories") {
    return (
      <>
      <CategoryFeed
        categories={cat.categories}
        blocks={cat.blocks}
        items={cat.items}
        slug={cat.slug}
        sub={cat.sub}
        order={cat.order}
        rank={cat.rank}
        page={cat.page}
        hasMore={cat.hasMore}
        total={cat.total}
        busy={cat.busy}
        error={cat.error}
        // 同上：分类 / 榜位 / 子分类 / 排序任一变化都算一次内容替换
        gridKey={"g" + settingTick + "-" + cat.slug + "-" + cat.rank + "-" + cat.sub + "-" + cat.order}
        onPickPlace={cat.pickPlace}
        onPickRank={cat.pickRank}
        onPickSub={cat.pickSub}
        onSort={cat.changeSort}
        onLoadMore={cat.loadMore}
        onOpenAlbum={openDetail}
        onPickTerm={(term) => openSpecialSearch("tag", term)}
      />
      {searchLayer}
      {detailLayer}
      </>
    );
  }

  return (
    <>
    <PullToRefresh onRefresh={retryHomeFeed}>
      <HomeFeed
        items={home.items}
        page={home.page}
        hasMore={home.hasMore}
        busy={home.busy}
        error={home.error}
        // 推荐 / 最新 是两套内容，切换时也走同一条进场
        gridKey={"g" + settingTick + "-" + homeFeed}
        feed={homeFeed}
        weekly={homeFeed === "weekly"
          ? (week.payload ? (
            <WeekRank
              inline
              payload={week.payload}
              items={week.items}
              issue={week.issue}
              type={week.type}
              busy={week.busy}
              error={week.error}
              gridKey={"weekhome" + settingTick}
              onIssueChange={week.setIssue}
              onTypeChange={week.setType}
              onLoad={() => { void week.load(week.issue, week.type, 1, true); }}
              onOpenAlbum={openDetail}
            />
          ) : week.error ? (
            /* 拉取失败时原来永远停在骨架屏：error 只在 WeekRank 内部渲染，而 WeekRank
               在 payload 为 null 时根本不会被渲染。给一个可重试的错误态。 */
            <div className="state-box">
              <p className="state-title">周榜加载失败</p>
              <p className="state-desc">线路可能不稳定，重试一下或稍后再看</p>
              <button className="btn soft sm" onClick={() => { void week.open(); }}>重试</button>
            </div>
          ) : <SkeletonGrid />)
          : undefined}
        onPickFeed={pickHomeFeed}
        onRetry={retryHomeFeed}
        onGotoDns={() => emit("jm:gotoDns")}
        onLoadMore={home.loadMore}
        onOpenAlbum={openDetail}
      />
    </PullToRefresh>
    {searchLayer}
    {detailLayer}
    </>
  );
}
