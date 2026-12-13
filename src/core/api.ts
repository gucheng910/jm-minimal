import { APP_VERSION, CONTENT_SECRET, FALLBACK_SHUNT_KEYS, HEAL_COOLDOWN_MS, LINE_FAIL_STREAK, LINE_PROBE_ROUNDS, NET_ETAG_ENABLED, NET_HEDGE_ENABLED, NET_HEDGE_MIN_MS, NET_SINGLE_FLIGHT_ENABLED, NET_SWR_ENABLED, TOKEN_SECRET, UI_KEYS } from "./constants";
import { aesEcbDecrypt, md5Hex } from "./crypto";
import { API_PATHS } from "./endpoints";
import { measureImage, measureImageByRange, measureImages, pickBestLine, pickFastestSource, type SpeedSample } from "./speed";
import { chooseLine, fetchNetworkFingerprint, loadHostConfig, pickLiveLine, selectionFresh } from "./host";
import { canTrust as canTrustHost, isCoolingDown as isHostCoolingDown, orderHosts, recordFailure as recordHostFailure, recordSuccess as recordHostSuccess } from "./hostHealth";
import { getMemCache, getMemCacheMeta, getStaleMemCache, invalidatePath, makeKey, setMemCache, singleFlight } from "./requestCache";
import { defaultEndpointRegistry } from "./net/endpoints";
import { Router } from "./net/router";
import { record as recordNetMetric } from "./net/metrics";
import { lineProbeRounds, netPolicy } from "./net/profile";
import { bookIdOf, mergeBookMeta, rememberSeries } from "./series";
import { emit } from "./bus";
import { sessionStore } from "./storage";
import { registerDnsHosts } from "./dnsClean";
import { fetchTextWithTimeout, fetchWithTimeout } from "./fetchTimeout";
import { dropUnpublished } from "./unpublished";
import type {
  AlbumDetail,
  AlbumSummary,
  ApiEnvelope,
  CategoriesPayload,
  DailyPayload,
  FavoritePayload,
  FavoriteToggleResult,
  ForumPayload,
  HostConfig,
  MemberInfo,
  PaymentPayload,
  ReadPayload,
  SearchResult,
  SettingConfig,
  TaskPayload,
  WatchHistoryPayload,
  AdSlotGroup,
  WeekFilterPayload,
  WeekPayload
} from "./types";

type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  method?: "GET" | "POST";
  body?: Query;
  json?: boolean;
  timeoutMs?: number;
  retries?: number;
  /** 登录等场景：不携带本地旧 Authorization/Cookie（避免服务端不签发新 token） */
  noAuth?: boolean;
  /** 登录/重登等场景：401 时不触发自动 relogin（防递归） */
  noRelogin?: boolean;
  /** 仅对参数稳定、变化慢的只读接口启用（毫秒）；如 getCategories/getWeek/getHotTags */
  cacheTtlMs?: number;
  /**
   * 允许 SWR：缓存过期时先返回旧数据，后台静默刷新（只给排行/分类这类变化慢的数据用）。
   * 默认关闭：详情/购买态这类"必须新鲜"的接口绝不能拿旧值糊弄。
   */
  swr?: boolean;
  /** 强制使用指定线路域名（解密失败自动换线 fallback 用） */
  host?: string;
  /**
   * 该请求是否可以安全重发（幂等）。
   * 默认：GET = true，其它方法 = false。
   *
   * 为什么必须显式区分：POST 打到的是写接口（收藏 / 购买 / 签到 / 发评论 / 兑换）。
   * 一次「失败」可能只是**响应**没回来，服务端其实已经受理并执行了；
   * 此时自动重发就是重复扣币、重复提交。用户手动再点一次是可见的重试，
   * 静默重发不是 —— 所以非幂等请求一律只发一次，除非调用方明确声明它幂等（如登录）。
   */
  idempotent?: boolean;
}

/** 请求失败原因分类。用属性标记而不是 Error 子类：`String(err)` 的文案必须保持不变（UI 直接展示它）。 */
type JmErrorKind = "business" | "network" | "timeout" | "decrypt" | "auth";
type JmError = Error & { jmKind?: JmErrorKind };

function markError(err: Error, kind: JmErrorKind): JmError {
  (err as JmError).jmKind = kind;
  return err as JmError;
}

function kindOf(err: unknown): JmErrorKind | undefined {
  return err instanceof Error ? (err as JmError).jmKind : undefined;
}

/** 单次网络尝试的结果（业务错误码也算「拿到了信封」，由上层判定；网络/解析失败才抛） */
interface AttemptResult {
  env: ApiEnvelope | null;
  ts: string;
  notModified: boolean;
  etag: string;
  lastModified: string;
  ms: number;
}

/** 走到哪条线上、走的是主线路还是 hedge 备份 —— 指标与日志用 */
type AttemptOutcome = AttemptResult & { host: string; via: "primary" | "hedge" };

/**
 * `business` 只代表"服务端明确拒绝（code !== 200）"，**不**代表凭据失效：
 * 限流（"操作太频繁"）、维护页、风控提示全都是 business。
 *
 * 只有「明确说用户名/密码不对」的文案才说明"记住的密码没用了"。
 * 不能把「账号」二字当凭据失效：账号待验证 / 被锁 / 被限流 的文案里也常带帐号/账号，
 * 原实现只要命中就清密码并静默 10 分钟 —— 用户明明只是没验证邮箱，却被当成密码错。
 */
const WRONG_PASSWORD_HINT = /无效的用户名|用户名和\/或密码|用户名或密码|密码错误|密碼錯誤|incorrect password|wrong password|invalid (?:username|password|credentials?)/i;
function isWrongPasswordError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return WRONG_PASSWORD_HINT.test(msg);
}

/** 服务端已经答复（`code !== 200`）——请求确实到达并被执行过，任何情况下都不得自动重发。 */
function businessError(env: ApiEnvelope): JmError {
  // 服务端的错误文案有两个字段：`msg`（多数接口）与 `errorMsg`（**登录类接口**）。
  // 只读 `msg` 的后果是「无效的用户名和/或密码」被吞成 `api error code=401`，
  // 再被 App 的 friendlyError 误判成网络错误 → 用户按"配 DNS"折腾半天（2026-10-22 真实发生）。
  const text = String(env.errorMsg || env.msg || "").trim();
  return markError(new Error("api error code=" + env.code + (text ? "：" + text : "")), "business");
}

const AD_PATHS = ["ad_content_all", "advertise_all"];

/** 单调时钟（毫秒）：测速只用它，系统时间被改也不会算出负耗时 */
function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/** 与阅读器同样的 [jmd] 前缀：Android release 包的 WebView console 会进 logcat，便于真机排障 */
function jlogApi(...args: unknown[]): void {
  try { console.log("[jmd]", ...args); } catch { /* ignore */ }
}

/** 图源预检的 HEAD 超时：只判"这个图床给不给这张图"，不需要等正文下完。放 4s 是因为
 *  它挡在首屏前面——超时就认为这个图床不可用，由镜像池兜底，不让用户干等。 */
/**
 * 正文图床预检（HEAD）的超时。
 *
 * 🚨 必须**明显小于** `READ_PREFLIGHT_BUDGET_MS`。原来是 4000ms > 预算 1500ms，
 * 于是"预算到点"成了常态而不是例外：HEAD 几乎总在开读之后才回来，
 * 被 preflightGen 当陈旧数据丢掉 —— 每次进阅读器白花一次 HEAD，而且永远等不到预检结论。
 * 现在 1200 < 1600：正常的图床（100~500ms 就回）能赶在预算内给出结论。
 */
const SOURCE_HEAD_TIMEOUT_MS = 1200;
/** 镜像池实测取图的超时（只在当前图床不可用时才走到这里） */
const SOURCE_PROBE_TIMEOUT_MS = 6000;
/** 图床镜像池缓存时长：hosts 不会每秒变，进几次阅读器不该反复问 /setting */
const HOST_POOL_TTL_MS = 10 * 60 * 1000;
/** /setting 的内存短缓存（30s）：启动/换源/选优会重复调，这个网络上每次 ~1s */
const SETTING_CACHE_TTL_MS = 30 * 1000;
/**
 * 进阅读器时**允许预检占用多久**（超过就先用原始 URL 开读，让页级重试/自愈去兜底）。
 *
 * 为什么必须有上限：`ensureReadableSource()` 的正常路径是 0~1 次 HEAD，但"当前图床挂了"
 * 那一档会变成 HEAD(≤4s) + N 次 /setting + N 张真实取图(≤6s) —— 全部挡在**首屏**前面。
 * 读者看到的就是"点了立即阅读，转圈十来秒才出第一页"。预检本来只是**画质/成功率**优化，
 * 不该让阅读等待：超时先开读，换源交给页级重试（`PAGE_FAIL_HEAL_MIN` 页失败会自动换源）。
 */
/** 预检总预算：给上面的 HEAD 留出"失败也要来得及"的余量 */
const READ_PREFLIGHT_BUDGET_MS = 1600;
/** 正文预取的有效期（详情页预取 → 用户点进阅读器；超过这个时间就当没有，重新取） */
const READ_PREFETCH_TTL_MS = 120_000;
/** 同时保留几条预取（只有详情页一条，留点余量给"返回再进另一话"） */
const READ_PREFETCH_MAX = 3;

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ""; }
}

/** 从任意 URL 里取 host（用于阅读器上报加载结果；容忍 blob:/data:） */
function hostOfUrlSafe(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname || u.host || "";
  } catch { return ""; }
}

/** 取 URL 的路径 + query：换图床时只换 host，保留原路径与签权参数 */
function pathOf(url: string): string {
  try { const u = new URL(url); return u.pathname + u.search; } catch { return ""; }
}

/** 只换主机、保留路径与 query（同一套 /media/photos 路径在镜像池各图床上是同一份内容） */
function swapHostKeepPath(url: string, host: string): string {
  try { const u = new URL(url); u.hostname = host; return u.toString(); } catch { return url; }
}

/**
 * 图床探针路径：**必须用真实正文图**，不是 /media/logo/new_logo.png。
 *
 * 为什么（2026-09-30 实测，见 jm-probe/JM加载慢-问题总结.md §3）：
 *  · logo 是静态文件，CDN 边缘直吐；正文图要走回源 + 解密，两者排名会整体错位
 *    —— key=2 的 logo 探针 2340ms 而正文只要 226ms（差 10 倍），
 *    express 的 logo 716ms 而正文 3843ms（差 17 倍，"官方源全挂时兜底到 express"那条路会让整本阅读卡死）。
 *  · 用 logo 挑源 = **主动避开正文最快的源**，并且会把"只能出 logo 不能出正文"的源判成可用。
 */
const PROBE_PHOTO_PATHS = ["/media/photos/400222/00001.webp"];
const PROBE_LOGO_PATH = "/media/logo/new_logo.png";

