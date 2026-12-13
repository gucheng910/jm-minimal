// 协议常量（来自对原客户端 2.1.15 的逆向验证：2.1.5→2.1.15 协议层无破坏性变化，
// 只新增 confirm / videos/filter / bonus* 六个端点；详见 E:/JMComic-RE/40-notes/09-2.1.15版本差异分析.md）
export const APP_VERSION = "2.1.15";
export const TOKEN_SECRET = "185Hcomic3PAPP7R";
export const CONTENT_SECRET = "18comicAPPContent";
export const HOST_KEY_SECRET = "diosfjckwpqpdfjkvnqQjsik";
export const SESSION_TTL_MS = 60 * 60 * 1000;

/** 出包标识（诊断用，每次发布更新） */
export const BUILD_TAG = "v20261213-2.4.8";
/**
 * 当前客户端版本号（由 UpdateSection / 侧边栏版本信息共用）。
 * 构建时由 vite.config.ts 的 define 从 package.json 注入 __APP_VERSION__，
 * 运行时也能通过 globalThis 覆盖（如 Android 壳注入原生 versionName）。
 */
declare const __APP_VERSION__: string;
export const LOCAL_VERSION =
  (typeof globalThis !== "undefined" && (globalThis as { __builtinVersion?: string }).__builtinVersion) ||
  (typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0");
/**
 * 构建变体：modern（现代内核）/ compat（老内核 + Android 6 老安卓包）。
 * 由 vite.config.ts 的 define 注入 __BUILD_VARIANT__（--mode compat）。
 * **应用内更新器据此挑选对应的 APK 资产**——两个包同 versionName，只能靠构建期注入区分，
 * 否则 compat 用户会被引导下载装不上或跑不起来的包。
 *
 * 2.1.0 起原来的 legacy（Android 6 / minSdk 23 / 关 ServiceWorker / 不含去条纹）**并入 compat**：
 * compat 现在就是 minSdk 23 的老安卓包（构建见 tools/build-compat-apk.ps1），只发两个安卓包。
 */
declare const __BUILD_VARIANT__: string;
declare const __NO_SEAM__: boolean;
/**
 * 本构建是否移除了「去条纹」（接缝修复）逻辑。
 * 老安卓专用包置 true：阅读器不再排队做 canvas 重排，设置里也没有开关。
 * 写成构建期常量是为了让整块代码能被摇掉（不是运行期判空）。
 */
export const NO_SEAM: boolean = typeof __NO_SEAM__ !== "undefined" && __NO_SEAM__ === true;

export const BUILD_VARIANT: "modern" | "compat" = (() => {
  const v = (typeof __BUILD_VARIANT__ !== "undefined" ? String(__BUILD_VARIANT__) : "modern").toLowerCase();
  return v === "compat" ? "compat" : "modern";
})();

export const HOST_URLS: string[] = [
  "https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt",
  "https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt",
  "https://rup4a04-c03.tos-cn-beijing.bytepluses.com.cn/newsvr-2025.txt"
];

/**
 * 内置兜底线路表快照（2026-12-12 解密官方 newsvr-2025.txt 的 jm3_Server 原样抄录）。
 * 用途：全新安装且三个线路表镜像全部够不到、本地又无缓存时兜底启动
 *（竞品 Hentai-Park 同样内置兜底域名列表）。域名会轮换，所以这份只是最后防线：
 * 只要在线线路表能拉到，就以实时表为准并覆盖本地缓存。
 */
export const FALLBACK_JM3_SERVER: Array<[string, string]> = [
  ["www.cdnutc.club", "線路1"],
  ["www.cdnutc.cc", "線路2"],
  ["www.cdngwc.net", "線路3"],
  ["www.cdngwc.club", "線路4"],
  ["www.cdnutc.me", "線路5"]
];

export const STORAGE_KEYS = {
  apiUrl: "apiUrl",
  hostServer: "hostServer",
  memberInfo: "memberInfo",
  token: "jwttoken",
  lang: "lang",
  account: "memberAccount",
  authExpiry: "authExpiry",
  /** 会话被服务端判定失效的时刻（见 storage.authStale）。与 token 分开：token 还在 ≠ 会话还活着 */
  authStale: "authStaleAt"
} as const;
// ---- UI 共享常量（架构收敛：列表排序 / 榜单 / 本地存储键） ----
/** 官方接口每页条数（latest / search / week 一致） */
export const PAGE_SIZE = 80;
/**
 * 列表排序（功能）：改变**当前列表**的先后顺序，作用于分类结果与搜索结果。
 * 参数就是官方 categories/filter 与 search 的 o（实测：""/mv/mp/tf 均有效）。
 */
export const SORT_MODES: Array<[string, string]> = [
  ["", "最新"], ["mv", "最多点击"], ["mp", "最多图片"], ["tf", "最多爱心"]
];
/**
 * 排行榜（去处）：与「同人」「单本」并列的一个入口，选中后出现二级榜。
 * 实测参数：mv 总榜 / mv_m 月榜 / mv_w 周榜（total 693）/ mv_t 日榜（total 121）；
 * 注意 mp_w 无效（返回与"最新"逐条一致），所以周榜必须用 mv_w。
 */
export const RANK_MODES: Array<[string, string]> = [
  ["mv", "总榜"], ["mv_m", "月榜"], ["mv_w", "周榜"], ["mv_t", "日榜"]
];
/** 排行榜在分类行里的伪 slug（服务端没有这个分类，只是 UI 上的一个去处） */
export const RANK_PLACE = "__rank__";
export const UI_KEYS = {
  history: "jmclient.history",
  searchHistory: "jmclient.searchHistory",
  readerMode: "jmclient.reader.mode",
  tapInvert: "jmclient.tapInvert",
  hostConfigCache: "jmclient.hostcfg.v1",
  autoSelectCache: "jmclient.autoSelect.v1",
  theme: "jmclient.theme",
  /** 详情页展示编排（区块显隐/顺序、四宫格字段顺序）；结构见 core/detailLayout.ts */
  detailLayout: "jmclient.detailLayout.v1",
  /** 详情页版面样式（封面大小 / 标题字号 / 简介行数 / 密度 / 圆角）；结构见 core/detailStyle.ts */
  detailStyle: "jmclient.detailStyle.v1",
  /** 列表页展示编排（卡片副标题字段、每行列数）；结构见 core/listLayout.ts */
  listLayout: "jmclient.listLayout.v1",
  /** 顶栏 / 底栏 / 阅读器控制条的单元编排（有哪些单元、什么顺序、显不显示）；结构见 core/chromeLayout.ts */
  chromeLayout: "jmclient.chromeLayout.v1",
  /** 阅读器观感（滚动条 / 控制条自动隐藏时长）；结构见 core/readerStyle.ts */
  readerStyle: "jmclient.readerStyle.v1",
  /** 全局外观（圆角 / 字号 / 疏密 / 强调色）；结构见 core/themeScale.ts */
  themeScale: "jmclient.themeScale.v1",
  /** 看过的版本（更新日志弹过就写它）：{ version, at }；见 core/appVersion.ts */
  versionSeen: "jmclient.version.seen",
  /** 「不再提醒」跳过的**那一个**版本号；见 core/appVersion.ts */
  updateSkip: "jmclient.update.skip",
  /** 上次静默检查更新的时刻（节流用）；见 core/appVersion.ts */
  updateCheckedAt: "jmclient.update.checkedAt",
  /** 上次成功下完更新包的通道（直连/镜像名）；见 core/updateAndroid.ts */
  updateChannel: "jmclient.update.channel.v1",
  /** 全局外观（配色预设/自定义三色/字体栈/背景）；见 core/appearance.ts */
  appearance: "jmclient.appearance.v1",
  /** 配置档案库（命名档案集合）；见 core/profiles.ts */
  profiles: "jmclient.profiles.v1",
  /** 外观修改撤销栈（整栈快照环形存储）；见 core/undo.ts */
  undo: "jmclient.undo.v1",
  /** 注册未完成（待填邮箱验证码）的暂存：{username,email,resendUntil}；见 core/regPending.ts */
  regPending: "jmclient.regPending.v1"
} as const;

/**
 * 最优线路/图源记忆有效期：期间冷启动直连上次最优，跳过启动测速。
 *
 * 从 6h 收到 45min：启动测速是**单次采样**，实测选对率只有 30%（20 轮模拟），
 * 而抽错的代价就是这个 TTL —— 6h 会把一次抖动放大成"一整个下午都卡"。
 * 缩短后每条线路的错误最多背 45 分钟，配合 api.ts 的劣化自愈还能更早纠回来。
 */
export const AUTO_SELECT_TTL_MS = 45 * 60 * 1000;

/**
 * 线路测速每线跑几轮取中位数。
 * 单次采样在 ±200ms 抖动面前就是抽签：实测 p50 只差 37ms 的两条线路，
 * 单轮差值可以在 4~132ms 之间来回翻，选出的"最优"有 70% 是错的。
 */
export const LINE_PROBE_ROUNDS = 3;

/** 连续多少次网络层失败判定"当前线路劣化"，触发一次后台重测（业务错误码不算） */
export const LINE_FAIL_STREAK = 4;

/** 劣化自愈的最小间隔：弱网下避免反复重测把带宽吃光 */
export const HEAL_COOLDOWN_MS = 5 * 60 * 1000;

// ---- 网络路由（core/net/*）特性开关 ----
// 默认开、且集中在这里：真机发现异常时改这一处即可回退到旧行为，不必回滚整块 net 层。

/** hedged request：幂等 GET 在主线路迟迟不出首字节时并发一条备份线路，谁先回用谁（POST 永不 hedge） */
export const NET_HEDGE_ENABLED = true;
/** hedge 的兜底触发延迟（ms）：主线路超过这么久还没 settle 才发备份；路由器有 p90 时用更紧的值 */
export const NET_HEDGE_MIN_MS = 300;
/** 同 key 并发 GET 合流（single-flight）：详情页与预取同时挂载时只打一次请求 */
export const NET_SINGLE_FLIGHT_ENABLED = true;
/** 条件请求：缓存条目带 ETag/Last-Modified 时用 If-None-Match 重校验，304 直接复用旧数据 */
export const NET_ETAG_ENABLED = true;
/** SWR（先给旧数据、后台静默刷新）：只有调用方显式传 options.swr=true 的接口才生效 */
export const NET_SWR_ENABLED = true;

/**
 * 官方图源 key 兜底表。
 * 图源清单来自 setting.app_shunts，可老设备冷启动时 setting 往往还没就绪（或超时），
 * 那时启动测速就只剩 express 一个候选源可测，测不出结果就一直停在死图床上（封面全白）。
 * 这份常量让"配置未就绪"也能测速换源，与 setting 返回的清单取并集使用。
 */
export const FALLBACK_SHUNT_KEYS = ["1", "2", "3", "4", "5"] as const;
