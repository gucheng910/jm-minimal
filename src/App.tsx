import { Suspense, lazy, useEffect, useRef, useState, useCallback } from "react";
import type { FormEvent } from "react";
import { App as CapApp } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { isAndroid, isNativeApp, hasPlugin, DNS_HINT, BACK_GESTURE, isBackSwipe } from "./core/platform";
import type { TouchPoint } from "./core/platform";
import { client } from "./core/api";
import { sessionStore } from "./core/storage";
import { BookIcon, ClockIcon, DownloadIcon } from "./ui/icons";
import SourceSheet from "./ui/SourceSheet";
import { authService } from "./state/auth";
import ContentView from "./ContentView";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { loadChromeLayout, visibleChromeUnits } from "./core/chromeLayout";
import type { ChromeLayoutConfig } from "./core/chromeLayout";
import { NAV_UNITS, TOP_ACTION_UNITS, TOP_LEFT_UNITS, renderChromeUnits } from "./ui/chrome/units";
import type { NavCtx, TopBarCtx } from "./ui/chrome/units";
import { emit, on } from "./core/bus";
import { useLoggedIn } from "./hooks/useLoggedIn";
import { useBackHandler } from "./hooks/useBackHandler";
import { useBodyScrollLock } from "./hooks/useBodyScrollLock";
import { useSheetTransition } from "./hooks/useSheetTransition";
import Collapse from "./ui/Collapse";
import ToastHost, { pushToast } from "./ui/toast";
import UpdateDialog from "./ui/UpdateDialog";
import { updateFlow } from "./core/updateFlow";import { openGate, startupReady } from "./core/startup";
import { prewarmOnGate } from "./core/prewarm";
// 缓存中心只在点开时才需要：懒加载移出首包（它含离线库管理的一整套界面逻辑）
const CacheCenter = lazy(() => import("./ui/CacheCenter"));
import AdMenuBanner from "./ui/AdMenuBanner";
import UpdateSection from "./ui/UpdateSection";
import DesktopUpdate from "./ui/DesktopUpdate";
import { isDesktop } from "./core/dnsClean";
import TosModal from "./ui/TosModal";
import { REPO_URL, TOS_ACCEPTED_KEY } from "./core/tos";
import { APP_VERSION, BUILD_VARIANT, FALLBACK_SHUNT_KEYS, LOCAL_VERSION, UI_KEYS } from "./core/constants";
import { initialDark } from "./core/theme";
import { isTokenExpired } from "./core/jwt";
import { applyAppearance, loadAppearance } from "./core/appearance";
import { openExternal } from "./core/openExternal";
import LibPage from "./ui/LibPage";
import TagBlockSetting from "./ui/TagBlockSetting";
import DnsGuide from "./ui/DnsGuide";
import NetDiagPanel from "./ui/NetDiagPanel";
// 自定义 UI 编辑器同理懒加载：它拖着画布拖拽/落点计算那条最重的非首屏代码链，
// 不该让每个只想看漫画的用户在启动时先把编辑器的 JS 解析完
const CustomUiPage = lazy(() => import("./ui/CustomUiPage"));
import { ThemeScaleEntry } from "./ui/ThemeScalePanel";
import type { DailyPayload, MemberInfo, PaymentPayload, SettingConfig } from "./core/types";

interface DemoState {
  apiBase: string;
  setting?: SettingConfig;
  payment?: PaymentPayload;
  busy: boolean;
  error: string;
  msg: string;
}

/**
 * 错误文案映射已抽到 `core/errorText`（有单测）：原来这里的正则 `/[network]|[timeout]|…/`
 * 是**字符类**（匹配 n/e/t/w/o/r/k 任一个字母），于是 `api error code=401` 被判成"网络错误"，
 * 登录失败全被显示成「网络连接失败 · 请配 DNS」—— 让人白去折腾 DNS。
 */
import { friendlyError, loginFailureHint } from "./core/errorText";
import { clearRegPending, loadRegPending, resendLeftOf, saveRegPending } from "./core/regPending";

function fmt(v: unknown): string { return v === null || v === undefined || v === "" ? "-" : String(v); }

/** 依据官方 daily.record 判断今天是否已签到（日期格式 "01"~"31"） */
function signedToday(daily: DailyPayload | null): boolean {
  if (!daily || !Array.isArray(daily.record)) return false;
  const today = String(new Date().getDate()).padStart(2, "0");
  for (const week of daily.record) {
    if (!Array.isArray(week)) continue;
    for (const cell of week) {
      const c = (cell || {}) as { date?: string; signed?: boolean | null };
      if (String(c.date) === today && c.signed === true) return true;
    }
  }
  return false;
}

/**
 * 进软件后多久发起静默更新检查。
 * 1.5s 是"启动流程（还原线路 → 取配置 → 拉首页）已经不抢带宽了"的量级；
 * 再短会与首页首屏请求叠在一起，再长用户已经进入别处、弹窗会显得突兀。
 */
const UPDATE_CHECK_DELAY_MS = 1500;