/**
 * 校验一个图床域名是否真能出**正文图**。
 * 用 <img> 真实解码而不是 fetch（no-cors 的 fetch 对 403/404 也会 resolve，会把"连得上但不给图"误判为可用）。
 * 用途：setting 里给的图床在部分网络下是死的，光信它就会一直"线路通、封面全白"。
 *
 * 正文路径整体取不到（样例图册被删等）时才退回 logo 复检——那时是"路径没了"而不是"图床死了"，
 * 退回旧判据总好过把可用图床判死。复检超时故意给得短：它只需要分辨 404 与"连不上"。
 */
async function imageHostOk(host: string, timeoutMs: number): Promise<boolean> {
  const h = String(host || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!h) return false;
  for (const path of PROBE_PHOTO_PATHS) {
    const samples = await measureImages(
      [{ label: "check", url: "https://" + h + path + "?t=" + Date.now() }],
      timeoutMs
    );
    if (samples.some((s) => s.ok)) return true;
  }
  const fallback = await measureImages(
    [{ label: "check", url: "https://" + h + PROBE_LOGO_PATH + "?t=" + Date.now() }],
    Math.min(timeoutMs, 1500)
  );
  return fallback.some((s) => s.ok);
}

export class JMClient {
  apiBase = "";
  private selecting: Promise<boolean> | null = null;
  /** 测速是否正在跑（与 selecting 不同：selecting 兑现后仍非空，用它可以区分"在跑"与"跑完过"） */
  private selectingBusy = false;
  /** 本次会话是否由 restoreBestSelection 从新鲜记忆恢复了选优结果（后台重测节流的判据之一） */
  private restoredBest = false;
  /** 本次会话测出的网络出口指纹（见 core/host.fetchNetworkFingerprint）：选优记忆的复用判据 */
  private sessionFingerprint = "";
  /** >0 表示当前处于测速/探测流程内部，期间的失败不计入线路劣化（见 noteLineFailure） */
  private probing = 0;
  /** 连续网络层失败次数（业务错误码 / 服务端已答复不计） */
  private netFailStreak = 0;
  private lastHealAt = 0;
  /** 端点健康表与路由：线路/图床共用同一张表（图床经 hostHealth 走 image 种类），hedge/熔断/指标都从这里来 */
  private registry = defaultEndpointRegistry;
  private router = new Router(defaultEndpointRegistry);
  /** SWR 后台刷新的在途 key（同一 key 不重复触发） */
  private swrInflight = new Set<string>();
  /** hedge 连续胜出计数：备份线路连赢两次才切全局线路（单次胜出可能只是抖动） */
  private hedgeWinStreak = 0;
  /** 图床镜像池缓存 + 上次预检选中的图床（下次预检优先试它） */
  private hostPool: { at: number; hosts: string[] } = { at: 0, hosts: [] };
  /** /setting 短缓存：key = 图源 key（不同图源给的 img_host 不同） */
  private settingCache = new Map<string, { at: number; cfg: SettingConfig }>();
  private preferredHost = "";
  private initPromise: Promise<string> | null = null;
  /**
   * 正文预取：key = `话id@图源`（图源不同 = 页 URL 完全不同，绝不能串用）。
   * 详情页落地后先发一次 `/comic_read`，用户点「立即阅读」时直接兑现 → 阅读器不再转圈等首包。
   * 只保留最近几条（见 READ_PREFETCH_MAX）；被 `getRead` 消费后即删除，避免"读到旧图源"。
   */
  private readPrefetch = new Map<string, { at: number; promise: Promise<ReadPayload> }>();
 /** relogin 单飞锁：并发 401 只触发一次登录 */
 private reloginPromise: Promise<MemberInfo | null> | null = null;
  /**
   * 最近一次自动续期失败的原因（服务端文案/网络原因），随 jm:authExpired 一起播给 UI。
   * 为什么需要：原来只播「登录已过期」，账号未验证/被限流/被封禁这些**服务端明确说了原因**的情况，
   * 用户也只会看到一句过期，根本不知道自己该去验证邮箱还是等一会（2026-12-13 用户提问）。
   */
 private lastAuthFailureReason = "";
  /**
   * 最近一次自动续期失败的类别：business = 服务端明确拒绝（密码/账号状态），
   * network/timeout = 网络问题。refreshSession 据此决定要不要把会话判死 ——
   * 网络差不能把人踢下线，服务端明确拒绝才值得摆登录框。
   */
  private lastReloginFailureKind: JmErrorKind | "" = "";
  /** 登出世代号：clearAuth/登出时递增，在途重登落盘前核对，防止「点了退出又被自动重登复活」 */
  private authEpoch = 0;
  /** 自动重登失败退避截止时刻：失败后窗口内直接判失败，不再每个 401 都重打一次登录 */
  private reloginBackoffUntil = 0;
  /** 图床候选池在途请求（单飞）：并发进阅读器不重复打 N×key 的 /setting */
  private candidateHostsPromise: Promise<string[]> | null = null;
  /** 阅读器预检代际：预算到点/新一次预检开始时递增，旧预检回来的结果不再改全局图源状态 */
  private preflightGen = 0;
  /** 同秒 Token 签名 MD5 缓存 + 解密密钥记忆 */
  private md5Cache = new Map<string, string>();
  private decryptHitSecret: string | null = null;
  hostConfig: HostConfig | null = null;
  setting: SettingConfig | null = null;
  express = false;
  imageShunt = (() => {
    try { return sessionStorage.getItem("imageSource") || "1"; }
    catch { return "1"; }
  })();

  async init(excludeLine = "線路5"): Promise<string> {
    if (this.apiBase) return this.apiBase;
    if (!this.initPromise) {
      this.initPromise = this.doInit(excludeLine).catch((err) => {
        this.initPromise = null; // 允许失败后重试
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInit(excludeLine: string): Promise<string> {
    const host = await loadHostConfig();
    this.hostConfig = host;
    // 线路端点登记进健康表：hedge 选备份、熔断、指标都读这张表（图床由 hostHealth 走同一张表的 image 种类）
    this.registry.seed(host.jm3_Server.map(([h]) => h), "api");
    // 桌面端：把官方线路域名注册进内置 DNS 清洗池（早于任何业务请求）
    registerDnsHosts(host.jm3_Server.map(([h]) => h));
    /**
     * 选线路：**先并行探活，谁先应答用谁**；一个都不应答才退回随机（与改造前一致）。
     *
     * 原来这里是纯随机 `chooseLine(host, excludeLine)`，隐患是线路表里有各自的 Cloudflare 前置域名，
     * 某条在某网络上完全建不起连接时（实测 `www.cdngwc.net` 就是），随机挑中它 = 整个会话所有请求
     * 全部超时，登录也显示"网络连接失败"。探活是 4 条并发、谁先回谁赢，正常情况下只多花最快那条
     * 线路的一个往返；而在 18+ 门上它由 `core/prewarm` 提前跑掉，用户点确认时已经选好。
     */
    const candidates = host.jm3_Server.filter(([, name]) => name !== excludeLine).map(([h]) => h);
    const live = await pickLiveLine(candidates);
    const hostName = live || chooseLine(host, excludeLine);
    if (live) jlogApi("init: 探活选中线路 " + live + (live === chooseLine(host, excludeLine) ? "" : "（随机选择会挑到别的那条）"));
    this.apiBase = "https://" + hostName + "/";
    sessionStore.apiUrl = this.apiBase;
    return this.apiBase;
  }

  selectLine(hostOrBase: string) {
    // 统一强制 https：拒绝 http 混合内容（页面 https → 请求 http 会被浏览器拦截）
    let base = hostOrBase.trim();
    if (!/^https?:\/\//i.test(base)) base = "https://" + base;
    if (!base.startsWith("https://")) base = "https://" + base.replace(/^https?:\/\//i, "");
    base = base.replace(/\/+$/, "") + "/";
    this.apiBase = base;
    sessionStore.apiUrl = this.apiBase;
    // 通知外壳同步“当前线路”显示（自动测速/手动切换都走这里）
    if (typeof window !== "undefined") {
      emit("jm:lineChanged");
    }
  }

  setImageShunt(key: string | number) {
    this.imageShunt = String(key);
    this.express = String(key) === "0";
    try { sessionStorage.setItem("imageSource", this.imageShunt); } catch { /* ignore */ }
  }


  /** 恢复上次最优选择（6h 内直连，跳过启动测速）；成功返回 true */
  async restoreBestSelection(): Promise<boolean> {
    try {
      const raw = localStorage.getItem(UI_KEYS.autoSelectCache);
      if (!raw) return false;
      const saved = JSON.parse(raw) as { host?: string; shunt?: string; imgHost?: string; ts?: number; fp?: string };
      if (!saved.host || !saved.shunt) return false;
      // 记忆里的图床可能已经失效（官方换源 / 代理挂掉）：先验一张图，坏了就走完整测速。
      // 不验的话恢复出来的正是"线路能通、封面全白"那种状态（老设备冷启动白封面十几秒的根因）
      if (saved.imgHost && !(await imageHostOk(saved.imgHost, 4000))) return false;
      // express(0) 不再作为自动选优结果（正文图被 CDN 重置，见 runAutoSelect 注释）：
      // 旧缓存里还是 0 就判无效，重新测速挑一个官方源，避免"封面能出、正文全黑"。
      if (String(saved.shunt) === "0") return false;
      // 网络指纹判据（借鉴 Hentai-Park）：带指纹的记忆只在同一出口 IP 复用，换网立刻作废；
      // 旧记忆没有指纹时回落 TTL。指纹测不出且存量带指纹 → 判不可信，走完整测速。
      const fp = await fetchNetworkFingerprint(saved.host);
      this.sessionFingerprint = fp;
      if (!selectionFresh(saved.fp || "", saved.ts || 0, fp, Date.now())) return false;
      this.selectLine(saved.host);
      this.setImageShunt(saved.shunt);
      await this.getSetting();
      this.restoredBest = true;
      return true;
    } catch {
      return false;
    }
  }

  private saveBestSelection() {
    try {
      localStorage.setItem(UI_KEYS.autoSelectCache, JSON.stringify({
        host: this.apiBase.replace(/^https?:\/\//, "").replace(/\/$/, ""),
        shunt: this.imageShunt,
        imgHost: String(this.setting?.img_host || ""),
        ts: Date.now(),
        fp: this.sessionFingerprint
      }));
    } catch { /* ignore */ }
  }

  /** 上次自动选优的记忆是否仍可直接复用：指纹优先（同出口即新鲜）、旧缓存回落 TTL（见 host.selectionFresh），与 restoreBestSelection 同一把尺 */
  private bestCacheFresh(): boolean {
    try {
      const raw = localStorage.getItem(UI_KEYS.autoSelectCache);
      if (!raw) return false;
      const saved = JSON.parse(raw) as { ts?: number; fp?: string };
      return selectionFresh(saved.fp || "", saved.ts || 0, this.sessionFingerprint, Date.now());
    } catch { return false; }
  }

  /** 启动自动选优：并发测速官方线路 + 各图源图床，应用最快线路与图源（每次会话只执行一次）。
   *  force=true 绕过新鲜记忆节流（手动测速、线路劣化自愈用）；默认（冷启动后台纠偏）时，
   *  记忆新鲜且本次会话正按它恢复运行就直接复用，不再重复跑整套探测——那套探测要跑十几次
   *  业务请求，且测速落定会触发 jm:setting 让封面整屏重刷（每次冷启动都闪一下）。
   *  线路真的变坏时由劣化自愈强制重测兜底（noteLineFailure 传 force），不依赖这次后台探测。 */
  autoSelectBest(force = false): Promise<boolean> {
    if (!force && this.restoredBest && this.bestCacheFresh()) return Promise.resolve(true);
    // force 手动测速必须真跑一遍：成功结果会驻留在 selecting 上（给非 force 的
    // 重复调用当缓存用），不先清掉的话点「一键测速」就是假成功、零探测（2026-12-12 审查）；
    // 正在跑（selectingBusy）时不清，复用在途那次即可。
    if (force && !this.selectingBusy) this.selecting = null;
    if (!this.selecting) {
      this.selecting = this.runAutoSelect()
        .catch(() => false)
        .then((ok) => {
          // 全失败时不缓存，允许稍后重试（老设备/弱网冷启动第一次很容易全超时：
          // 修之前失败结果会被永久缓存，整个会话只能一直用默认图源 1 —— 封面全部加载不出来的根因之一）
          if (!ok) this.selecting = null;
          return ok;
        });
    }
    return this.selecting;
  }

  private async runAutoSelect(): Promise<boolean> {
    // 测速期间不计入"线路劣化"（这里的失败是"正在比较各条线路"，不代表当前线路坏了），
    // 否则弱网下一轮测速就能把自己的自愈触发起来
    this.probing += 1;
    this.selectingBusy = true;
    try {
      return await this.runAutoSelectInner();
    } finally {
      this.probing -= 1;
      this.selectingBusy = false;
    }
  }

  private async runAutoSelectInner(): Promise<boolean> {
    const servers = this.hostConfig?.jm3_Server || [];
    if (servers.length === 0) return false;
    // 图源清单来自 setting：没就绪时只有 express 一个候选源，测不出东西就只能停在死图床
    if (!this.setting) { try { await this.getSetting(); } catch { /* 尽力而为 */ } }
    // 1) 线路测速：真实业务接口 /setting + 每线多轮取中位数（见 measureLines 的实测依据）
    const lineSamples = await this.measureLines(servers.map(([host]) => host));
    // 线路没有 express 概念（tag 就是主机名，不会是 "0"）：官方 cn 声明线路优先，其次最快（见 pickBestLine）
    const bestLine = pickBestLine(lineSamples);
    let anyOk = false;
    if (bestLine) {
      this.selectLine(String(bestLine.tag || ""));
      anyOk = true;
    }
    // 2) 图源图床测速（快速通道 + 官方图源1..N）
    const keys: string[] = ["0"];
    for (const s of this.setting?.app_shunts || []) {
      const k = String(s.key ?? "");
      if (k && !keys.includes(k)) keys.push(k);
    }
    // 兜底表只在 setting 没给出任何图源时补位：那时没有别的候选源可测。
    // setting 正常时不再并上它——那会为不存在的 key 多发 N 次 /setting，全压在冷启动上。
    if (keys.length <= 1) {
      for (const k of FALLBACK_SHUNT_KEYS) { if (!keys.includes(k)) keys.push(k); }
    }
    const hostByKey = await Promise.all(keys.map(async (key) => {
      let host = "";
      try { host = await this.probeImageHost(key); } catch { host = ""; }
      host = host.replace(/^https?:\/\//, "");
      if (!host && key === "0") host = "cn-ms.jmapiproxy2.cc";
      return { key, host };
    }));
    // 用真实正文图（<img> 解码）测速，理由见 PROBE_PHOTO_PATHS：
    // logo 探针会主动避开正文最快的源，还会把"只能出 logo 不能出正文"的源判成可用。
    const okHosts = new Set<string>();
    const samples = await this.measureShuntHosts(hostByKey);
    for (const s of samples) { if (s.ok) okHosts.add(s.url.replace(/^https?:\/\//, "").split("/")[0]); }
    // 官方正常图源优先于 express（0）。实测（小米 4W / 2026-09-11）：express 图床（cn-ms.*）
    // 对 /media/logo/new_logo.png 返回 200，对正文 /media/photos/*.webp 直接 ERR_CONNECTION_RESET。
    // 只按"能不能出图 + 快不快"挑，express 必然胜出 → 封面正常、整本正文全黑。
    // 所以：官方源里有任何一个可用就不用 express，express 只在官方源全挂时兜底。
    // 选源规则收在 core/speed.pickFastestSource：官方源优先于 express（0），按 tag 精确取 key，
    // 不再用 host 反查（host 带尾斜杠/重复时反查会失败或串行）
    const bestImg = pickFastestSource(samples, "0");
    if (bestImg && bestImg.tag !== undefined) { this.setImageShunt(String(bestImg.tag)); anyOk = true; }
    // 3) 用选定线路 + 图源刷新配置（图床随之更新），并记住本次最优选择
    await this.getSetting().catch(() => { /* ignore */ });
    // 3.5) 图床兜底：setting 给出的 img_host 在部分网络下是死的，
    //      光信它就会一直"线路通、封面全白"。测速已经验过的源里换一个真能出图的。
    const applied = String(this.setting?.img_host || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (applied && !okHosts.has(applied) && !(await imageHostOk(applied, 4000))) {
      const alt = hostByKey.find((p) => p.host && p.host !== applied && p.key !== "0" && okHosts.has(p.host))
        || hostByKey.find((p) => p.host && p.host !== applied && okHosts.has(p.host));
      if (alt) {
        this.setImageShunt(alt.key);
        await this.getSetting().catch(() => { /* ignore */ });
        anyOk = true;
      }
    }
    // 只有真正选到可用线路/图源才写缓存：否则会把"全失败时的默认值"当成最优存下来，
    // 之后 restoreBestSelection 会把死图源直接恢复回来（2026-09-11 老设备封面全白的另一半原因）
    if (anyOk) {
      // 记住本次的网络出口指纹：下次同网络直接复用这套选优结果，换网再重测（见 fetchNetworkFingerprint）
      this.sessionFingerprint = (await fetchNetworkFingerprint(this.apiBase)) || this.sessionFingerprint;
      this.saveBestSelection();
    }
    return anyOk;
  }

  /**
   * 线路测速：每线 LINE_PROBE_ROUNDS 轮**真实 /setting**，取中位数。返回可直接喂 pickFastestSource 的样本。
   *
   * 两处都是实测结论（见 jm-probe/JM加载慢-问题总结.md §2）：
   *  · 单次采样在 ±200ms 抖动面前就是抽签：p50 只差 37ms 的两条线路，单轮差值能在 4~132ms 之间翻，
   *    20 轮模拟里选中最优的正确率只有 30%；而选错的代价被 TTL 放大成好几十分钟。
   *  · 测速对象不能用 /static/jmapp3apk/version.json：静态文件是 CDN 边缘直吐、不需要回源，
   *    与业务接口的排名会整体错位（实测某线路 version.json 排名第 1、/setting 实测最慢）。
   *    所以这里直接打业务路径、并带上 Token 签名（与业务请求同一条链路，含服务端解密）。
   */
  private async measureLines(hosts: string[]): Promise<SpeedSample[]> {
    const times = new Map<string, number[]>();
    const cnHosts = new Set<string>();
    // 轮数按网络档位收缩（Wi-Fi 3 轮、4G/3G 2 轮、2G/省流 1 轮）：测速自己也是流量
    const rounds = Math.max(1, Math.min(LINE_PROBE_ROUNDS, lineProbeRounds()));
    for (let round = 0; round < rounds; round++) {
      // 同一轮内所有线路并发（串行会把"并发"的差别算进单线耗时）
      const one = await Promise.all(hosts.map(async (host) => ({ host, r: await this.probeLineOnce(host) })));
      for (const { host, r } of one) {
        if (!r) continue;
        if (r.cn) cnHosts.add(host);
        const arr = times.get(host);
        if (arr) arr.push(r.ms); else times.set(host, [r.ms]);
      }
    }
    const out: SpeedSample[] = hosts.map((host) => {
      // 只按成功的轮次算中位数：超时/失败不参与，否则一次超时会把一条好线路判死
      const arr = (times.get(host) || []).slice().sort((a, b) => a - b);
      const ok = arr.length > 0;
      return {
        label: host,
        tag: host,
        url: "https://" + host + "/" + API_PATHS.setting,
        ms: ok ? arr[Math.floor(arr.length / 2)] : 0,
        ok,
        cn: cnHosts.has(host)
      };
    });
    return out.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
  }

  /** 单次线路探测：强制指定线路打业务接口，失败返回 null（不重试、不缓存）。
   *  cn = 该线路是否为官方声明的大陆专属线路（is_cn=1 且 cn_base_url 恰好指向它），供选线优先（见 speed.pickBestLine） */
  private async probeLineOnce(host: string): Promise<{ ms: number; cn: boolean } | null> {
    const t0 = nowMs();
    try {
      const cfg = await this.request<SettingConfig>(
        API_PATHS.setting,
        { app_img_shunt: this.imageShunt, t: Math.floor(Date.now() / 1000) },
        // host 指定线路 → request() 的"解密失败换线"兜底不会介入，测到的就是这条线的时间
        { host, retries: 0, timeoutMs: 4000, cacheTtlMs: 0 }
      );
      const cnBase = String(cfg?.cn_base_url || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
      return { ms: Math.round(nowMs() - t0), cn: cfg?.is_cn === 1 && cnBase === host };
    } catch {
      return null;
    }
  }

  /**
   * 图床测速：对每个候选图床用**真实正文图**探测（见 PROBE_PHOTO_PATHS）。
   * 正文路径整体取不到时退回 logo 复测一遍——那时是"样例图册没了"而不是"所有图床都挂了"，
   * 退回旧判据只是回到改动前，总好过测不出源、把会话钉在默认图床上。
   */
  private async measureShuntHosts(hostByKey: Array<{ key: string; host: string }>): Promise<SpeedSample[]> {
    const usable = hostByKey.filter((p) => p.host);
    if (usable.length === 0) return [];
    const stamp = String(Date.now());
    const probe = async (path: string) => Promise.all(usable.map(async (p) => {
      const url = "https://" + p.host + path + "?t=" + stamp;
      // 先 Range 探针（只拉一小段验真图，不必整图下回来）；判断不了（无 CORS 头）才回落 <img> 全量测
      const ranged = await measureImageByRange(p.key, url, 4000, p.key);
      return ranged ?? measureImage(p.key, url, 5000, p.key);
    })).then((list) => list.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1)));
    for (const path of PROBE_PHOTO_PATHS) {
      const samples = await probe(path);
      if (samples.some((s) => s.ok)) return samples;
    }
    return probe(PROBE_LOGO_PATH);
  }

  /**
   * 线路劣化自愈：连续 LINE_FAIL_STREAK 次**网络层**失败（业务错误码、服务端已答复的不算）就重测一次。
   * 触发在请求的 catch 里，所以必须是非阻塞的：调用方那次请求照常失败返回，
   * 换到的新线路/图源由 selectLine 的 jm:lineChanged 与 getSetting 的 jm:setting 驱动 UI 刷新。
   */
  private noteLineFailure(): void {
    this.netFailStreak += 1;
    if (this.netFailStreak < LINE_FAIL_STREAK) return;
    this.netFailStreak = 0;
    const now = Date.now();
    if (this.selectingBusy || now - this.lastHealAt < HEAL_COOLDOWN_MS) return;
    this.lastHealAt = now;
    // 正常路径下 autoSelectBest 每次会话只跑一次（selecting 兑现后仍非空），自愈必须显式放行它
    this.selecting = null;
    void this.autoSelectBest(true).catch(() => false); // 自愈：记忆再新鲜也不能挡住对已劣化线路的处置
  }

  /** 本会话内 key → 图床域名。autoSelectBest 一次冷启动可能跑 2~3 遍，每次都把 N 个 key 全问一遍是纯浪费 */
  private shuntHostCache = new Map<string, string>();
  /** `this.setting` 是哪一次 app_img_shunt 拿到的（用于"当前源直接取 img_host"那条短路） */
  private settingForShunt = "";

  /**
   * 探测指定图源 key 的图床地址（只读，不改变当前图源）。
   *
   * ⚠️ 这是 **N+1 请求**：每个 key 一次 /setting。冷启动测速 4 个源 = 4 次额外业务请求，
   * 全压在首屏路径上。所以加了两级短路：
   *   ① 当前图源直接取 `setting.img_host` —— 它就在手边，不必再问一次；
   *   ② 本会话内存表命中 —— 同一会话内图床域名不会变，别为第 2、3 次 autoSelectBest 重复付费。
   * **跨会话持久缓存故意不做**：图床域名会轮换，把旧域名钉住一天会让活源被判死，
   * 代价（选不到可用源）远大于收益（省几次请求）。
   */
  async probeImageHost(key: string | number): Promise<string> {
    const k = String(key);
    if (this.settingForShunt === k) {
      const cur = String(this.setting?.img_host || "");
      if (cur) {
        registerDnsHosts([cur]);
        this.shuntHostCache.set(k, cur);
        return cur;
      }
    }
    const hit = this.shuntHostCache.get(k);
    if (hit) return hit;
    const cfg = await this.request<SettingConfig>(API_PATHS.setting, {
      app_img_shunt: k,
      t: Math.floor(Date.now() / 1000)
    });
    const host = String(cfg?.img_host || "");
    registerDnsHosts([host]); // 桌面端：该图床域名注册进清洗池（探测即注册）
    if (host) this.shuntHostCache.set(k, host);
    return host;
  }

  finishFastTrack() {
    if (!this.express) return;
    this.express = false;
    this.imageShunt = "1";
    try { sessionStorage.setItem("imageSource", "1"); } catch { /* ignore */ }
  }

  private md5Cached(input: string): string {
    let h = this.md5Cache.get(input);
    if (!h) {
      h = md5Hex(input);
      if (this.md5Cache.size > 64) this.md5Cache.clear();
      this.md5Cache.set(input, h);
    }
    return h;
  }

  buildHeaders(ts: string, noAuth = false): Record<string, string> {
    const headers: Record<string, string> = {
      Tokenparam: ts + "," + APP_VERSION,
      Token: this.md5Cached(ts + TOKEN_SECRET)
    };
    if (!noAuth) {
      const token = sessionStore.token;
      if (token) headers.Authorization = "Bearer " + token;
      const info = sessionStore.memberInfo;
      if (info && info.s) headers.Cookie = "AVS=" + info.s;
    }
    return headers;
  }

  private decryptPayload<T>(ts: string, urlPath: string, env: ApiEnvelope): T {
    if (env == null || typeof env.data !== "string") return env?.data as T;
    const isAd = AD_PATHS.some((p) => urlPath.includes(p));
    const base = [TOKEN_SECRET, CONTENT_SECRET];
    // 上次成功的密钥优先，减少平均解密尝试次数
    const secrets = this.decryptHitSecret ? [this.decryptHitSecret, ...base.filter((s) => s !== this.decryptHitSecret)] : base;
    for (const secret of secrets) {
      const key = this.md5Cached(isAd ? secret : ts + secret);
      try {
        const plain = aesEcbDecrypt(env.data, key);
        const parsed = JSON.parse(plain) as T;
        this.decryptHitSecret = secret;
        return parsed;
      } catch {
        // try next key
      }
    }
    throw markError(new Error("api decrypt failed"), "decrypt"); // 不再静默返回密文（调用方会误判为空）
  }

  private cleanQuery(params?: Query): Query {
    const out: Query = {};
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== null && v !== undefined && v !== "") out[k] = v;
    }
    if (!("lang" in out)) out.lang = sessionStore.lang || "TW";
    return out;
  }

  /**
   * 自动续期：仅当本地记住账号且业务请求返回 401/403 时，单飞登录一次后重发。
   * login 自身带 noRelogin（防递归）；每个请求最多触发一次（attempt===0）。
   */
  private autoRelogin(): Promise<MemberInfo | null> {
    if (this.reloginPromise) return this.reloginPromise;
    this.reloginPromise = this.doAutoRelogin().finally(() => { this.reloginPromise = null; });
    return this.reloginPromise;
  }

  /**
   * 会话已被服务端判死（401 且没有可用的续期路径）：标记 + 广播一次。
   * 重复调用不会重复通知（并发的一串 401 只该弹一次提示）。
   */
 markSessionExpired(): void {
    // 把「为什么被判死」一起播出去：调用方拿不到原因时是空串，UI 退回通用文案
    const reason = this.lastAuthFailureReason;
    this.lastAuthFailureReason = "";
    if (sessionStore.authStale) {
      // 已经处于「需重新登录」：原因有更新就再播一次（登录框里的说明跟着换），不重复标记
      if (reason) emit("jm:authExpired", { reason });
      return;
    }
    sessionStore.markAuthStale();
    emit("jm:authExpired", { reason });
  }

  /**
   * 服务端拒绝了本地凭据（401 续期失败 / 空体 403）：清掉失效 token，按游客重试。
   *
   * 为什么必须清：jm 对过期 Bearer 回 **403 空体**，而 App 只把"信封 code=401"当会话失效，
   * 于是旧 token 一直带着，连公开接口（推荐/设置）都被拒 → 进来就是"网络连接失败"，
   * 且不会自愈（2026-12-13 真机踩到）。清掉后公开接口立刻恢复，写操作则提示重新登录。
   */
  private dropInvalidSession(): void {
    if (!sessionStore.token) return;
    jlogApi("auth: 服务端拒绝凭据，清除本地会话后以游客身份重试");
    // 403 空体没有任何服务端文案：兜底一个原因，别让 UI 只显示「登录已过期」
    if (!this.lastAuthFailureReason) this.lastAuthFailureReason = "服务端拒绝了本地会话，需要重新登录";
    sessionStore.clearSessionKeepAccount(); // 只清 token/会员资料，保留记住的账号，便于重新登录
    this.markSessionExpired(); // 标记 + 广播：设置页直接把登录框摆出来
  }

  /**
   * 主动续期（启动/回前台发现本地 token 已过期时用）。
   * 走与 401 相同的单飞路径，避免和并发请求各触发一次登录；失败不抛。
   * 返回是否真的换到了新会话。
   */
  async refreshSession(): Promise<boolean> {
    if (!sessionStore.account) return false;
    try {
      const ok = Boolean(await this.autoRelogin());
      if (ok) return true;
      /**
       * 换票失败：只有**服务端明确拒绝**（密码错/账号待验证/被限）才判会话死；
       * 网络/超时保留 token —— 信号差时把人踢下线，等他回到有网的地方还得重登一次，
       * 而且这次「登出」完全没有服务端依据。
       */
      if (this.lastReloginFailureKind === "business") this.dropInvalidSession();
      return false;
    } catch { return false; }
  }

  /** 清除「上次续期失败原因」（登录成功后调用，避免陈年旧原因泄漏到下一次提示） */
  clearAuthFailureReason(): void {
    this.lastAuthFailureReason = "";
    this.lastReloginFailureKind = "";
  }

  /**
   * 写操作（收藏/取消收藏）成功后让 `/album` 的 30s 只读缓存失效。
   * 不做的话：重新进详情/书级补全会命中收藏**之前**的快照，红心回弹 ——
   * 用户看到的就是「收藏只在本地生效」（与购买态那条是同一类问题，见 requestCache 的注释）。
   */
  invalidateAlbumCache(): void {
    invalidatePath(API_PATHS.album);
  }

  /** 登出/清登录态时调用：让在途的自动重登作废（落盘前核对世代号），并清掉单飞。 */
  bumpAuthEpoch(): void {
    this.authEpoch += 1;
    this.reloginPromise = null;
    this.reloginBackoffUntil = 0;
    this.clearAuthFailureReason(); // 登出后旧原因不能泄漏到下一次登录失效提示
  }

  /**
   * 当前登录身份的作用域（缓存键用）：未登录为 "anon"，已登录为 token 的短哈希。
   * 没有它时 A 账号看过的专辑（含 purchased 已购态）会以同一条目给 B/登出后的人看
   * （2026-12-12 审查的跨账号串数据）；saveAuth/clearAuth 时 clearMemCache 再兜底层。
   */
  private authScope(): string {
    const t = sessionStore.token;
    return t ? "u" + md5Hex(t).slice(0, 8) : "anon";
  }

  private async doAutoRelogin(): Promise<MemberInfo | null> {
    const account = sessionStore.account;
    // 密码为空 = 上一次已被服务端判无效（见下面的 credential 分支），没有可自动重试的凭据
    if (!account || !account.password) return null;
    // 退避窗口内不再重试：密码被改/被限时，每个顺序 401 都重打一次完整登录
    // 会把账号打到限流锁定（2026-12-12 审查）；网络抖动则短窗后自愈。
    if (Date.now() < this.reloginBackoffUntil) return null;
    const epoch = this.authEpoch;
    try {
      const data = await this.request<MemberInfo & { jwttoken?: string }>(
        API_PATHS.login,
        { username: account.username, password: account.password },
        // 登录是幂等的（重复登录只是再签发一次会话），允许重试：续期失败会让整个会话掉线
        { method: "POST", noAuth: true, noRelogin: true, idempotent: true }
      );
      if (!data.jwttoken) {
        // 服务端回了 200 但没有 token（风控页/异常信封）：记原因并退避，别让每个 401 都再打一次登录
        this.lastReloginFailureKind = "business";
        this.lastAuthFailureReason = "登录响应异常：服务端没有签发新会话";
        this.reloginBackoffUntil = Date.now() + 60 * 1000;
        return null;
      }
     // 期间用户已登出（世代号变了）：作废这次重登，不许把登录态/记住密码写回来
     if (epoch !== this.authEpoch) return null;
      this.reloginBackoffUntil = 0;
      this.lastReloginFailureKind = "";
      this.lastAuthFailureReason = "";
     sessionStore.saveAuth(data.jwttoken, data as MemberInfo);
      sessionStore.account = { username: account.username, password: account.password };
      return data as MemberInfo;
   } catch (err) {
      const rawText = String(err instanceof Error ? err.message : err ?? "")
        .replace(/^api error code=\d+\s*[：:]\s*/, "")
        .replace(/^Error:\s*/, "")
        .trim()
        .slice(0, 80);
      if (kindOf(err) === "business" && isWrongPasswordError(err)) {
        // 服务端明确拒绝（密码错误/账号受限）：继续重试只会把账号打到锁定——
        // 清掉记住的密码并长退避，用户重新登录时再写回。
        // 只清密码、保留用户名：登录框要预填（原来是连账号一起清，导致「账号已预填」是假的）
        sessionStore.account = { username: account.username, password: "" };
        this.reloginBackoffUntil = Date.now() + 10 * 60 * 1000;
        this.lastReloginFailureKind = "business";
        this.lastAuthFailureReason = "记住的密码已失效" + (rawText ? "：" + rawText : "");
      } else if (kindOf(err) === "business") {
        /**
         * ⚠️ 其余 business（限流 / 维护页 / 风控）**不是**"密码错"。
         * 原实现一律按凭据失效处理 —— 清掉「记住密码」+ 全局静默退避 10 分钟：
         * 服务端只是抖了一下，用户就被静默登出，而且这 10 分钟里收藏 / 评论 / 购买
         * 全部静默失败（每个 401 都直接 return null），下次冷启动也不再自动登录。
         * 按"瞬时拒绝"处理：保留 account，60s 后允许再试。
        */
       this.reloginBackoffUntil = Date.now() + 60 * 1000;
        this.lastReloginFailureKind = "business";
        this.lastAuthFailureReason = rawText || "服务端拒绝了自动续期";
     } else {
       // 网络/超时类：短窗退避后允许再试（换线/恢复网络后自愈）
       this.reloginBackoffUntil = Date.now() + 60 * 1000;
        this.lastReloginFailureKind = kindOf(err) === "timeout" ? "timeout" : "network";
        this.lastAuthFailureReason = "网络异常，自动续期失败";
     }
      // 重登失败不清理本地会话：保留旧 token，等待用户手动刷新，避免无故登出
      return null;
    }
  }

  request<T>(apiPath: string, params?: Query, options: RequestOptions = {}): Promise<T> {
    // 同 key 并发 GET 合流（single-flight）：详情页 + 预取 + 多组件同时挂载时只打一次。
    // POST 不参与：写接口的并发语义不同（收藏 / 购买 / 评论），禁止合流。
    const method = options.method || "GET";
    const idempotent = options.idempotent ?? method === "GET";
    if (NET_SINGLE_FLIGHT_ENABLED && method === "GET" && idempotent) {
      const key = "sf::" + this.authScope() + "::" + makeKey(apiPath, this.cleanQuery(params) as Record<string, unknown>)
        + "|h=" + (options.host || "") + "|t=" + (options.cacheTtlMs || 0) + "|a=" + (options.noAuth ? 1 : 0);
      return singleFlight(key, () => this.requestInner<T>(apiPath, params, options));
    }
    return this.requestInner<T>(apiPath, params, options);
  }

  /**
   * 单次网络尝试（一个 host 一次往返）。
   *
   * 把「建 URL / 签名 / 发请求 / 解析信封」收成原子操作，是 hedge 的前提：
   * 路由层可以拿同一个函数分别打主线路与备份线路。业务错误码（code!==200）**不抛** ——
   * 它证明「这条线是活的」，交给上层判定；网络/超时/解析失败才抛（由健康表记失败）。
   */
  private async attemptOnce(
    host: string,
    apiPath: string,
    query: Query,
    rawParams: Query | undefined,
    method: "GET" | "POST",
    options: RequestOptions,
    timeoutMs: number,
    ifNoneMatch: string
  ): Promise<AttemptResult> {
    const startedAt = nowMs();
    const ts = String(Math.floor(Date.now() / 1000));
    const base = host ? "https://" + host + "/" : this.apiBase;
    const url = new URL(apiPath, base);
    const headers = this.buildHeaders(ts, Boolean(options.noAuth));
    if (ifNoneMatch) headers["If-None-Match"] = ifNoneMatch;

    let body: BodyInit | null = null;
    if (method === "GET") {
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    } else if (options.json) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(rawParams || {});
    } else {
      const form = new FormData();
      for (const [k, v] of Object.entries(rawParams || {})) {
        if (v !== null && v !== undefined) form.append(k, String(v));
      }
      body = form;
    }

    // credentials 始终 include：登录响应也可能 Set-Cookie（如 PHPSESSID），
    // 登录/重登的 noAuth 不再 omit，避免丢失服务端会话 Cookie。
    // 超时走 fetchTextWithTimeout：预算覆盖响应头**与正文读取**两段
    // （涓流正文不再无限挂死）；老内核没有 AbortController 时自动退化为 Promise.race。
    const resp = await fetchTextWithTimeout(url.toString(), {
      method,
      headers,
      body,
      credentials: "include",
      referrerPolicy: "no-referrer"
    }, timeoutMs);
    const ms = Math.round(nowMs() - startedAt);
    const etag = String(resp.headers && typeof resp.headers.get === "function" ? resp.headers.get("etag") || "" : "");
    const lastModified = String(resp.headers && typeof resp.headers.get === "function" ? resp.headers.get("last-modified") || "" : "");
    // 条件请求命中：内容没变，304 没有正文，上层直接复用旧数据
    if (resp.status === 304) return { env: null, ts, notModified: true, etag, lastModified, ms };

    let env: ApiEnvelope;
    try {
      env = JSON.parse(resp.text) as ApiEnvelope;
    } catch {
      // 响应非 JSON（HTML 错误页 / 502 网关 / CORS 拒绝等）：
      // 5xx 是「这条线/网关死了」的证据，必须打 network 标记走重试+换线+自愈，
      // 否则死线路整会话粘滞（2026-12-12 审查）。非幂等 POST 仍由下方
      // `if (!idempotent) break` 先行拦截，不会因这个标记被重发。
      const status = resp.status;
      const msg = "api parse failed: host=" + host + " status=" + status + " body=" + (resp.text.slice(0, 80) || "(empty)");
      // 403 空体 = 服务端拒了这次凭据/请求（jm 对失效 Bearer 就回这个，不带 JSON 信封）：
      // 标记成 auth，让上层做"清会话 + 游客重试"的自愈，而不是让整个 App 一直显示网络失败。
      if (status === 403) throw markError(new Error(msg), "auth");
      throw status >= 500 ? markError(new Error(msg), "network") : new Error(msg);
    }
    return { env, ts, notModified: false, etag, lastModified, ms };
  }

  /** SWR 后台静默刷新：失败不打扰用户（旧数据已上屏），同一 key 不重复触发 */
  private revalidateInBackground<T>(apiPath: string, params: Query | undefined, options: RequestOptions): void {
    const key = "swr::" + this.authScope() + "::" + makeKey(apiPath, this.cleanQuery(params) as Record<string, unknown>);
    if (this.swrInflight.has(key)) return;
    this.swrInflight.add(key);
    void this.requestInner<T>(apiPath, params, { ...options, swr: false })
      .catch(() => { /* 静默：旧数据已经在屏幕上 */ })
      .finally(() => { this.swrInflight.delete(key); });
  }

  private async requestInner<T>(apiPath: string, params?: Query, options: RequestOptions = {}): Promise<T> {
    if (!this.apiBase) throw new Error("API base 未初始化，请先调用 init()");
    const method = options.method || "GET";
    /** 幂等请求才允许自动重发；非幂等（默认所有非 GET）只发一次 */
    const idempotent = options.idempotent ?? method === "GET";
    const maxAttempts = Math.max(1, options.retries ?? (idempotent ? 3 : 1));
    // 弱网（2g/3g/省流）下把超时放宽一点：慢网超时多半是"真的在慢慢传"，不是线路坏
    const timeoutMs = Math.round((options.timeoutMs ?? 15000) * netPolicy().apiTimeoutScale);
    const cacheTtl = method === "GET" ? options.cacheTtlMs || 0 : 0;
    let lastErr: unknown = null;
    /** 最后一次失败的类别（循环外做线路级 fallback 时要用：network/timeout 才换线路） */
    let lastKind: string | undefined;
    /** 401 续期后的重发次数：它是「换张证再试一次」，不消耗网络重试预算（否则预算=1 时会空手退出） */
    let authReplayLeft = 1;

    // 内存缓存命中（只读、参数稳定的接口）；键必须带身份作用域，
    // 否则上个账号的 purchased 等登录态相关字段会串给下个账号（见 authScope）。
    const scope = this.authScope();
    const query = this.cleanQuery(params);
    const cacheKey = cacheTtl > 0 ? scope + "::" + makeKey(apiPath, query as Record<string, unknown>) : "";
    /** 过期但可复用的旧数据（ETag/304 命中时直接返回它） */
    let stale: { data: T } | null = null;
    /** 本次请求是否带 If-None-Match（有旧数据 + 有 ETag 才带） */
    let ifNoneMatch = "";
    if (cacheKey) {
      const hit = getMemCache<T>(cacheKey);
      if (hit !== null) return hit;
      const staleEntry = getStaleMemCache<T>(cacheKey);
      if (staleEntry) {
        // SWR：先给旧数据，后台静默刷新（调用方显式 opt-in；详情/购买态永远不开）
        if (NET_SWR_ENABLED && options.swr && !options.host) {
          this.revalidateInBackground<T>(apiPath, params, options);
          return staleEntry.data;
        }
        // 条件请求：只有带 ETag 才有意义；没有就整份重取（与改造前一致）
        if (NET_ETAG_ENABLED && method === "GET" && !options.host) {
          const meta = getMemCacheMeta(cacheKey);
          if (meta && meta.etag) {
            ifNoneMatch = meta.etag;
            stale = { data: staleEntry.data };
          }
        }
      }
    }

    const baseUrl = options.host ? "https://" + options.host + "/" : this.apiBase;
    /** 403 自愈后：本轮请求改用游客身份（不再带 Authorization/Cookie） */
    let dropAuth = false;
    for (let attempt = 0; attempt < maxAttempts;) {
      const attemptOptions: RequestOptions = dropAuth ? { ...options, noAuth: true } : options;
      try {
        const baseHost = hostOf(baseUrl);
        /**
         * hedge 的启用条件（缺一不可）：
         *   · 幂等 GET（POST 绝不并发备份，避免重复下单 / 重复收藏）；
         *   · 不是 fallback 递归（options.host 已指定）；
         *   · 线路表里确实还有另一条线（否则没有备份可发）；
         *   · 只在第一次尝试时 hedge：重试阶段再 hedge 就变成 2×N 请求风暴。
         */
        const lines = this.hostConfig ? this.hostConfig.jm3_Server.map(([h]) => h).filter(Boolean) : [];
        const backupHost = attempt === 0 && NET_HEDGE_ENABLED && idempotent && method === "GET" && !options.host && lines.length > 1
          ? this.router.pickBackup("api", [baseHost])
          : null;

        let used: AttemptOutcome;
        if (backupHost) {
          const hedged = await this.router.runWithHedge(
            (h) => this.attemptOnce(h, apiPath, query, params, method, attemptOptions, timeoutMs, ifNoneMatch),
            {
              kind: "api",
              hosts: lines,
              primary: baseHost,
              backup: backupHost,
              hedgeDelayMs: Math.max(NET_HEDGE_MIN_MS, this.router.hedgeDelayMs(baseHost, "api"))
            }
          );
          used = { ...hedged.result, host: hedged.host, via: hedged.via };
          if (hedged.via === "hedge") {
            this.hedgeWinStreak += 1;
            jlogApi("hedge: " + baseHost + " 未按时回包，由 " + hedged.host + " 顶替");
            // 连赢两次才切全局线路：单次胜出可能只是抖动，切来切去反而更慢
            if (this.hedgeWinStreak >= 2) {
              this.hedgeWinStreak = 0;
              this.selectLine("https://" + hedged.host + "/");
            }
          } else {
            this.hedgeWinStreak = 0;
          }
        } else {
          const one = await this.attemptOnce(baseHost, apiPath, query, params, method, attemptOptions, timeoutMs, ifNoneMatch);
          used = { ...one, host: baseHost, via: "primary" };
          // 非 hedge 路径也要喂健康表：p90/评分从这里积累，hedge 延迟才能自适应
          this.router.markSuccess(baseHost, "api", one.ms);
        }
        recordNetMetric({ ts: Date.now(), kind: "api", host: used.host, ok: true, ms: used.ms, via: used.via });
        // 真机排障：慢请求落 logcat（adb logcat -s Capacitor/Console | findstr jmd）
        if (used.ms >= 600) jlogApi("api slow " + apiPath + " host=" + used.host + " via=" + used.via + " " + used.ms + "ms");

        // 304：内容没变，复用旧数据并把 TTL 续上（必须显式回传 ETag，否则下次又会整份重下）
        if (used.notModified) {
          if (stale && cacheKey) {
            setMemCache(cacheKey, stale.data, cacheTtl, ifNoneMatch ? { etag: ifNoneMatch } : undefined);
            this.netFailStreak = 0;
            return stale.data;
          }
          // 没有旧数据可复用（罕见竞态）：清掉条件头，按普通请求重来
          ifNoneMatch = "";
          throw markError(new Error("[network] 304 without cached body"), "network");
        }

        const env = used.env;
        if (!env) throw markError(new Error("api parse failed: empty envelope"), "network");
        if (env.code !== 200) {
          // 真机排障：登录被拒时把服务端 code/文案打进 logcat（WebView console → adb logcat），
          // 这样用户说「登不上」时有证据区分「凭据错 / 限流 / 接口变更」，而不是只剩感受。
          if (apiPath === API_PATHS.login) jlogApi("login rejected code=" + env.code + " msg=" + String(env.errorMsg || env.msg || "").slice(0, 80));
          // 自动续期：仅业务请求（非 noAuth/noRelogin）触发一次，且**不消耗网络重试预算**
          if (authReplayLeft > 0 && !options.noAuth && !options.noRelogin && env.code === 401) {
            const rel = await this.autoRelogin();
            if (rel) { authReplayLeft -= 1; continue; } // 用新 token 重发，attempt 不变
          }
          /**
           * 401 且续期没成功（没记住账号 / 重登被拒）= 会话已经死了。
           * 标记 + 广播一次：设置页据此直接摆出「请重新登录」，
           * 而不是让用户对着「收藏操作失败，请重试」去猜。
           */
          if (env.code === 401 && !options.noAuth && !options.noRelogin) this.dropInvalidSession();
          throw businessError(env);
        }
        const result = this.decryptPayload<T>(used.ts, apiPath, env);
        // 任意一话的 /album 都带回整本书的 series[]：顺手种入「话 → 书」映射（足迹/缓存合并用）
        if (apiPath === API_PATHS.album && result && typeof result === "object" && !Array.isArray(result) && "id" in (result as object)) {
          rememberSeries(result as unknown as AlbumDetail);
        }
        if (cacheTtl > 0 && cacheKey) {
          // 只有服务端真的给了协商头才落 meta；否则覆盖会清掉旧的 ETag（net-cache 的约定）
          const meta = used.etag || used.lastModified
            ? { etag: used.etag || undefined, lastModified: used.lastModified || undefined }
            : undefined;
          setMemCache(cacheKey, result, cacheTtl, meta);
        }
        // 这一次请求走通了当前线路：清掉劣化计数（连续失败要求是"连着的"）
        this.netFailStreak = 0;
        /**
         * 鉴权请求成功 = 会话其实还活着：把之前那次「已失效」判定作废。
         * 典型误判来源是某条线路回了个假 401；不清的话设置页会一直摆着登录框。
         */
        if (sessionStore.authStale && !options.noAuth && sessionStore.token) {
          sessionStore.clearAuthStale();
          emit("jm:authChanged");
        }
        return result;
      } catch (caught) {
        // 网络错误打上 [network] 标记（区别于业务 api error），便于 UI 提示「检查网络或线路」。
        // 注意不要给 catch 参数重新赋值（no-ex-assign）：另起一个局部量，语义更清楚。
        let err: unknown = caught;
        if (kindOf(err) === undefined && err instanceof TypeError && !(err instanceof DOMException)) {
          err = markError(new TypeError("[network] " + (err.message || "fetch failed")), "network");
        } else if (kindOf(err) === undefined && err instanceof DOMException && err.name === "AbortError") {
          err = markError(new DOMException("[timeout] 请求超时", "AbortError"), "timeout");
        }
        lastErr = err;
        const kind = kindOf(err);
        lastKind = kind;
        // 真机排障：失败的接口/原因落 logcat（成功侧在下面 api slow 里）
        if (this.probing === 0 && !options.host) {
          jlogApi("api fail " + apiPath + " kind=" + (kind || "unknown") + " " + String(err).slice(0, 140));
        }
        // 只有网络层失败才进指标（业务错误码是「服务端答复了」，不是线路坏）
        if (kind === "network" || kind === "timeout") {
          const badHost = hostOf(baseUrl);
          recordNetMetric({ ts: Date.now(), kind: "api", host: badHost, ok: false, ms: 0, err: String(err).slice(0, 100) });
          this.router.markFailure(badHost, "api", String(err).slice(0, 120));
        }
        // 线路劣化自愈：连续多次**网络层**失败（不是业务错误码）说明当前线路节点在抽风，
        // 后台重测一次换线。测速/探测自身的失败不算（options.host 或 probing>0），否则会自激。
        if (this.probing === 0 && !options.host && (kind === "network" || kind === "timeout")) this.noteLineFailure();
       /**
        * 凭据被拒（空体 403）：清掉失效会话，用**游客身份**重发一次。
        * 只对幂等 GET 做（写操作不能换成"未登录"再重放，语义会变）；
        * 不消耗 attempt 预算，因此不会变成三次重复。
        */
       if (kind === "auth" && idempotent && !options.noAuth && !dropAuth && authReplayLeft > 0 && Boolean(sessionStore.token)) {
         authReplayLeft -= 1;
          /**
           * 先试「换票」：jm 对失效 Bearer 回空体 403，但**同样回 403 的还可能是**
           * 账号状态（未验证 / 被限）或 WAF —— 直接清会话会把「其实还能换票」的会话判死，
           * 用户还只会看到一句无原因的「登录已过期」（2026-12-13 追问时发现的逻辑漏洞）。
           * 换票成功就带新票重发；失败才降级游客，并把失败原因广播给 UI。
           */
          const refreshed = await this.autoRelogin();
          if (refreshed) continue;
          dropAuth = true;
          this.dropInvalidSession();
          continue;
        }
        // 解密失败说明命中异常节点：跳出本线重试循环，交给线路级 fallback
        if (kind === "decrypt") break;
        // 服务端已经答复过（业务错误码）：请求确实被执行了，绝不重发
        if (kind === "business") break;
        // 非幂等请求：网络层失败也不自动重发（见 RequestOptions.idempotent 的说明）
        if (!idempotent) break;
        const retryable = kind === "timeout" || kind === "network";
        attempt += 1;
        if (!retryable || attempt >= maxAttempts) break;
        // 网络类错误指数退避 + 抖动
        const delay = Math.min(500 * Math.pow(2, attempt - 1), 5000) + Math.random() * 200;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    // 线路级 fallback：当前线路节点异常时依次尝试其它官方线路。
    // **只对幂等请求**开（2026-12-12 审查）：200 信封已到达 = 服务端已执行过，
    // 解不开只是响应侧问题；对购买/收藏 toggle/评论等非幂等 POST 逐线重发
    // 等于重复扣币/重复提交（toggle 还会被翻回去）。非幂等时把解密失败如实抛给用户。
    if (idempotent && !options.host && this.hostConfig && lastErr instanceof Error && lastErr.message === "api decrypt failed") {
      const deadHost = hostOf(this.apiBase);
      for (const [altHost] of this.hostConfig.jm3_Server) {
        if (!altHost || altHost === deadHost) continue; // 当前死线本身不重复打
        try {
          return await this.requestInner<T>(apiPath, params, { ...options, host: altHost, retries: 1, cacheTtlMs: 0 });
        } catch { /* 下一线路 */ }
      }
    }
    /**
     * 线路级 fallback（**网络/超时**，2026-10-22 新增）：当前线路整条不可达时换一条再打一次。
     *
     * 改造前这里只处理 `api decrypt failed`（"命中异常节点"），网络层失败则是直接抛给界面 ——
     * 于是选到死线路时，登录页永远只显示"网络连接失败"，而且下一次请求还打在同一个死线路上。
     *
     * 顺序：先并行探活挑一条活线路（`pickLiveLine`，谁先应答谁赢），再把这一次请求打到它上面。
     * - 只对**幂等**请求这么做：POST（登录/注册/购买）绝不重发，避免重复建会话/重复下单；
     * - `host` 已指定（说明这次本来就是 fallback 尝试）时不再递归；
     * - 挑选成功会顺手 `selectLine` 换过去，后续请求都走新线路。
     */
    if (!options.host && this.hostConfig && idempotent && (lastKind === "network" || lastKind === "timeout")) {
      const dead = hostOf(this.apiBase);
      const alts = this.hostConfig.jm3_Server.map(([h]) => h).filter((h) => h && h !== dead);
      const live = await pickLiveLine(alts);
      if (live) {
        jlogApi("线路失效（" + lastKind + "）：改走 " + live + " 重试 " + apiPath);
        // 先用真实业务请求验（递归成功）再切全局线路：pickLiveLine 只证明
        // 「有 HTTP 响应」（ captive portal 的 200、WAF 的 403 也算赢），在验证前
        // selectLine 会把整个会话钉到一条业务不通的新线上等 5 分钟劣化冷却（2026-12-12 审查）。
        const result = await this.requestInner<T>(apiPath, params, { ...options, host: live, retries: 1, cacheTtlMs: 0 });
        this.selectLine("https://" + live + "/");
        return result;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async getSetting(): Promise<SettingConfig> {
    /**
     * 短缓存（30s，按图源 key 区分）：getSetting 在启动/换源/选优里会被调好几次，
     * 这个网络上每次 ~1s —— 缓存把重复请求直接省掉；图源切换时 key 变了自然重新取。
     */
    const cached = this.settingCache.get(this.imageShunt);
    if (cached && Date.now() - cached.at < SETTING_CACHE_TTL_MS) {
      this.setting = cached.cfg;
      this.settingForShunt = String(this.imageShunt);
      return cached.cfg;
    }
    const cfg = await this.request<SettingConfig>(API_PATHS.setting, {
      app_img_shunt: this.imageShunt,
      t: Math.floor(Date.now() / 1000)
    });
    this.setting = cfg;
    this.settingCache.set(this.imageShunt, { at: Date.now(), cfg });
    // 记下"这份 setting 是按哪个图源要的"：probeImageHost 的短路①②都靠它判断能不能直接用
    this.settingForShunt = String(this.imageShunt);
    // 桌面端：当前图床域名注册进清洗池（封面/正文镜像请求随之受益）
    registerDnsHosts([cfg.img_host as string | undefined]);
    // 图床配置就绪通知：封面等依赖 img_host 的渲染可据此刷新
    if (typeof window !== "undefined") {
      emit("jm:setting");
    }
    return cfg;
  }

  getPayment(): Promise<PaymentPayload> {
    return this.request<PaymentPayload>(API_PATHS.payment, {});
  }

  /**
   * POST 表单。**默认不重发**（写接口：收藏/购买/签到/评论/兑换）。
   * 只有确认服务端重复执行无害时，调用方才传 `{ idempotent: true }`。
   */
  postForm<T>(apiPath: string, params?: Query, options: RequestOptions = {}): Promise<T> {
    return this.request<T>(apiPath, params, { method: "POST", ...options });
  }

  getLatest(): Promise<AlbumSummary[]> {
    // 服务端会把「未发布占位」混进第一页（name 是上传者名、image 空、update_at=0，
    // 实测 /album 与 /comic_read 都回空 data）。见 core/unpublished.ts。
    return this.request<AlbumSummary[]>(API_PATHS.latest, {}).then(dropUnpublished);
  }

  /** order：列表排序（o 参数），实测 "" 最新 / mv 最多点击 / mp 最多图片 / tf 最多爱心 均有效 */
  async search(query: string, page = 1, mainTag = 0, searchType = "site", order = ""): Promise<SearchResult> {
    const r = await this.request<SearchResult>(API_PATHS.search, {
      search_query: query,
      page,
      main_tag: mainTag,
      search_type: searchType,
      o: order
    });
    return { ...r, content: dropUnpublished(r.content) };
  }

  getHotTags(): Promise<string[]> {
    // 热词随请求轮换，不做内存缓存；短超时快失败，避免 UI 长时间空等
    return this.request<string[]>(API_PATHS.hotTags, {}, { timeoutMs: 8000, retries: 2 });
  }

  getAlbum(id: number | string): Promise<AlbumDetail> {
    // 短期内存缓存（30s）：同漫画反复进出详情页无需重复请求
    return this.request<AlbumDetail>(API_PATHS.album, { id }, { cacheTtlMs: 30_000 }).then((d) => {
      /**
       * 服务端对"未发布 / 已下架"的 id 回 **`{code:200, data: []}`**（2026-12-12 实测，id=1497970）。
       * 不拦的话，空数组会一路当成详情对象流进 UI：`{...[]}` 变成 `{}`，所有字段为空，
       * `resolveReadTarget` 因为 id 缺失直接返回 null —— 表现正是"点开一片空、点立即阅读毫无反应"。
       */
      if (!d || typeof d !== "object" || Array.isArray(d) || (d as { id?: unknown }).id === undefined) {
        invalidatePath(API_PATHS.album); // 坏值已经进了 30s 内存缓存：清掉，别让它继续被复用
        throw markError(new Error("这本书尚未发布或已下架"), "business");
      }
      return d;
    });
  }

  /**
   * 购买后强制重取详情（绕过 30s 内存缓存）。
   *
   * 为什么必须强制：`/album` 有 30s 内存缓存，购买成功那一刻缓存里还是**购买前**的快照
   * （purchased = 未购形态）。直接重拉会命中它，UI 于是永远切不到"已解锁"，
   * 重进详情只要还在 30s 内也一样 —— 真机反馈的"付款后按钮不变、从列表重进依旧"就是这个。
   * 先失效再取，语义上等于"这次我要服务端的当前真相"。
   */
  async refreshAlbum(id: number | string): Promise<AlbumDetail | null> {
    invalidatePath(API_PATHS.album);
    return this.getAlbumFull(id).catch(() => null);
  }

  /**
   * 详情（连载自动补书级元数据）。
   * 实测：话级 /album 的 author 为空数组、description 为空串、tags 少「韩漫/完结」，
   * 书级（id = series_id）才有。单本直接返回；连载最多多一次请求（同样 30s 内存缓存）。
   */
  async getAlbumFull(id: number | string): Promise<AlbumDetail> {
    const chapter = await this.getAlbum(id);
    const bookId = bookIdOf(chapter);
    if (bookId === String(chapter.id)) return chapter;
    const book = await this.getAlbum(bookId).catch(() => null);
    return mergeBookMeta(chapter, book);
  }

  /**
   * 取一话的阅读数据（页 URL）。默认在建请求前做一次**正文图源预检**（见 ensureReadableSource）：
   * 进阅读器时"先静默测速、通过后才开始拉正文"，避免进去一片黑还得手动换源。
   * 内部已经刚测过源的地方（阅读器换源/测速）传 { preflight: false } 跳过。
   *
   * 两个与"进阅读器慢"直接相关的改动（v3.18）：
   *  · **预取兑现**：详情页已经用 `prefetchRead()` 发过同一话 → 直接返回那次请求的结果，
   *    进阅读器不再多发一次网络请求（详情页停留 >0.6s 时，阅读器几乎瞬开）；
   *  · **预检有预算**（`READ_PREFLIGHT_BUDGET_MS`）：超时就用原始 URL 先开读，
   *    不再让"图床探测"把首屏卡上十秒。
   */
  getRead(id: number | string, opts: { preflight?: boolean } = {}): Promise<ReadPayload> {
    const key = this.readCacheKey(id);
    const hit = this.readPrefetch.get(key);
    if (hit && Date.now() - hit.at < READ_PREFETCH_TTL_MS) {
      this.readPrefetch.delete(key); // 只兑现一次：同一话再进（比如换源后）重新取
      // 预取失败（网络断了等）不算数：这里重来一次，让调用方拿到真实的错误
      return hit.promise.catch(() => this.loadRead(id, opts));
    }
    return this.loadRead(id, opts);
  }

  /**
   * 详情页预取正文（进阅读器秒开）。**失败静默**：预取只是加速，任何错误都留给 `getRead` 时报。
   * 幂等：同一话同一图源在 TTL 内重复调用只发一次请求。
   */
  prefetchRead(id: number | string): void {
    const key = this.readCacheKey(id);
    const hit = this.readPrefetch.get(key);
    if (hit && Date.now() - hit.at < READ_PREFETCH_TTL_MS) return;
    const promise = this.loadRead(id, {});
    promise.catch(() => { /* 预取失败不产生 unhandledrejection */ });
    if (this.readPrefetch.size >= READ_PREFETCH_MAX) {
      const oldest = [...this.readPrefetch.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.readPrefetch.delete(oldest[0]);
    }
    this.readPrefetch.set(key, { at: Date.now(), promise });
  }

  /** 预取键必须带图源：换源后页 URL 整体不同，串用等于"切了源没生效"；
   *  还必须带身份作用域：上个账号的付费解锁页预取不能给下个账号用（2026-12-12 审查） */
  private readCacheKey(id: number | string): string {
    return this.authScope() + "::" + String(id) + "@" + String(this.imageShunt) + (this.express ? "E" : "");
  }

  private async loadRead(id: number | string, opts: { preflight?: boolean }): Promise<ReadPayload> {
    const r = await this.fetchRead(id);
    if (opts.preflight === false) return r;
    const gen = ++this.preflightGen;
    const pre = this.ensureReadableSource(r, gen).catch(() => null);
    // 预检只给有限预算：超时先开读（页级重试 + 自动换源会兜住不可用的图床）
    let timer = 0;
    const budget = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), READ_PREFLIGHT_BUDGET_MS) as unknown as number;
    });
    try {
      const swapped = await Promise.race([pre, budget]);
      // 预算到点（swapped 为空）：递增代际，后台预检回来后不再改 preferredHost 等全局状态，
      // 只把结果当情报丢弃——否则迟到的换源会和正文加载抢带宽并突然改掉图源（2026-12-12 审查）。
      if (!swapped) this.preflightGen += 1;
      return swapped || r;
    } finally {
      clearTimeout(timer);
    }
  }

  private fetchRead(id: number | string): Promise<ReadPayload> {
    return this.request<ReadPayload>(API_PATHS.comicRead, {
      id,
      app_img_shunt: this.imageShunt,
      express: this.express ? "on" : "off"
    });
  }

  /** 单次 HEAD：拿状态码与耗时，不下载正文（这些图床吞 Range，HEAD 是唯一近乎零流量的判据） */
  private async headOk(url: string, timeoutMs: number): Promise<boolean> {
    try {
      const resp = await fetchWithTimeout(url, { method: "HEAD", cache: "no-store", credentials: "omit" }, timeoutMs);
      return resp.ok;
    } catch {
      return false;
    }
  }

  /**
   * 正文图源预检（阅读器进入时用）：拿到真实页 URL 后、真正开始下图之前，确认这批 URL 真能取到图。
   *
   * 三条都是实测结论（2026-10-06，见 jm-probe）：
   *  1) 判据必须打在**真实页 URL** 上。用封面/logo 判是假的：封面走 CDN 边缘直吐、正文要回源，
   *     一个图床完全可能"封面 200、正文被重置"（express 就是活例子）。
   *  2) 这些图床吞 Range（带 Range 仍返回整图 ~170KB），所以"当前源能不能用"用 **HEAD** 判最省：
   *     实测各图床 HEAD 均 200 且 size_download=0。
   *  3) 换源不能按 key 映射到图床 —— `/setting?app_img_shunt=k` 给的 img_host 与
   *     `/comic_read?app_img_shunt=k` 返回的页 URL 主机**可以不一致**（实测已踩：按 /setting 挑的
   *     key，切过去拿到的页 URL 落在一个拉不动的 .xyz 主机上）。而同一套 `/media/photos/...` 路径
   *     在镜像池的各图床上是同一份内容（实测 7 个图床同一路径同为 200/167708B），
   *     所以正解是：**验证真实 URL → 不行就把主机换成可用的镜像图床**（路径与 t 参数不变）。
   *
   * 2026-10-22 起多了两层"别白花时间"的判断（图床健康评分，见 core/hostHealth.ts）：
   *  · **信任窗口**：这个 host 10 分钟内成功过 → 跳过 HEAD 直接开读（失败自有页级重试 + 自愈兜底）；
   *  · **冷却期**：这个 host 刚连续失败过（1s/2s/4s… 封顶 5min 退避）→ 连 HEAD 都不发，直接挑镜像。
   * 于是"反复进阅读器"的场景从**每次一次 HEAD** 降到**一次都不发**。
   *
   * 成本：最常见 **0~1 次 HEAD**（~0 字节）；只有当前图床不可用时，才多发 N 次 /setting（并发，
   * 有 10 分钟缓存）+ N 次真实取图（并发）。且被选中的那张正是第 1 页，URL 完全相同 → 命中缓存不白下。
   * 找不到可用图床就原样返回 null，交给页级重试与阅读器自愈兜底。
   */
  private async ensureReadableSource(r: ReadPayload, gen = 0): Promise<ReadPayload | null> {
    // 预检代际：预算到点后旧预检不再写全局状态（preferredHost 等），只丢弃结果。
    // 网络请求本身无法在此层取消（probeImageHost/measureImages 各有预算自收尾），
    // 但落盘副作用到此为止，不会和正文加载抢着改图源。
    const stale = () => gen !== 0 && gen !== this.preflightGen;
    const first = (r?.images || []).find((p) => /^https?:\/\//i.test(String(p?.image || "")));
    const pageUrl = String(first?.image || "");
    if (!pageUrl) return null;
    const curHost = hostOf(pageUrl);

    // ① 信任窗口：这个 host 最近成功过 → 不再探，直接用（省掉每次进阅读器的固定成本）
    if (canTrustHost(curHost)) {
      this.preferredHost = curHost;
      jlogApi("preflight: " + curHost + " 10 分钟内成功过，跳过 HEAD");
      return null;
    }
    // ② 冷却期：刚连续失败过，HEAD 也是白发 → 直接去挑镜像
    if (isHostCoolingDown(curHost)) {
      jlogApi("preflight: 图床 " + curHost + " 处于失败冷却期，跳过 HEAD 直接换源");
    } else {
      // ③ 正常预检：HEAD 一次，成败与耗时都记账
      const startedAt = Date.now();
      const ok = await this.headOk(pageUrl, SOURCE_HEAD_TIMEOUT_MS);
      if (stale()) return null;
      if (ok) {
        recordHostSuccess(curHost, Date.now() - startedAt);
        this.preferredHost = curHost;
        return null; // 最常见的出口
      }
      recordHostFailure(curHost, "preflight HEAD 失败");
      jlogApi("preflight: 图床 " + curHost + " 取不到正文图，改从镜像池里挑一个");
    }

    const path = pathOf(pageUrl);
    // 先试"上次成功过的图床"：命中就只花 1 张图的探测（重复进阅读器时最省）
    const tried = this.preferredHost && this.preferredHost !== curHost && !isHostCoolingDown(this.preferredHost)
      ? await this.probeMirrorHosts(path, [this.preferredHost])
      : [];
    if (stale()) return null;
    // 候选按健康分排序（好的先测），冷却中的直接不进队列
    const candidates = orderHosts(await this.candidateHosts()).filter((h) => !isHostCoolingDown(h) && h !== curHost);
    if (stale()) return null;
    const samples = tried.some((s) => s.ok) ? tried : await this.probeMirrorHosts(path, candidates);
    if (stale()) return null;
    const ok = samples.filter((s) => s.ok && String(s.tag) !== curHost);
    if (ok.length === 0) {
      jlogApi("preflight: 镜像池里也没有可用图床，交给页级重试");
      return null;
    }
    const best = ok.reduce((a, b) => (b.ms < a.ms ? b : a));
    const host = String(best.tag || "");
    if (!host) return null;
    this.preferredHost = host;
    jlogApi("preflight: 正文改走 " + host + "（" + best.ms + "ms，同路径镜像）");
    return { ...r, images: r.images.map((p) => ({ ...p, image: swapHostKeepPath(String(p.image || ""), host) })) };
  }

  /**
   * 正文图的加载结果上报（阅读器调用）：只驱动图床健康评分/冷却，不影响本次显示。
   * 成功会把该 host 的冷却清掉 —— 这也是"退避之后还能自己回来"的机制。
   */
  noteImageResult(url: string, ok: boolean, detail?: string): void {
    const host = hostOfUrlSafe(url);
    if (!host) return;
    if (ok) recordHostSuccess(host);
    else recordHostFailure(host, detail || "page load failed");
  }

  /** 用真实页路径（只换主机）实测一批图床：<img> 真解码，403/404 不会被当成可用 */
  private probeMirrorHosts(path: string, hosts: string[]): Promise<SpeedSample[]> {
    const list = [...new Set(hosts)].filter(Boolean);
    if (list.length === 0) return Promise.resolve([]);
    return measureImages(
      list.map((h) => ({ label: h, url: "https://" + h + path, tag: h })),
      SOURCE_PROBE_TIMEOUT_MS
    ).then((samples) => {
      // 探针结果同样记账：测速是"真实取图"，成败与耗时都是这个 host 的证据
      for (const s of samples) {
        const host = String(s.tag || "");
        if (!host) continue;
        if (s.ok) recordHostSuccess(host, s.ms);
        else recordHostFailure(host, "mirror probe failed");
      }
      return samples;
    });
  }

  /** 图床镜像池：/setting?app_img_shunt=k 的 img_host 去重（10 分钟缓存，别每次进阅读器都问一遍）；
   *  在途单飞：并发多话进阅读器共用同一次探测，不重复打 N×key 的 /setting（2026-12-12 审查） */
  private candidateHosts(): Promise<string[]> {
    if (Date.now() - this.hostPool.at < HOST_POOL_TTL_MS && this.hostPool.hosts.length > 0) {
      return Promise.resolve(this.hostPool.hosts);
    }
    if (this.candidateHostsPromise) return this.candidateHostsPromise;
    this.candidateHostsPromise = this.loadCandidateHosts().finally(() => { this.candidateHostsPromise = null; });
    return this.candidateHostsPromise;
  }

  private async loadCandidateHosts(): Promise<string[]> {
    const keys: string[] = ["0"];
    for (const s of this.setting?.app_shunts || []) {
      const k = String(s.key ?? "");
      if (k && !keys.includes(k)) keys.push(k);
    }
    const hosts = (await Promise.all(keys.map(async (k) => {
      try { return await this.probeImageHost(k); } catch { return ""; }
    }))).map((h) => h.replace(/^https?:\/\//, "").replace(/\/+$/, "")).filter(Boolean);
    const uniq = [...new Set(hosts)];
    if (uniq.length > 0) this.hostPool = { at: Date.now(), hosts: uniq };
    return uniq;
  }

  // ---- M3 官方账务动作（全部由服务端结算） ----
  purchaseAlbum(id: number | string): Promise<unknown> {
    return this.postForm(API_PATHS.coinBuyComics, { id });
  }

  redeemAdFree(type: "day" | "month"): Promise<unknown> {
    return this.postForm(API_PATHS.adFree, { type });
  }

  buyCharge(): Promise<unknown> {
    return this.postForm(API_PATHS.coinBuyCharge, {});
  }

  /**
   * 收藏开关：官方前端就这一个 POST（入参只有 aid），**服务端自己判断是加还是删**，
   * 响应里用 type 说明结果（add / remove / edit / move）、status="ok" 表示成功。
   * 所以「取消收藏」不需要另一个接口，也不要在本地早退（原实现收藏后再也取消不掉）。
   */
  toggleFavorite(id: number | string): Promise<FavoriteToggleResult> {
    return this.postForm<FavoriteToggleResult>(API_PATHS.favorite, { aid: id });
  }

  /**
   * 收藏列表（分页 + 文件夹）。
   *
   * ⚠️ 官方 `GET /favorite` **一次只回一页**（PAGE_SIZE_FAVORITE = 20；响应里 `count` 是本页
   * 条数、`total` 是总数），并接受 `page` / `folder_id` / `o` 三个参数。旧实现只发 `{}`，
   * 服务端按 page=1 回话 —— 2000+ 收藏的账号在 App 里**永远只看得到最近 20 本**，
   * 其余全在 2..N 页（2026-12-13 真机反馈“只能看到本机收藏”的根因）。
   *
   * · `folderId=0` = 默认收藏夹（官方不把 0 当真实文件夹）；
   * · `o=mr` = 按收藏时间倒序（与官方 App 默认一致，翻页顺序才稳定）。
   */
  getFavorites(page = 1, folderId: string | number = "0"): Promise<FavoritePayload> {
    return this.request<FavoritePayload>(API_PATHS.favorite, { page, folder_id: folderId, o: "mr" });
  }

  getWatchHistory(): Promise<WatchHistoryPayload> {
    return this.request<WatchHistoryPayload>(API_PATHS.watchList, {});
  }

  getTasks(type = "coin", filter = "all"): Promise<TaskPayload> {
    return this.request<TaskPayload>(API_PATHS.tasks, { type, filter });
  }

  getDaily(userId: number | string): Promise<DailyPayload> {
    return this.request<DailyPayload>(API_PATHS.daily, { user_id: userId });
  }

  checkIn(userId: number | string, dailyId: number | string): Promise<unknown> {
    return this.postForm(API_PATHS.dailyCheck, { user_id: userId, daily_id: dailyId });
  }

  /** 官方广告位内容（匿名可读；解密走广告专用无时间戳密钥） */
  getAdContent(): Promise<Record<string, AdSlotGroup>> {
    return this.request<Record<string, AdSlotGroup>>("ad_content_all", {});
  }

  getForum(params?: Query): Promise<ForumPayload> {
    return this.request<ForumPayload>(API_PATHS.forum, params || {});
  }

  getAlbumComments(aid: number | string, page = 1): Promise<ForumPayload> {
    return this.getForum({ aid, page });
  }

  // ---- 发现模块：首页推荐 / 分类 / 周榜 ----
  getRandomRecommend(): Promise<AlbumSummary[]> {
    // 首页首屏请求：短超时快失败，断网时能及时给出可交互的错误提示
    return this.request<AlbumSummary[]>(API_PATHS.randomRecommend, {}, { timeoutMs: 8000, retries: 2 })
      .then(dropUnpublished);
  }

  getCategories(): Promise<CategoriesPayload> {
    return this.request<CategoriesPayload>(API_PATHS.categories, {}, { cacheTtlMs: 30 * 60 * 1000, swr: true });
  }

  async getCategoryAlbums(category: number | string, page = 1, order = ""): Promise<SearchResult> {
    const r = await this.request<SearchResult>(API_PATHS.categoriesFilter, { c: category, page, o: order });
    return { ...r, content: dropUnpublished(r.content) };
  }

  getWeek(): Promise<WeekPayload> {
    return this.request<WeekPayload>(API_PATHS.week, {}, { cacheTtlMs: 15 * 60 * 1000, swr: true });
  }

  getWeekAlbums(issueId: number | string, type: string | number, page = 1): Promise<WeekFilterPayload> {
    return this.request<WeekFilterPayload>(API_PATHS.weekFilter, { id: issueId, type, page });
  }

  sendComment(aid: number | string, content: string): Promise<unknown> {
    return this.postForm(API_PATHS.comment, { aid, content, spoiler: "0" });
  }
}

export const client = new JMClient();