export default function App() {
  const [state, setState] = useState<DemoState>({ apiBase: sessionStore.apiUrl, busy: false, error: "", msg: "" });
  // member = 会员资料（展示用）。登录态不看它；它缺失/过期时下面的 effect 会静默续期
  const [member, setMember] = useState<MemberInfo | null>(() => sessionStore.memberInfo);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  /**
   * 默认勾选「记住登录」。
   *
   * 这是会话能否自愈的唯一前提：服务端签发的 jwttoken 会过期，过期后所有鉴权请求 401，
   * 只有本地记住了账号才能静默重登（core/api 的 doAutoRelogin 第一行就是 `if (!account) return null`）。
   * 原来默认不勾，绝大多数用户不会去点它 —— 于是「过一段时间收藏/评论/购买全部失效，重新登录才好」，
   * 而且界面还显示着已登录（token 还在），看起来像登录悄悄断了。
   * 账号只存在本机 localStorage，只用于续期；公用设备可以取消勾选。
   */
  const [remember, setRemember] = useState(true);
  /**
   * 会话已被服务端判死（401 且续期不可用）。与 logged 分开：
   * token 还在时 logged 仍为 true，但所有鉴权请求都会失败 —— 设置页据此改摆登录框。
   */
  const [authStale, setAuthStale] = useState(() => sessionStore.authStale);
  /**
   * 注册表单（默认收起，点登录按钮旁的「注册」切换）。
   * 字段与官方 2.1.15 前端的 signUp 表单逐字对齐：用户名 / 密码 / 重新输入密码 / EMAIL / 性别；
   * adult、terms 是官方前端的本地勾选拦截（未勾选直接报错，不参与请求体）。
   * 2.1.15 起注册多了第二步：register 只寄验证码，还要在下方「邮箱验证」里提交 confirm 才开通。
   */
  const [regOpen, setRegOpen] = useState(false);
  /**
   * 注册第二步（官方 2.1.15 起）：register 返回 status=ok 只代表「验证码已寄出」，
   * 必须再 POST confirm 才真正开通；少了这一步，新账号登录会一直提示用户名/密码无效。
   * "form" = 填资料（与旧版一致），"verify" = 填邮箱验证码；resendLeft 是重发冷却剩余秒数。
   */
  const [regStep, setRegStep] = useState<"form" | "verify">("form");
  const [regCode, setRegCode] = useState("");
  // 冷却跨重启生效（否则关掉 App 再开就能绕过 60 秒，去撞服务端限流）
  const [resendLeft, setResendLeft] = useState(() => resendLeftOf(loadRegPending()));
  /** 登录被服务端拒绝时的补充说明（不是网络问题）；成功或再次提交时清空 */
  const [loginHint, setLoginHint] = useState("");
  /** 登录失败的服务端原文：直接贴在登录框里，避免顶部错误卡被滚出屏幕看不见 */
  const [loginError, setLoginError] = useState("");
  /** 会话被判死时自动续期失败的原因（如「账号还需要邮箱验证」「记住的密码已失效」） */
  const [authReason, setAuthReason] = useState("");
  /** 找回密码表单（收起时显示登录表单） */
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotEmail, setForgotEmail] = useState("");
  // 注册资料也带出上次未完成的暂存（账号/邮箱），不用用户再背一遍
  const [reg, setReg] = useState(() => {
    const pending = loadRegPending();
    return { username: pending?.username || "", password: "", password_confirm: "", email: pending?.email || "", gender: "", adult: false, terms: false };
  });
  const [daily, setDaily] = useState<DailyPayload | null>(null);
  const [tab, setTab] = useState("home");
  // 每次冷启动显示 18+ 确认（与自动测源同频）；确认期间后台完成测速与首屏预取
  const [ageGate, setAgeGate] = useState(true);
  const [gateBusy, setGateBusy] = useState(false);
  // 暗色模式：跟随左侧菜单开关，持久化到 localStorage；阅读器区域本身就是深色不受影响。
  // 首次启动（没存过）跟随系统偏好，否则深色手机上一进来是一整屏白（见 core/theme.ts）。
  const [dark, setDark] = useState<boolean>(() => initialDark());
  // 🔻 这里原来有一个 `lowFx` state（抽屉里那个「低配模式（关动效）」开关的受控值）。
  //    用户要求删掉那个按钮 —— 现代版 / 苹果版 / PC 版共用这一份源码，所以一次删除对三个包同时生效。
  //    自动判定**没动**：老内核（WebView 57 一档）仍然在 main.tsx 的首帧前自动开低配（core/lowfx.ts），
  //    只是不再提供手动覆盖入口（core/lowfx.ts 里的 setLowFxManual 现在没有调用方）。
  // 顶栏滚动态：内容滚动出一定距离后加阴影/底边，分离层级
  const [scrolled, setScrolled] = useState(false);

  // 点击确认：放行首页启动（测速此时才开始）→ 按钮转圈等待测速结束 → 成功/失败后进门
  async function confirmGate() {
    if (gateBusy) return;
    setGateBusy(true);
    openGate(); // ContentView 收到信号后开始 init + 自动测速
    let speedOk = true;
    try {
      const info = await Promise.race([
        startupReady,
        new Promise<{ speedOk: boolean }>((resolve) => setTimeout(() => resolve({ speedOk: true }), 35000))
      ]);
      speedOk = info.speedOk;
    } catch { /* keep */ } finally {
      // 复位必须放 finally：`startupReady` 若一直不落定（ContentView 漏发信号），
      // 没有 finally 就会永久转圈 —— 而这个按钮是 `disabled={gateBusy}`，等于卡死在门口。
      setGateBusy(false);
    }
    setAgeGate(false);
    if (!speedOk) {
      pushToast("线路/DNS 连接失败，" + DNS_HINT, "err", "goto-dns");
    }
  }
  const [showSource, setShowSource] = useState(false);
  /** 换源/换线路正在生效的那一项：浮层内该行显示转圈、整层不可操作，成功后才关浮层 */
  const [switching, setSwitching] = useState<string | null>(null);
  // 设置页的「诊断与线路」默认折叠：线路 / 图源 / 协议版本 / 测速都是排障信息
  // 设置页「网络与内容」两个设置行：默认都收起（用不到就不占首屏）
  const [dnsOpen, setDnsOpen] = useState(false);
  const [tagOpen, setTagOpen] = useState(false);
  // 设置页分组行里的展开态：签到（活动信息 + 立即签到）、账号（资料 + 兑换）
  const [dailyOpen, setDailyOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [backHint, setBackHint] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  /**
   * 顶栏 / 底栏的**单元编排**（有哪些单元、什么顺序、显不显示）。
   *
   * 这两个栏过去是写死的 JSX（顶栏 3 个工具、底栏 4 个标签），"想换掉其中一项"只能改代码。
   * 现在栏只是"按配置把单元排一排"：数据层 `core/chromeLayout.ts`，渲染层 `ui/chrome/units.tsx`。
   * 默认配置**逐字等于**改造前的写死顺序（那条红线的单测在 `core/chromeLayout.test.ts`）。
   * 这里订阅一次广播，将来"自定义 UI"面板改完就能即时生效（与 detailLayout 同一套 bus 手法）。
   */
  const [chrome, setChrome] = useState<ChromeLayoutConfig>(() => loadChromeLayout());
  useEffect(() => on("jm:chromeLayout", () => setChrome(loadChromeLayout())), []);
  const [tosOpen, setTosOpen] = useState(false);
  /** 「自定义 UI」面板的默认页。入口**只有**设置页最上方那一条（抽屉里那条已删除） */
  const [customUi, setCustomUi] = useState<{ open: boolean; tab: "list" | "detail" }>({ open: false, tab: "list" });
  const openCustomUi = (which: "list" | "detail") => setCustomUi({ open: true, tab: which });
  const [tosAccepted, setTosAccepted] = useState<boolean>(() => {
    try { return localStorage.getItem(TOS_ACCEPTED_KEY) === "1"; } catch { return false; }
  });
  const touchStartX = useRef<number | null>(null);
  const [showCache, setShowCache] = useState(false);
  const [libPanel, setLibPanel] = useState<null | "favorite" | "history">(null);
  /**
   * 收藏/足迹浮层是否被详情页盖住。
   * 浮层**不卸载**（列表内容与滚动位置都留着），只是隐藏；详情返回时揭开，
   * 于是「从足迹/收藏进详情」退出后回到的是原列表，而不是首页。
   */
  const [libBehind, setLibBehind] = useState(false);
  const lastBackRef = useRef(0);
  // 侧边抽屉是否打开（返回键优先关抽屉；用 ref 读，避免原生监听随状态反复重注册）
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuOpen;

  useEffect(() => {
    return on("jm:immersive", (v) => setImmersive(Boolean(v)));
  }, []);

  // 全局滚动中标记（capture 含阅读器 overlay 的内嵌滚动）：html[data-scrolling] 期间封面/页图淡入一律失效、
  // 直接显示——淡入事件与惯性滚动叠加就是发涩的主因之一；停稳 120ms 后自动摘除标记。
  useEffect(() => {
    let timer = 0;
    const onScroll = () => {
      const el = document.documentElement;
      if (!el.dataset.scrolling) el.dataset.scrolling = "1";
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => { delete el.dataset.scrolling; }, 120);
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      if (timer) window.clearTimeout(timer);
      delete document.documentElement.dataset.scrolling;
    };
  }, []);

  useEffect(() => {
    let gotoTimer: ReturnType<typeof setTimeout> | null = null;
    const off = on("jm:goto", (detail) => {
      if (detail === "latest" || detail === "ranking") {
        setTab("categories");
        if (gotoTimer) clearTimeout(gotoTimer);
        gotoTimer = setTimeout(() => { emit("jm:nav", detail); gotoTimer = null; }, 150);
      }
    });
    return () => {
      off();
      if (gotoTimer) clearTimeout(gotoTimer);
    };
  }, []);

  useEffect(() => { sessionStore.lang = "CN"; }, []);

  /**
   * 进入软件后**静默检查一次**更新（v3.16）。
   *
   * 三条细节都有理由：
   *   · 等 18+ 门过了才查 —— 门后那一屏才有内容，检查抢在启动流程里只是白占带宽；
   *   · 延迟 1.5s —— 启动时正在跑"还原最优线路 → 取配置 → 拉首页"，
   *     再插一个 GitHub 请求会让首页更慢（用户那边的体感是"首页变卡了"）；
   *   · 只查一次且**失败静默** —— 节流与静默都在 `core/updateFlow` 里
   *     （`shouldAutoCheck` + `check(true)`），这里不重复实现策略。
   */
  useEffect(() => {
    if (ageGate) return;
    const t = window.setTimeout(() => { void updateFlow.checkSilently(); }, UPDATE_CHECK_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [ageGate]);

  /**
   * 18+ 门上**静默预取**（core/prewarm）：定线路、取 setting、拉首屏列表、预热前 12 张封面的字节。
   *
   * 为什么放在门上：这一屏用户要读 18+ 文案 + 协议（协议还要求滚到底），期间本来什么事都不做；
   * 而冷启动的那一串顺序请求（init → setting → 首屏 → 封面）正是"第一次出图慢"的全部来源。
   * 预取到的首屏列表会被 ContentView **接管**（只交一次），所以不会多一次请求；
   * 且不渲染任何内容 —— 放行仍然只由点击确认决定。
   */
  useEffect(() => {
    if (!ageGate) return;
    prewarmOnGate();
  }, [ageGate]);

  /**
   * 外观备份导入（core/themeScale.importThemeBundle）把 UI_KEYS.theme 写回 localStorage，
   * 但 `dark` 是这里的 useState，没人通知就永远停在旧值 —— 收到广播后重读一次。
   * 刻意不传布尔值：偏好有"跟随系统"这一档，判定逻辑只该在 core/theme 里有一份。
   */
  useEffect(() => on("jm:theme", () => setDark(initialDark())), []);

  useEffect(() => {
    try {
      if (dark) document.documentElement.setAttribute("data-theme", "dark");
      else document.documentElement.removeAttribute("data-theme");
      localStorage.setItem(UI_KEYS.theme, dark ? "dark" : "light");
      applyAppearance(loadAppearance()); // 配色按当前明暗重新派生注入（预设亮/暗各一套、自定义由亮种子生成暗种子）
      /**
       * 主题色同步（v3.17）——index.html 那条 `<meta name="theme-color">` 决定状态栏 /
       * 浏览器外框的颜色，它以前是**两条按系统 prefers-color-scheme 生效**的 meta，
       * 只能跟随系统；而这个主题是用户可以覆盖的（抽屉里的「深色模式」开关）。
       * 用户一覆盖两边就不同步：整屏变暗、状态栏留在暖白。
       * （顺带记一笔：依赖里没有 @capacitor/status-bar，Android 主题是 DayNight.NoActionBar，
       *   原生状态栏也只听系统的 —— 这条 meta 是唯一能拉齐的地方。）
       *
       * 取值直接读 `--bg` 令牌，而不是在这里再抄一份色值：色板改了这行不用跟着改。
       */
      const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta && bg) meta.setAttribute("content", bg);
    } catch { /* ignore */ }
  }, [dark]);

  // 顶栏滚动态：> 8px 切换 .scrolled，rAF 节流
  // ⚠️ 必须 capture：详情页现在是**自带滚动容器的浮层**（.detail-layer），它的滚动不再改变
  //    window.scrollY；不 capture 的话「在详情页往下滚」顶栏不会出那条分隔线（行为回退）。
  useEffect(() => {
    let ticking = false;
    const apply = (y: number) => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        setScrolled(y > 8);
        ticking = false;
      });
    };
    const onScroll = (e: Event) => {
      // 事件源是详情浮层时读它自己的 scrollTop，否则读文档的
      const t = e.target;
      const fromLayer = t instanceof HTMLElement && t.classList.contains("detail-layer");
      apply(fromLayer ? t.scrollTop : window.scrollY);
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    apply(window.scrollY);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, []);

  // 菜单展开时按需拉取官方赞助方案（匿名可读；登录后带订单）
  useEffect(() => {
    if (!menuOpen || state.payment || !client.apiBase) return;
    let alive = true;
    client.getPayment().then((payment) => {
      if (alive) setState((s) => ({ ...s, payment: payment || s.payment }));
    }).catch(() => { /* 保持现状 */ });
    return () => { alive = false; };
  }, [menuOpen, state.payment]);

  // 初次进入主页：18+ 门关闭后弹出使用须知
  useEffect(() => {
    if (!ageGate && !tosAccepted) setTosOpen(true);
  }, [ageGate, tosAccepted]);

  // 左缘右滑唤出菜单（推拉覆盖效果）
  useEffect(() => {
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      touchStartX.current = t.clientX <= 44 ? t.clientX : null;
    };
    const onMove = (e: TouchEvent) => {
      if (touchStartX.current == null) return;
      const t = e.touches[0];
      if (t && t.clientX - touchStartX.current > 64) {
        setMenuOpen(true);
        touchStartX.current = null;
      }
    };
    const onEnd = () => { touchStartX.current = null; };
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd);
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
    };
  }, []);

  // 线路变化（自动测速/手动切换）后同步外壳显示的当前线路
  useEffect(() => {
    const handler = () => {
      setState((s) => ({ ...s, apiBase: client.apiBase || sessionStore.apiUrl || s.apiBase }));
    };
    return on("jm:lineChanged", handler);
  }, []);

  // 收藏/足迹里点开的详情页真正渲染出来了 → 把浮层藏到它后面（此时藏不会露出主页）
  useEffect(() => on("jm:detailOpened", () => setLibBehind(true)), []);
  // 从详情退回列表 → 揭开浮层，回到原来的收藏/足迹（内容与滚动位置都还在）
  useEffect(() => on("jm:detailClosed", () => setLibBehind(false)), []);

  // 购买成功后刷新会员余额（已记住账号时）
  useEffect(() => {
    const handler = () => {
      if (!sessionStore.account) return;
      authService.reloginFromStoredAccount().then((info) => { if (info) setMember(info); }).catch(() => { /* ignore */ });
    };
    return on("jm:coinChanged", handler);
  }, []);

  // 整屏浮层（侧边抽屉 / 缓存中心 / 收藏足迹 / 换源抽屉）打开时锁住底层页面滚动。
  // 注意 libBehind：收藏/足迹浮层被详情页盖住时**仍然挂载**（列表与滚动位置要留着），
  // 但它这时候不该再锁 body —— 否则详情页与阅读器都滚不动（body.jm-scroll-lock 是 overflow:hidden，
  // 而这个锁是引用计数，浮层不卸载就永远不会释放）。
  useBodyScrollLock(menuOpen || showCache || (libPanel !== null && !libBehind) || showSource);

  /**
   * 把底栏的**真实高度**写回 --nav-h。
   * --nav-h 是写死的 60px，而 .bottom-nav 的高度由内容决定（图标 + 文字 + padding），
   * 实测已经 67px；系统字体/文字缩放调大后还会更高。所有按 --nav-h 预留的位置
   * （.app 下边距、.toast-host/.back-hint 的 bottom、.sr-body 下边距）都会因此少留一截，
   * 长页面滚到底时最后一段就会被底栏压住。
   * 沉浸模式下底栏 display:none（高度 0），此时跳过，保持上一次的值。
   */
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(".bottom-nav");
    if (!el) return;
    // 只在数值真的变了才写。--nav-h 会改 .app / .sr-body 的 padding，进而可能让滚动条出现/消失；
    // 而 .bottom-nav 是 width:100%，宽度跟着变就会被它自己的 ResizeObserver 再通知一次。
    let last = -1;
    const apply = () => {
      const h = el.offsetHeight;
      if (h > 0 && h !== last) {
        last = h;
        document.documentElement.style.setProperty("--nav-h", h + "px");
      }
    };
    apply();
    if (typeof ResizeObserver === "undefined") return; // 老内核：量一次够用（底栏高度不会自己变）
    // 布局写入必须推迟到下一帧：在 RO 回调里同步改样式会当场再产生一次尺寸通知，
    // 浏览器随即抛 "ResizeObserver loop completed with undelivered notifications"（底部红条的来源之一）。
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(apply); });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      document.documentElement.style.removeProperty("--nav-h");
    };
  }, []);

  // 缓存中心 / 收藏足迹：整屏浮层也给个出场淡出（原来只淡入，关掉时硬切）
  const cacheAnim = useSheetTransition(showCache, 200);
  const customUiAnim = useSheetTransition(customUi.open, 200);
  const libAnim = useSheetTransition(libPanel !== null, 200);

  // 侧边抽屉是浮层：返回键先关抽屉，不做页面跳转。
  // App 在挂载时就注册（早于阅读器/缓存中心），因此是链上第一个；抽屉没开时返回 false 放行。
  useBackHandler(() => {
    if (!menuOpenRef.current) return false;
    setMenuOpen(false);
  }, []);

  /**
   * 返回动作的唯一实现：Android 的硬件/手势返回键 与 左缘侧滑 都走这里。
   * 逻辑与重构前逐字一致（先派发 jm:back 让上层消费 → 非首页回首页 → 2500ms 内二次返回才退出）。
   */
  const handleBack = useCallback(async () => {
    const back = { consumed: false };
    emit("jm:back", back);
    if (back.consumed) return;
    if (tab !== "home") {
      // 同上：切回首页前先让当前 tab（分类/搜索）记住它自己的列表位置
      emit("jm:saveListPos");
      setTab("home");
      window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
      return;
    }
    const now = Date.now();
    if (now - lastBackRef.current < 2500) {
      // 能不能"退出 App"由**插件有没有实现**决定，不按平台名判断：
      // exitApp 在 Android / iOS 都有实现，Web 没有（调用会 reject）。
      // 这样又多消掉一处 isAndroid()/isIos() 分叉（分叉越少越不容易出现两端行为不一致）。
      if (hasPlugin("App")) {
        try {
          await CapApp.exitApp();
        } catch { /* 无实现：当普通 Web 处理 */ }
      } else {
        lastBackRef.current = 0;
        setBackHint(false);
      }
    } else {
      lastBackRef.current = now;
      setBackHint(true);
      // 与上面的判定窗口（2500ms）对齐：原来提示 2200ms 就消失，而判定窗口是 2500ms，
      // 于是"提示已经没了"的那 0.3 秒里再按一次仍会直接退出 App（用户以为超时了）。
      setTimeout(() => setBackHint(false), 2500);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    // 🚨 只在 Android 注册：@capacitor/app 的 **iOS 实现里根本没有 backButton 事件**
    // （AppPlugin.swift 只有 exitApp/getInfo/getAppLanguage/getLaunchUrl/getState/minimizeApp/
    //   toggleBackButtonHandler）。在 iOS 上注册它会 reject("not implemented")，
    // 而 main.tsx 的全局 unhandledrejection 兜底会把它渲染成页面底部的红色「Promise错误」条幅 ——
    // 每次进出 App 一次。iOS 本来也没有硬件返回键（返回交互见下面的左缘侧滑）。
    if (!isAndroid() || !hasPlugin("App")) return;
    let handle: PluginListenerHandle | null = null;
    let alive = true;
    const removed = new Set<unknown>();
    const safeRemove = (h: unknown) => {
      if (!alive || !h || removed.has(h)) return;
      removed.add(h);
      try { void Promise.resolve((h as { remove?: () => Promise<void> }).remove?.()).catch(() => { /* 无实现：静默 */ }); }
      catch { /* 同步抛出：静默 */ }
    };
    CapApp.addListener("backButton", () => { void handleBack(); })
      .then((h) => { if (!alive) safeRemove(h); else handle = h; })
      .catch(() => { /* 平台无实现：忽略 */ });
    return () => {
      alive = false;
      safeRemove(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleBack]);

  /**
   * 左缘侧滑返回。为什么必须自己实现（并且不该只在 iOS 上跑）：
   *   · iOS 没有硬件返回键；WKWebView 的 history 侧滑只对 pushState 栈有效，而本项目是
   *     单页 + 自绘抽屉/浮层（navStack 自管），系统侧滑不会触发任何东西；
   *   · 抽屉/阅读器/CacheCenter 都靠 jm:back 逐层消费，没有手势 = 用户只能杀 App。
   * **Android 也挂同一套**（它有硬件返回键，这个手势只是顺带；两边同一份规则可以避免
   * "只在某一端生效"的分叉）。判定逻辑抽在 core/platform 的 isBackSwipe 里，有单测覆盖。
   */
  useEffect(() => {
    if (!isNativeApp()) return; // 浏览器里左缘拖拽是系统手势（返回上一页），别抢
    let start: TouchPoint | null = null;
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      // 起手不在左缘就丢弃（后续的判定也兜一层，见 isBackSwipe）
      start = t && t.clientX <= BACK_GESTURE.edgePx ? { clientX: t.clientX, clientY: t.clientY } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const from = start;
      start = null;
      const t = e.changedTouches[0];
      if (!from || !t) return;
      if (isBackSwipe(from, { clientX: t.clientX, clientY: t.clientY })) void handleBack();
    };
    const onCancel = () => { start = null; };
    document.addEventListener("touchstart", onStart, { passive: true, capture: true });
    document.addEventListener("touchend", onEnd, { passive: true, capture: true });
    document.addEventListener("touchcancel", onCancel, { passive: true, capture: true });
    return () => {
      document.removeEventListener("touchstart", onStart, { capture: true });
      document.removeEventListener("touchend", onEnd, { capture: true });
      document.removeEventListener("touchcancel", onCancel, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleBack]);

  function patch(p: Partial<DemoState>) { setState((s) => ({ ...s, ...p })); }

  async function ensureInit() {
    if (client.apiBase) return;
    const apiBase = await client.init();
    patch({ apiBase });
  }

  async function bootstrap() {
    patch({ busy: true, error: "", msg: "" });
    try {
      await ensureInit();
      const setting = await client.getSetting();
      let payment: PaymentPayload | undefined;
      try { payment = await client.getPayment(); } catch { /* 未登录时可忽略 */ }
      patch({ setting, payment, busy: false });
    } catch (err) {
      patch({ busy: false, error: String(err) });
    }
  }

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) { pushToast("请填写账号和密码", "err"); return; }
    setLoginHint("");
    setLoginError("");
    patch({ busy: true, error: "", msg: "" });
    try {
      await ensureInit();
      const info = await authService.login(username.trim(), password, remember);
      setMember(info);
      setPassword("");
      patch({ busy: false, msg: "登录成功" });
    } catch (err) {
      const raw = String(err);
      patch({ busy: false, error: raw });
      // 服务端原文贴在登录框里（顶部错误卡可能已被滚出屏幕），再按状态给下一步
      setLoginError(friendlyError(raw));
      setLoginHint(loginFailureHint(raw));
    }
  }

  /** 一次性更新注册表单的某个字段（表单字段多，避免 7 个 setter） */
  function patchReg(p: Partial<typeof reg>) { setReg((r) => ({ ...r, ...p })); }

  /**
   * 注册提交：逻辑照抄官方前端（chunk 3464 的 te("signUp")）
   *   1) 未勾「我已满18岁」→ 提示「请确认满18岁」，不发请求；
   *   2) 未勾「同意条款」  → 提示「请确认同意条款和隐私政策」，不发请求；
   *   3) 通过后 POST register，入参 {username,email,password,password_confirm,gender}；
   *   4) 提示文案直接用服务端 data.msg，成功与否看 data.status === "ok"。
   */
  async function handleRegister(e: FormEvent) {
    e.preventDefault();
    if (reg.adult !== true) { pushToast("请确认满18岁", "err"); return; }
    if (reg.terms !== true) { pushToast("请确认同意条款和隐私政策", "err"); return; }
    if (!reg.username.trim() || !reg.password) { pushToast("请填写用户名和密码", "err"); return; }
    patch({ busy: true, error: "", msg: "" });
    try {
      await ensureInit();
      const r = await authService.register({
        username: reg.username.trim(),
        email: reg.email.trim(),
        password: reg.password,
        password_confirm: reg.password_confirm,
        gender: reg.gender
      });
      const ok = r.status === "ok";
      // 官方只用 msg；服务端还会给 errors[]（逐字段校验文案），msg 缺失时兜底用它
      const fallback = Array.isArray(r.errors) && r.errors.length > 0 ? r.errors.join("；") : "";
      const text = String(r.msg || fallback || r.errorMsg || (ok ? "验证码已发送到邮箱，请查收后填到下框" : "注册失败"));
      pushToast(text, ok ? "ok" : "err");
      patch({ busy: false, msg: text });
      if (ok) {
        // 官方 2.1.15 起：status=ok 只代表「验证码已寄出」，还要 POST confirm 才开通。
        // 顺手把用户名带到验证页，少打一次字。
        setUsername(reg.username.trim());
        setRegCode("");
        setResendLeft(0);
        setRegStep("verify");
        // 暂存账号/邮箱：App 被杀掉再回来，登录页入口还能带出来；不存密码
        saveRegPending({ username: reg.username.trim(), email: reg.email.trim(), resendUntil: 0 });
      }
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast(String(err).replace(/^Error: /, "").slice(0, 80), "err");
    }
  }

  /** 注册第二步：提交邮箱验证码（POST confirm {username,numcode}） */
  async function handleRegisterConfirm(ev: FormEvent) {
    ev.preventDefault();
    if (!reg.username.trim() || !regCode.trim()) { pushToast("请填写账号和验证码", "err"); return; }
    patch({ busy: true, error: "", msg: "" });
    try {
      const r = await authService.confirmRegister(reg.username.trim(), regCode.trim());
      const ok = r.status === "ok";
      const text = String(r.msg || r.errorMsg || (ok ? "验证成功，请用刚注册的账号登录" : "验证失败，请核对验证码"));
      pushToast(text, ok ? "ok" : "err");
      patch({ busy: false, msg: text });
      if (ok) {
        // 开通完成：回到登录表单，用户名已预填，让用户输入刚设的密码
        clearRegPending();
        setRegCode("");
        setRegStep("form");
        setRegOpen(false);
        setPassword("");
      }
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast(friendlyError(String(err)).slice(0, 80), "err");
    }
  }

  /** 重发注册验证码（POST confirm {username,password}；官方 60 秒冷却） */
  async function handleResendCode() {
    if (!reg.username.trim() || !reg.password) { pushToast("请先填写注册时的账号与密码", "err"); return; }
    patch({ busy: true, error: "", msg: "" });
    try {
      const r = await authService.resendRegisterCode(reg.username.trim(), reg.password);
      const ok = r.status === "ok";
      const text = String(r.msg || r.errorMsg || "验证码已重新发送，请查收邮箱（含垃圾箱）");
      pushToast(text, ok ? "ok" : "err");
      patch({ busy: false, msg: text });
      if (ok) {
        const until = Date.now() + 60_000;
        saveRegPending({ username: reg.username.trim(), email: reg.email.trim(), resendUntil: until });
        setResendLeft(60);
      }
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast(friendlyError(String(err)).slice(0, 80), "err");
    }
  }

  /** 找回密码：官方 `POST forgot {email}`，给注册邮箱发重置邮件（不签发 token） */
  async function handleForgot(ev: FormEvent) {
    ev.preventDefault();
    const email = forgotEmail.trim();
    if (!email) { pushToast("请填写注册邮箱", "err"); return; }
    patch({ busy: true, error: "", msg: "" });
    try {
      const r = await authService.forgotPassword(email);
      const ok = r.status === "ok";
      const text = String(r.msg || r.errorMsg || (ok ? "重置密码邮件已发送，请查收邮箱（含垃圾箱）" : "发送失败"));
      pushToast(text, ok ? "ok" : "err");
      patch({ busy: false, msg: text });
      if (ok) { setForgotOpen(false); setPassword(""); }
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast(friendlyError(String(err)).slice(0, 80), "err");
    }
  }

  async function handleLogout() {
    patch({ busy: true, error: "" });
    await authService.logout();
    setMember(null);
    patch({ busy: false, msg: "已登出" });
  }

  async function handleRefresh() {
    patch({ busy: true, error: "", msg: "" });
    try {
      const info = await authService.reloginFromStoredAccount();
      if (info) {
        setMember(info);
        patch({ busy: false, msg: "会话已刷新" });
      } else {
        patch({ busy: false, error: "没有可用的保存密码（或未记住账号），请重新登录" });
      }
    } catch (err) {
      const raw = String(err);
      patch({ busy: false, error: raw });
      setLoginError(friendlyError(raw));
      setLoginHint(loginFailureHint(raw));
    }
  }

  async function officialAction(label: string, fn: () => Promise<unknown>) {
    patch({ busy: true, error: "", msg: "" });
    try {
      const result = await fn();
      const status = (result as { status?: string; msg?: string } | null)?.status;
      const base = label + (status ? "：" + status : "成功");
      const account = sessionStore.account;
      if (account) {
        const info = await authService.reloginFromStoredAccount();
        if (info) setMember(info);
        patch({ busy: false, msg: base });
      } else {
        patch({ busy: false, msg: base + "（未记住账号，余额需重新登录后刷新）" });
      }
    } catch (err) {
      patch({ busy: false, error: String(err) });
    }
  }

  function acceptTos() {
    try { localStorage.setItem(TOS_ACCEPTED_KEY, "1"); } catch { /* ignore */ }
    setTosAccepted(true);
    setTosOpen(false);
  }

  async function reloadConfig() {
    const setting = await client.getSetting();
    patch({ setting });
    try {
      const payment = await client.getPayment();
      patch({ payment });
    } catch { /* 未登录/未完成支付时忽略 */ }
  }

  async function handleLineChange(host: string) {
    if (!host || switching) return;
    setSwitching(host);
    patch({ busy: true, error: "", msg: "" });
    try {
      client.selectLine(host);
      patch({ apiBase: client.apiBase });
      await reloadConfig();
      patch({ busy: false, msg: "已切换线路：" + host });
      // 换源浮层点完就关，反馈必须是 toast（设置页的 msg 卡片这时看不见）
      pushToast("已切换线路：" + host, "ok");
      setShowSource(false); // 生效后才关浮层：切换期间那一行转圈、其余行不可点
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast("切换线路失败：" + String(err).replace(/^Error: /, "").slice(0, 60), "err");
    } finally {
      setSwitching(null);
    }
  }

  async function loadDaily() {
    if (!member || state.busy) return;
    patch({ busy: true, error: "", msg: "" });
    try {
      const d = await client.getDaily(member.uid || "");
      setDaily(d);
      patch({ busy: false, msg: "签到活动已加载（点击签到才会真正签到）" });
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast("签到活动加载失败：" + String(err).replace(/^Error: /, "").slice(0, 60), "err");
    }
  }

  async function doCheckIn() {
    if (!member || !daily) return;
    patch({ busy: true, error: "", msg: "" });
    try {
      // 权威判定一：今天在官方签到记录里已 signed → 直接判失败（不依赖接口返回格式）
      if (signedToday(daily)) {
        pushToast("签到失败：今天已经签到过了", "err");
        const d = await client.getDaily(member.uid || "").catch(() => null);
        if (d) setDaily(d);
        patch({ busy: false });
        return;
      }
      // 执行签到（noAuth 无关，正常带凭证）
      const raw = await client.checkIn(member.uid || "", daily.daily_id || "");
      const res = (typeof raw === "string" ? { msg: raw } : (raw as { msg?: string; status?: string; coin?: number | string; exp?: number | string } | null)) || {};
      const text = String(res.msg || res.status || "");
      if (/已签|重复|失败|错误|未签|不存在/.test(text)) {
        pushToast("签到失败：" + text, "err");
      } else {
        // 成功：刷新会员数据并对比 JCoin 变化，给出具体奖励
        const coinBefore = Number(member.coin) || 0;
        let info = member;
        try {
          const rel = await authService.reloginFromStoredAccount();
          if (rel) { setMember(rel); info = rel; }
        } catch { /* 未记住账号则跳过自动刷新 */ }
        const gained = (Number(info.coin) || 0) - coinBefore;
        const extra = res.coin !== undefined && res.coin !== "" ? String(res.coin) : gained > 0 ? "+" + gained + " JCoin" : "";
        pushToast("签到成功" + (extra ? "，获得 " + extra : "") + "，会员数据已更新", "ok");
      }
      const d = await client.getDaily(member.uid || "").catch(() => null);
      if (d) setDaily(d);
      patch({ busy: false });
    } catch (err) {
      patch({ busy: false, error: String(err) });
    }
  }

  async function handleShuntChange(key: string) {
    if (!key || switching) return;
    setSwitching(key);
    patch({ busy: true, error: "", msg: "" });
    try {
      client.setImageShunt(key);
      await reloadConfig();
      patch({ busy: false, msg: "已切换图源：" + key });
      pushToast("已切换图源：" + key, "ok");
      setShowSource(false); // 同上：生效后才关浮层
    } catch (err) {
      patch({ busy: false, error: String(err) });
      pushToast("切换图源失败：" + String(err).replace(/^Error: /, "").slice(0, 60), "err");
    } finally {
      setSwitching(null);
    }
  }

  // 登录态唯一判据（有 token 即已登录）；member 只是「会员资料」，缺失/过期时后台自愈
  const logged = useLoggedIn();
  const availableLines = client.hostConfig?.jm3_Server || [];
  let currentHost = "";
  if (state.apiBase) { try { currentHost = new URL(state.apiBase).host; } catch { currentHost = ""; } }

  /**
   * 会话过期的一次性提示。用 ref 去重：并发的一串 401 只该弹一条，
   * 重新登录成功（authChanged 且不再是 stale）后重置，下一次过期还能再提醒。
   */
  const authWarnedRef = useRef(false);

  // 登录态变化（登录/登出/自动续期）→ 同步会员资料与「会话失效」标记
  useEffect(() => on("jm:authChanged", () => {
    setMember(sessionStore.memberInfo);
    setAuthStale(sessionStore.authStale);
    if (!sessionStore.authStale) { authWarnedRef.current = false; setAuthReason(""); setLoginError(""); }
  }), []);

  // 会话被服务端判死：提示一次 + 预填账号（密码不保存），设置页会直接摆出登录框
  useEffect(() => on("jm:authExpired", (detail) => {
    setAuthStale(true);
    // 服务端明确说过原因（未验证 / 被限流 / 封禁 / 记住的密码失效）就显示原因，别只丢一句「已过期」
    const reason = String(detail?.reason || "");
    if (reason) {
      setAuthReason(reason);
      // 把「下一步该做什么」也带出来：账号待验证 → 指向补验证入口；密码失效 → 指向核对办法
      const hint = loginFailureHint(reason);
      if (hint) setLoginHint(hint);
    }
    // 预填账号：memberInfo 在 dropInvalidSession 时已被清掉，得从「记住的账号」里取
    const name = String(sessionStore.account?.username || sessionStore.memberInfo?.username || "");
    if (name) setUsername((u) => u || name);
    if (!authWarnedRef.current) {
      authWarnedRef.current = true;
      pushToast(reason ? "登录已失效：" + reason : "登录已过期，请到「设置 → 官方账号登录」重新登录", "err");
    }
  }), []);

  // 注册验证码重发冷却（官方前端同样是 60 秒）：归零后按钮自动恢复
  useEffect(() => {
    if (resendLeft <= 0) return;
    const t = setTimeout(() => setResendLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [resendLeft]);

  /**
   * 主动检查会话是否已自然过期（本地 JWT exp 判定，见 core/jwt）：
   *   · 记住了账号 → 静默续期（与 401 走同一条单飞路径，不会重复登录）；
   *   · 没记住 → 直接标记失效，设置页摆出登录框，而不是等用户点到收藏才发现。
   * 启动时查一次，回前台再查一次（挂后台几天再回来，第一下操作就不必先失败一次）。
   */
  useEffect(() => {
    const check = () => {
      const token = sessionStore.token;
      if (!token || !isTokenExpired(token)) return;
      if (sessionStore.account) { void client.refreshSession(); return; }
      client.markSessionExpired();
    };
    check();
    const onVis = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // 有 token 但会员资料缺失或本地有效期已过 → 用记住的账号静默续期（没记住账号就等用户手动登录）
  useEffect(() => {
    if (!logged || !sessionStore.needsMemberRefresh()) return;
    if (!sessionStore.account) return;
    let alive = true;
    (async () => {
      // 必须先确保线路就绪，否则续期请求会以「API base 未初始化」直接失败
      try { if (!client.apiBase) await client.init(); } catch { return; }
      const info = await authService.reloginFromStoredAccount().catch(() => null);
      if (alive && info) setMember(info);
    })();
    return () => { alive = false; };
  }, [logged, member]);

  // 协议漂移检测：官方 /setting 的 jm3_version 与客户端常量不一致时提示
  // （APP_VERSION 参与 Tokenparam/Token 计算，官方改协议时客户端可能整体失效且此前毫无提示）
  // 数据源用 client.setting + jm:setting 事件：state.setting 只有手动点「初始化官方配置」才会有
  const [onlineProto, setOnlineProto] = useState(() => String(client.setting?.jm3_version || ""));
  useEffect(() => on("jm:setting", () => setOnlineProto(String(client.setting?.jm3_version || ""))), []);
  const protoDrift = Boolean(onlineProto) && !onlineProto.startsWith(APP_VERSION);
  useEffect(() => {
    if (protoDrift) console.warn("[jmd] proto drift: client=" + APP_VERSION + " server=" + onlineProto);
  }, [protoDrift, onlineProto]);

  function navTo(action: string) {
    // 切 tab 就是离开收藏/足迹的语境：把浮层收掉（否则它会一直挂在列表上方）
    setLibPanel(null);
    setLibBehind(false);
    // 先让当前 tab 的列表记下位置：下面那次 scrollTo(0,0) 会把它的 scroll 事件冲成 0
    emit("jm:saveListPos");
    setTab(action);
    window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
    setTimeout(() => emit("jm:nav", action), 80);
  }

  function goHome() {
    if (tab !== "home") {
      navTo("home");
      return;
    }
    /**
     * 已经在首页：先问一下"是不是有层盖在列表上"（详情 / 阅读器 / 搜索层）。
     *
     * 有层时这次点击**只负责退出**：不刷新内容、不回顶。以前这里无条件
     * `scrollTo(0,0)` + 刷新推荐，于是"在详情页点底栏首页"会把列表换成一批新的
     * 随机推荐并停在顶部 —— 与"列表位置丢失"在用户眼里是同一件事（docs/37）。
     * 真在列表页（没有层）时，仍然按老行为回顶 + 刷新。
     */
    const exit = { handled: false };
    emit("jm:exitToHome", exit);
    if (exit.handled) return;
    setLibPanel(null);
    setLibBehind(false);
    window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
    emit("jm:refreshHome");
  }

  function openSourcePanel() {
    // 立即响应：先弹出浮层，配置未就绪时后台补齐（页面加载不阻塞顶栏操作）
    setMenuOpen(false);
    setShowSource(true);
    if (!state.apiBase || !state.setting) {
      bootstrap().catch(() => { /* 浮层内显示配置占位 */ });
    }
  }

  /**
   * 一键测速并切换（换源浮层里的主动作）。
   * 复用启动时那套 client.autoSelectBest()：它会给所有线路与图源各发一次小请求，选最快的一组。
   * 返回一行给浮层显示的文案。
   */
  async function autoPickBest(): Promise<string> {
    patch({ busy: true, error: "", msg: "" });
    try {
      const ok = await client.autoSelectBest(true); // 手动测速必须真跑：新鲜记忆节流只挡冷启动的后台重复探测
      await reloadConfig();
      let host = "";
      try { host = client.apiBase ? new URL(client.apiBase).host : ""; } catch { host = ""; }
      const text = ok
        ? "已测速并切换到最快线路" + (host ? "：" + host : "")
        : "测速全部失败，已保留当前线路";
      patch({ busy: false, msg: text, apiBase: client.apiBase || state.apiBase });
      pushToast(text, ok ? "ok" : "err");
      return text;
    } catch (err) {
      const text = "测速失败：" + String(err).replace(/^Error: /, "").slice(0, 80);
      patch({ busy: false, error: String(err) });
      return text;
    }
  }

  async function openSettings() {
    setLibPanel(null);
    setLibBehind(false);
    // 进设置页同样离开列表：记下位置，回来才不会在顶部
    emit("jm:saveListPos");
    setTab("settings");
    window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
    // 同步 client 侧已就绪的配置快照（不重复 getSetting，避免覆盖已选好的图床域名）
    setState((s) => ({
      ...s,
      apiBase: client.apiBase || sessionStore.apiUrl || s.apiBase,
      setting: client.setting || s.setting
    }));
    // 官方赞助方案匿名也可读（uid=0）；已登录则带订单
    try {
      if (!client.apiBase) await client.init();
      const payment = await client.getPayment();
      setState((s) => ({ ...s, payment: payment || s.payment }));
    } catch { /* 未初始化成功时忽略，页面显示占位 */ }
  }

  /** 跳转到设置页（DnsGuide 组件监听 jm:gotoDns 自行滚动） */
  function openSettingsAndDns() {
    openSettings();
  }

  // 全局响应「去 DNS 配置」点击：DNS 行默认收起，先展开再滚动（展开 200ms，等它落地再滚）
  useEffect(() => {
    const h = () => {
      setDnsOpen(true);
      openSettingsAndDns();
      window.setTimeout(() => {
        document.getElementById("dns-guide-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 340);
    };
    return on("jm:gotoDns", h);
  }, []);

  // 设置页「诊断与线路」里点换源 → 复用顶栏同一个换源浮层（一个功能只有一套 UI）
  // 注意用 ref 转发：effect 只在挂载时注册一次，直接闭包会捕获首次渲染的 state，
  // 导致每次点都误判"配置未就绪"而重跑 bootstrap()。
  const openSourceRef = useRef(openSourcePanel);
  openSourceRef.current = openSourcePanel;
  useEffect(() => {
    const h = () => openSourceRef.current();
    return on("jm:openSource", h);
  }, []);

  /**
   * 两个栏的**单元上下文**：单元是纯函数（吃 ctx、吐节点），不认识 App 的内部状态。
   * 回调在这里组装 —— 所以"单元"能被单独测试、单独复用，而 App 不需要为它暴露 state。
   */
  const topCtx: TopBarCtx = {
    onToggleMenu: () => setMenuOpen((o) => !o),
    onOpenCache: () => { setMenuOpen(false); setShowCache(true); },
    onSearch: () => { setMenuOpen(false); navTo("search"); },
    onOpenSource: openSourcePanel
  };
  const navCtx: NavCtx = {
    tab,
    onHome: goHome,
    onCategories: () => navTo("categories"),
    onSearch: () => navTo("search"),
    onSettings: () => { void openSettings(); }
  };

  return (
    <div className={immersive ? "app immersive" : "app"}>
      <header className={"top-bar" + (scrolled ? " scrolled" : "")}>
        <div className="top-left">
          {renderChromeUnits(visibleChromeUnits(chrome, "topLeft"), TOP_LEFT_UNITS, topCtx, "topLeft")}
        </div>
        {/* 顶栏工具（缓存 / 搜索 / 换源）：顺序与显隐由 core/chromeLayout 决定。
            签到与线路详情都归设置页，避免同一功能两个入口 */}
        <div className="top-actions">
          {renderChromeUnits(visibleChromeUnits(chrome, "topActions"), TOP_ACTION_UNITS, topCtx, "topActions")}
        </div>
      </header>
      <main className="view-stack">
      <section className={tab === "settings" ? "settings-page" : "settings-page view-hidden"}>
      {state.error && (
        <div className="card err">
          {friendlyError(state.error)}
          {/\[network\]|\[timeout\]|fetch failed|Failed to fetch|network/i.test(state.error) && (
            <div style={{ marginTop: 8 }}>
              <button className="ghost" onClick={openSettingsAndDns}>去设置页配 DNS</button>
            </div>
          )}
        </div>
      )}
      {state.msg && <div className="card msg">{state.msg}</div>}

      {/* 自定义 UI：版面编排的**唯一**入口（抽屉里那条已按用户要求删除 —— 同一功能不留两个入口）。
          位置：设置页**最上方**（v3.13 调整）。原来它在最底部（当时的理由是"调外观不是日常项"），
          但用户的实际动线是"进设置就是为了调外观"，藏在最底部要点到底才看得见。
          放在这里还有一个副作用是好的：它是**唯一**的常驻入口，且进去之后能切到全部四个页面。
          ⚠️ 它落在 `state.error` / `state.msg` 两张**瞬时通知卡下面** —— 通知卡是"本机故障/操作反馈"，
          盖在自定义入口上面才是对的（把入口压到故障提示上，用户会先看到自己的设置入口而看不到错误）。 */}
      <p className="sectitle">自定义 UI</p>
      <div className="group">
        <button className="grow" onClick={() => openCustomUi("detail")}>
          <span>自定义 UI</span>
          <span className="v">4 个页面</span>
          <span className="chev">›</span>
        </button>
      </div>

      {/* 全局外观（圆角 / 字号 / 留白 / 强调色）：与「自定义 UI」正交 ——
          上面那条按**页面/区块**调结构与观感，这一条调**全局基准**。
          单独成组而不是并进上面那一组：两者的作用范围不同，并排放会让"到底改的是哪儿"更含糊。 */}
      <p className="sectitle">全局外观</p>
      <ThemeScaleEntry />

      {!logged && (
        <div className="card row">
          <button className="ghost" onClick={() => pushToast("登录后可查看收藏", "info")}><BookIcon size={16} /> 我的收藏</button>
          <button className="ghost" onClick={() => setLibPanel("history")}><ClockIcon size={16} /> 我的足迹</button>
        </div>
      )}
      {/*
        authStale 也要摆登录框：token 还在（会员资料仍显示）但会话已经死了，
        继续显示会员中心只会让用户以为「收藏坏了」，而不是「该重新登录了」。
      */}
      {!logged || authStale ? (
        regOpen ? (
          regStep === "verify" ? (
          <form className="card" onSubmit={handleRegisterConfirm}>
            <h2>邮箱验证</h2>
            <p className="muted">注册信息已提交。官方现在要求再验一次邮箱：请到 {reg.email.trim() || "注册邮箱"} 查收验证码（邮件里是一串数字，不是点链接）。</p>
            <label className="field">账号
              <input value={reg.username} maxLength={50} autoComplete="username" onChange={(e) => patchReg({ username: e.target.value })} />
            </label>
            <label className="field">验证码
              <input value={regCode} maxLength={10} inputMode="numeric" autoComplete="one-time-code" onChange={(e) => setRegCode(e.target.value)} />
            </label>
            <label className="field">账号密码
              <input type="password" value={reg.password} maxLength={50} autoComplete="current-password" onChange={(e) => patchReg({ password: e.target.value })} />
            </label>
            <div className="form-actions">
              <button type="button" className="ghost" onClick={() => setRegStep("form")}>返回注册</button>
              <button disabled={state.busy}>{state.busy ? "验证中…" : "验证"}</button>
            </div>
            <button type="button" className="ghost" style={{ marginTop: 8, width: "100%" }} disabled={state.busy || resendLeft > 0} onClick={handleResendCode}>
              {resendLeft > 0 ? resendLeft + " 秒后可重发验证码" : "没收到？重发验证码"}
            </button>
          </form>
          ) : (
          <form className="card" onSubmit={handleRegister}>
            <h2>会员注册</h2>
            <label className="field">用户名
              <input value={reg.username} maxLength={50} autoComplete="username" onChange={(e) => patchReg({ username: e.target.value })} />
            </label>
            <label className="field">密码
              <input type="password" value={reg.password} maxLength={50} autoComplete="new-password" onChange={(e) => patchReg({ password: e.target.value })} />
            </label>
            <label className="field">重新输入密码
              <input type="password" value={reg.password_confirm} maxLength={50} autoComplete="new-password" onChange={(e) => patchReg({ password_confirm: e.target.value })} />
            </label>
            <label className="field">EMAIL
              <input type="email" value={reg.email} placeholder="email" pattern="^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$" autoComplete="email" onChange={(e) => patchReg({ email: e.target.value })} />
            </label>
            <div className="field">性别
              <div className="gender-row">
                <label><input type="radio" name="gender" value="Male" checked={reg.gender === "Male"} onChange={() => patchReg({ gender: "Male" })} /> 男</label>
                <label><input type="radio" name="gender" value="Female" checked={reg.gender === "Female"} onChange={() => patchReg({ gender: "Female" })} /> 女</label>
              </div>
            </div>
            <label className="row"><input type="checkbox" checked={reg.adult} onChange={(e) => patchReg({ adult: e.target.checked })} /> 我保证我已满18岁</label>
            <label className="row"><input type="checkbox" checked={reg.terms} onChange={(e) => patchReg({ terms: e.target.checked })} /> 我同意使用条款和隐私政策</label>
            <div className="form-actions">
              <button type="button" className="ghost" onClick={() => { setRegStep("form"); setRegOpen(false); }}>返回登录</button>
              <button disabled={state.busy}>{state.busy ? "注册中…" : "注册"}</button>
            </div>
          </form>
          )
        ) : forgotOpen ? (
        <form className="card" onSubmit={handleForgot}>
          <h2>找回密码</h2>
          <p className="muted">填写注册时用的 EMAIL，官方会把重置密码的邮件发到那里。收不到先看垃圾箱，再等几分钟重试。</p>
          <label className="field">EMAIL
            <input type="email" value={forgotEmail} placeholder="email" autoComplete="email" onChange={(e) => setForgotEmail(e.target.value)} />
          </label>
          <div className="form-actions">
            <button type="button" className="ghost" onClick={() => setForgotOpen(false)}>返回登录</button>
            <button disabled={state.busy}>{state.busy ? "发送中…" : "发送重置邮件"}</button>
          </div>
        </form>
        ) : (
        <form className="card" onSubmit={handleLogin}>
          <h2>官方账号登录</h2>
          {authStale && (
            <p className="muted session-stale-hint">
              会话已过期，请重新登录（收藏 / 评论 / 购买都需要登录态；账号已预填，只需输入密码）
            </p>
          )}
          {authReason && <p className="muted session-stale-hint">自动续期失败：{authReason}</p>}
          {/* 服务端明确拒绝凭据时的补充说明：把"不是网络问题"和核对办法讲清楚 */}
          {loginHint && (
            <p className="muted session-stale-hint">
              {loginHint}{" "}
              <button
                type="button"
                onClick={() => { void openExternal("https://18comic.vip/"); }}
                style={{ background: "none", border: 0, padding: 0, color: "inherit", textDecoration: "underline", cursor: "pointer", font: "inherit" }}
              >
                打开官网
              </button>
            </p>
          )}
          <label className="field">账号
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
          </label>
          <label className="field">密码
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
          {/* 服务端原文贴在表单里：顶部错误卡在页面最上方，登录框这里滚动后往往看不到 */}
          {loginError && <p className="muted session-stale-hint" style={{ color: "#c4201d" }}>{loginError}</p>}
          <label className="row"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> 记住登录（本机保存账号，登录过期时自动续期；公用设备请取消）</label>
          {/* 注册后没验证就关了 App 的账号，登录会一直失败：给一个回来补验证码的入口 */}
          <p className="muted">
            注册后没验证，或提示账号需要验证？{" "}
            <button
              type="button"
              onClick={() => {
                const p = loadRegPending();
                // 预填优先级：暂存的注册信息 → 登录框里已经输入的账号；否则账号需要验证的人还得再背一遍用户名
                patchReg({ username: p?.username || username.trim(), email: p?.email || reg.email });
                setResendLeft(resendLeftOf(p));
                setLoginHint(""); setLoginError(""); setRegStep("verify"); setRegOpen(true); patch({ error: "", msg: "" });
              }}
              style={{ background: "none", border: 0, padding: 0, color: "inherit", textDecoration: "underline", cursor: "pointer", font: "inherit" }}
            >
              去填邮箱验证码
            </button>
          </p>
          <div className="form-actions">
            <button type="button" className="ghost" onClick={() => { setForgotEmail(username.includes("@") ? username.trim() : ""); setLoginHint(""); setLoginError(""); setForgotOpen(true); patch({ error: "", msg: "" }); }}>忘记密码</button>
            <button type="button" className="ghost" onClick={() => { setRegStep("form"); setLoginHint(""); setLoginError(""); setRegOpen(true); patch({ error: "", msg: "" }); }}>注册</button>
            <button disabled={state.busy}>{state.busy ? "登录中…" : "登录"}</button>
          </div>
        </form>
        )
      ) : (
        <div className="member-body">
          {/* 这个 div 的第一行原来是 <h2 className="member-title">会员中心（官方数据）</h2>。
              用户要求删掉：登录后这一整块本来就是"我的 / 账号"两组，标题只是把窗口名又念了一遍，
              白占一行高度。（`.member-title` 的 CSS 规则保留：它是通用样式，留着一条没人用的规则
              不造成任何行为差异，而删它会让这一轮的改动面变大。） */}
          <p className="sectitle">我的</p>
          <div className="group">
            <button className="grow" disabled={state.busy} onClick={() => setLibPanel("favorite")}>
              <span>收藏</span><span className="chev">›</span>
            </button>
            <button className="grow" disabled={state.busy} onClick={() => setLibPanel("history")}>
              <span>足迹</span><span className="chev">›</span>
            </button>
            <button className="grow" onClick={() => { setShowCache(true); }}>
              <span>离线缓存</span><span className="chev">›</span>
            </button>
          </div>

          <p className="sectitle">账号</p>
          <div className="group">
            <button className="grow" disabled={state.busy} onClick={() => setDailyOpen((o) => !o)} aria-expanded={dailyOpen}>
              <span>每日签到</span>
              <span className="v" style={signedToday(daily) ? { color: "var(--ok)" } : undefined}>
                {signedToday(daily) ? "已签到" : "今天还没签"}
              </span>
              <span className={"chev chev-toggle" + (dailyOpen ? " open" : "")}>›</span>
            </button>
            <Collapse open={dailyOpen}>
              <div className="grow-body">
                {daily ? (
                  <>
                    <p className="muted grow-note">
                      活动：{String(daily.event_name || "")} · 3天奖励 {String(daily.three_days_coin ?? "")}币/{String(daily.three_days_exp ?? "")}经验 · 7天奖励 {String(daily.seven_days_coin ?? "")}币/{String(daily.seven_days_exp ?? "")}经验
                    </p>
                    <button className="btn soft sm" disabled={state.busy} onClick={doCheckIn}>{state.busy ? "签到中…" : "立即签到"}</button>
                  </>
                ) : (
                  <button className="btn soft sm" disabled={state.busy} onClick={() => { void loadDaily(); }}>{state.busy ? "加载中…" : "加载签到活动"}</button>
                )}
              </div>
            </Collapse>
            <button className="grow" onClick={() => setAccountOpen((o) => !o)} aria-expanded={accountOpen}>
              <span>{fmt(member?.username)}</span>
              <span className="v">JCoin {fmt(member?.coin)}</span>
              <span className={"chev chev-toggle" + (accountOpen ? " open" : "")}>›</span>
            </button>
            <Collapse open={accountOpen}>
              <div className="grow-body">
                <div className="grid2 member-grid">
                  <span>等级：{fmt(member?.level)}</span>
                  <span>UID：{fmt(member?.uid)}</span>
                  <span>充能：{fmt(member?.charge)}</span>
                  <span>J罐：{fmt(member?.jar)}</span>
                  <span>经验：{fmt(member?.exp)}</span>
                  <span>无广告：{member?.ad_free ? "是" : "否"}</span>
                  <span>到期：{fmt(member?.ad_free_before)}</span>
                </div>
                <div className="row grow-actions">
                  <button className="btn soft sm" disabled={state.busy} onClick={() => officialAction("3充能兑换1天无广告", () => client.redeemAdFree("day"))}>3充能→1天无广告</button>
                  <button className="btn soft sm" disabled={state.busy} onClick={() => officialAction("1J罐兑换30天无广告", () => client.redeemAdFree("month"))}>1J罐→30天无广告</button>
                  <button className="btn soft sm" disabled={state.busy} onClick={() => officialAction("10000JCoin换1充能", () => client.buyCharge())}>JCoin→充能</button>
                  <button className="btn soft sm" disabled={state.busy} onClick={handleRefresh}>刷新会话</button>
                </div>
              </div>
            </Collapse>
          </div>

          <button className="btn soft" style={{ width: "100%" }} disabled={state.busy} onClick={handleLogout}>登出</button>
        </div>
      )}

      {/* 网络与内容过滤：都是默认收起的设置行，用不到就不占首屏 */}
      <p className="sectitle">网络与内容</p>
      <div className="group">
        <button className="grow" onClick={() => setDnsOpen((o) => !o)} aria-expanded={dnsOpen}>
          <span>DNS 加速</span>
          <span className={"chev chev-toggle" + (dnsOpen ? " open" : "")}>›</span>
        </button>
        <Collapse open={dnsOpen}>
          <div className="grow-body">
            <DnsGuide />
      <NetDiagPanel />
          </div>
        </Collapse>
        {logged && (
          <>
            <button className="grow" onClick={() => setTagOpen((o) => !o)} aria-expanded={tagOpen}>
              <span>标签屏蔽</span>
              <span className={"chev chev-toggle" + (tagOpen ? " open" : "")}>›</span>
            </button>
            <Collapse open={tagOpen}>
              <div className="grow-body">
                <TagBlockSetting />
              </div>
            </Collapse>
          </>
        )}
      </div>
      {state.payment && (
        <div className="card">
          <h2>官方赞助</h2>
          <p className="muted">赞助支持项目持续更新；选择方案并支付后权益自动生效。</p>
          {/* 价目行：名称在左、价格在右，行间一条发丝线。原来 4 个档位是 4 行同色小字堆在一起，
              读起来像免责声明、也没法比价。纯排版改动，出口按钮与跳转行为一个字没动。 */}
          <div className="plan-list">
            {(state.payment.plans || []).map((p) => (
              <div key={p.key} className="plan-row">
                <span>{p.name}</span>
                <span className="plan-price">USD {p.price}<i> / {p.days} 天</i></span>
              </div>
            ))}
          </div>
          <button onClick={() => { openExternal("https://comic18j-bibi.me/payment?link=homepage_icon"); }}>前往官方赞助页面</button>
        </div>
      )}

      </section>
      {tab !== "settings" && (
      <section className="browse-page">
      <ErrorBoundary label="内容页">
      {/*
        tab-stage：切 tab 时内容 140ms 淡入 + 底栏图标弹一下（v3.19）。
        key={tab} 让每次切换重建这一层 —— ContentView 本来就按 tab 换 key、整页重挂，
        多这一层不改变任何状态语义；动画只在「切 tab」发生，返回详情/退出阅读器不会重播。
        ⚠️ 只动 opacity：给整页加 transform 会给详情层/搜索层这些 fixed 子元素造 containing block。
      */}
      <div className="tab-stage" key={tab}>
      {tab === "home" && <ContentView key="home" />}
      {tab === "categories" && <ContentView key="categories" initialAction="categories" />}
      {tab === "search" && <ContentView key="search" initialAction="search" />}
      </div>
      </ErrorBoundary>
      </section>
      )}
      </main>

      {/* 底栏：单元顺序与显隐由 core/chromeLayout 决定（默认 = 首页 · 分类 · 搜索 · 设置） */}
      <nav className="bottom-nav">
        {renderChromeUnits(visibleChromeUnits(chrome, "nav"), NAV_UNITS, navCtx, "nav")}
      </nav>

      <div className={"menu-backdrop" + (menuOpen ? " open" : "")} onClick={() => setMenuOpen(false)} />
      <aside className={"side-drawer" + (menuOpen ? " open" : "")}>
        {/* 头部：图标 + 名称 + 版本（一眼看到装的是哪版、对的是哪版协议） */}
        <div className="drawer-head">
          <img className="menu-logo" src="./icons/icon-192.png" alt="JM极简版" />
          <div className="drawer-id">
            <div className="drawer-name">JM极简版</div>
            {/* 版本号 = 更新日志的常驻入口（v3.16）：日志默认只在升级后自动弹一次，
                全新安装不弹 —— 所以必须有个地方能随时翻出来。点它看这一版改了什么。 */}
            <button
              type="button"
              className="drawer-ver"
              aria-label={"查看更新日志 v" + LOCAL_VERSION}
              onClick={() => { emit("jm:showChangelog"); setMenuOpen(false); }}
            >v{LOCAL_VERSION} · 更新日志</button>
          </div>
        </div>
        <div className="drawer-body">
          <div className="drawer-sec">
            <h5>官方广告位</h5>
            <AdMenuBanner open={menuOpen} />
          </div>
          <div className="drawer-sec">
            <h5>支持</h5>
            <button className="ditem" onClick={() => openExternal("https://comic18j-bibi.me/payment?link=homepage_icon")}>
              <span>前往官方赞助页面</span><span className="v">↗</span>
            </button>
          </div>
          <div className="drawer-sec">
            <h5>设置</h5>
            <button className="ditem" onClick={() => setDark((d) => !d)}>
              <span>深色模式</span>
              <span className={"switch" + (dark ? " on" : "")} aria-hidden="true"><i /></span>
            </button>
            {/* 🔻 两行已按用户要求删除：
                · 「低配模式（关动效）」开关 —— 现代版 / 苹果版 / PC 版同一份源码，一处删除三个包一起生效。
                  （老内核仍然自动进低配，只是不再有手动覆盖入口。）
                · 「自定义 UI」快捷入口 —— 它与设置页里那条是**同一个功能两个入口**，
                  用户要求"左侧菜单栏的自定义UI按钮删了"。设置页那条仍在（且已提到最上方），
                  所以"配置项没有入口"这条不变量没有被破坏。 */}
            <button className="ditem" onClick={() => setTosOpen(true)}>
              <span>使用须知</span><span className="v">›</span>
            </button>
            {/* 协议漂移只作为版本行里的一句说明：它是"服务端换版了"的状态，不是本机故障，
                原来单独用红字报错渲染，用户会当成应用出错（2026-09-11 真机反馈）。 */}
            <p className="muted menu-note drawer-note">v{LOCAL_VERSION}（官方协议 {APP_VERSION}{protoDrift ? "，服务端已到 " + onlineProto : ""}{BUILD_VARIANT === "compat" ? " · 兼容包" : ""}）</p>
            {isDesktop ? <DesktopUpdate /> : <UpdateSection />}
            <button className="ditem repo-link" onClick={() => openExternal(REPO_URL)}>
              <span>GitHub 仓库</span><span className="v">↗</span>
            </button>
          </div>
        </div>
      </aside>
      <SourceSheet
        open={showSource}
        onClose={() => setShowSource(false)}
        // 配置未就绪时也要能手动换源：用官方图源 key 兜底（标题先占位，setting 到位后换成官方名）
        shunts={Array.isArray(state.setting?.app_shunts) && state.setting!.app_shunts!.length
          ? state.setting!.app_shunts!.map((s) => ({ key: String(s.key), title: String(s.title) }))
          : FALLBACK_SHUNT_KEYS.map((k) => ({ key: k, title: "图源 " + k }))}
        currentShunt={String(client.imageShunt || "1")}
        lines={availableLines}
        currentHost={currentHost}
        busy={state.busy}
        pendingKey={switching}
        onPickShunt={handleShuntChange}
        onPickLine={handleLineChange}
        onAutoTest={autoPickBest}
      />
      {cacheAnim.mounted && (<Suspense fallback={null}><CacheCenter onClose={() => setShowCache(false)} entering={cacheAnim.entering} closing={cacheAnim.closing} /></Suspense>)}
      {libAnim.mounted && libPanel && (
        <LibPage
          kind={libPanel}
          entering={libAnim.entering}
          closing={libAnim.closing}
          hidden={libBehind}
          onClose={() => { setLibPanel(null); setLibBehind(false); }}
          onOpenAlbum={(aid) => {
            // 这里**不关**浮层：只让它在详情渲染出来后藏到后面（隐藏由 jm:detailOpened 触发），
            // 于是从详情返回时回到的还是这份列表，而不是首页。
            // 藏的动作不能放在点击瞬间——那 120ms 里详情还没出来，中间会先露一下主页。
            // 先记下当前 tab 的列表位置：下面 setTab + scrollTo(0,0) 会把它冲成 0，
            // 详情页返回时首页就会"刚好停在顶部"（真机反馈过）。
            emit("jm:saveListPos");
            setTab("home");
            window.scrollTo(0, 0); // 两参数形式：WebView < 61 不支持字典签名
            setTimeout(() => emit("jm:openAid", String(aid)), 120);
          }}
        />
      )}
      {backHint && <div className="back-hint">再按一次返回退出</div>}
      <ToastHost />
      {/* 更新提示 / 更新日志（v3.16）：整屏浮层 + 返回键分层都收在这个组件里 */}
      <UpdateDialog ready={!ageGate} />
      <TosModal open={tosOpen} requireWait={!tosAccepted} onAccept={acceptTos} />
      {customUiAnim.mounted && (
        <Suspense fallback={null}>
        <CustomUiPage
          open
          initialPage={customUi.tab}
          entering={customUiAnim.entering}
          closing={customUiAnim.closing}
          onClose={() => setCustomUi((s) => ({ ...s, open: false }))}
        />
        </Suspense>
      )}
      {/* 缓存中心打开时确认页不抽走，只压到它下面当背板：缓存中心是淡入淡出的，
          抽走会让后面的主页在过渡期间露出来（真机反馈"打开和关闭都要跳过一下主页"） */}
      {ageGate && (
        <div className={"age-gate" + (cacheAnim.mounted ? " behind" : "")}>
          {/* 无网时的出口：右上角直达离线缓存（缓存中心只需本地 IDB，不依赖已初始化网络） */}
          {/* v3.17：原来这里是个 42×42 的纯图标方块，而它是**整屏唯一的元素**、
              没有任何文字说明"点它能干嘛"。改成带字的胶囊，并把图标降到 16px（内联小按钮那一档）。 */}
          <button className="age-cache" aria-label="离线缓存" onClick={() => setShowCache(true)}>
            <DownloadIcon size={16} />
            <span>离线缓存</span>
          </button>
          <div className="age-card">
            <img className="age-logo-img" src="./icons/icon-192.png" alt="JM极简版" />
            {/* v3.17：原来标题写的是 JMClient —— 而这个 App 在抽屉头、桌面窗口标题、清单里
                都叫「JM极简版」（另有包名 jm-client / appId dev.jmclient.app 两处只在内部用）。
                首屏用最少见的那个名字没有理由，统一成用户看惯的那个。 */}
            <h1>JM极简版</h1>
            <p className="age-warn">本站内容包含成人题材，仅供年满 18 周岁的成年人浏览。</p>
            <button className="age-confirm" disabled={gateBusy} onClick={confirmGate}>
              {gateBusy ? <><span className="mini-spin" />正在自动选择最快线路…</> : "我保证我已满18周岁，确认进入"}
            </button>
            <p className="age-tip">未满 18 岁请立即退出本应用</p>
          </div>
        </div>
      )}
    </div>
  );
}
