// 离线图片缓存：**按平台双后端**
//
//   · 原生壳（Android / iOS）→ Capacitor Filesystem（图片落在 App 沙盒里，给 WKWebView 一个 file:// URL）
//   · Web / PWA / 单测      → Cache API + blob URL（原实现）
//
// 为什么 iOS 必须走 Filesystem，而不能继续用 Cache API：
//   Capacitor 的 iOS 默认 scheme 是 `capacitor://localhost`（见 capacitor.config.ts 的 ios 段），
//   它不是 http/https —— 苹果 WKWebView 下 Service Worker 无法在该 scheme 注册（官方 issue #7069），
//   CacheStorage 的可用性与配额在同一 scheme 下也没有任何保证。原来那套 `if (!("caches" in window)) return`
//   的兜底会让 iOS 上**整个离线库静默不落盘**（不报错、界面照常，只是重启后全没了）。
//   Filesystem 走的是原生沙盒，与 Web 存储配额/清理策略无关。
//
// 历史坑（在 Cache 后端里依然保留，见 webBackend）：
//   ⚠ 1.7.2 事故根因 = `caches.open()` 会「创建」不存在的 cache。因此：
//     - 所有只读路径必须先 `has()`，否则读一次就凭空造一个空 cache；
//     - 写入路径必须「先 fetch 成功再落盘」，否则下载失败就留下空目录/空 cache；
//     - 判断「某话是否已缓存」不能只看名字，必须确认里面有「页」条目。
//   双后端共用同一条纪律：native 侧 `putPage` 里「写页文件 → 再写 manifest」，且只读一律先 readdir。
//   详见 docs/30-1.7.2回归问题定位与修复.md
import { Capacitor } from "@capacitor/core";
import { Directory, Encoding } from "@capacitor/filesystem/dist/esm/definitions";
import { getPlatform } from "./platform";
import type { ReadPage } from "./types";

export const OFFLINE_PREFIX = "jm-offline-";
const COVER_NAME = "cover";
const MANIFEST_NAME = "meta.json";
/**
 * 封面文件名的判定：`cover.<ext>`，但**排除** `cover.tmp`（写入途中的临时文件）。
 * 早先这里写成 `cover(\.[a-z0-9]+)?` 时踩过一个隐蔽的坑：清理"旧封面"的那一步
 * 把刚到手的 cover.tmp 也当成旧文件删了，紧接着 rename 就报"文件不存在"——
 * 表现为封面永远写不成功，而且原因只在临时名里露一次。
 */
const COVER_FILE_RE = /^cover\.(?!tmp$)[a-z0-9]+$/i;

export function cacheName(id: number | string): string {
  return OFFLINE_PREFIX + String(id);
}

/** 已缓存话的实况：真正落盘的页数（不含封面） */
export interface CachedChapterInfo {
  pages: number;
  cover: boolean;
}

/** 后端入口需要的元数据：manifest 里存原始页地址，用于 IDB 记录丢失时反推 */
export interface PageEntry {
  page: number;
  url: string;
  name?: string;
}

function pageKeyName(url: string): string {
  const clean = url.split("?")[0].split("/").pop() || "";
  return clean.replace(/\.(webp|jpg|jpeg|png|gif)$/i, "");
}

// ---------------------------------------------------------------- 后端接口

/**
 * 一个「目录名 → 文件」的存储后端。目录名由 cacheName(id) 给出。
 * 语义要求（两个实现都必须满足）：
 *   · 只读操作绝不创建目录；
 *   · putPage / putCover 先拿到字节再落盘，不要"先建目录再下载"；
 *   · listPages 返回的页码必须与原始页序一致。
 */
interface OfflineBackend {
  readonly kind: "native" | "cache";
  has(id: string): Promise<boolean>;
  /** 该 URL 对应的页是否**已经落盘**（幂等判据；只读，不得创建任何东西） */
  hasPage(id: string, url: string): Promise<boolean>;
  download(url: string, hints?: string): Promise<Blob | null>;
  /** 先下载、成功才写页；返回 false 表示失败且**不留下任何痕迹** */
  putPage(id: string, page: number, url: string, blob: Blob): Promise<boolean>;
  /**
   * 存封面。`blob` 为 null 表示"上层没下到字节" —— native 后端会用
   * `Filesystem.downloadFile` 走原生 HTTP 再试一次（不受 CORS 约束），
   * web 后端没有这条退路，直接返回 false。
   * 返回 false = 封面真的没存下来（调用方据此提示，不能再静默）。
   */
  putCover(id: string, coverUrl: string, blob: Blob | null): Promise<boolean>;
  listPages(id: string): Promise<Array<{ page: number; ext: string; key?: string }>>;
  manifest(id: string): Promise<{ pages?: PageEntry[]; coverUrl?: string; coverExt?: string } | null>;
  /** 该话是否已存封面（Cache 后端靠 `_cover_` 键名，native 靠 manifest） */
  hasCover(id: string): Promise<boolean>;
  /** 把某页变成可直接放进 <img src> 的地址 */
  pageUrl(id: string, page: number, ext: string): Promise<string>;
  coverUrl(id: string, coverUrl: string): Promise<string>;
  removeDir(id: string): Promise<void>;
  allIds(): Promise<string[]>;
}

/** 只读路径共用的存在性判断（两个实现都不允许在这里创建任何东西） */
async function tryFetch(url: string, attempt = 0): Promise<Blob | null> {
  try {
    // 加超时：半开连接（TCP 连上不发数据）会把下载永远挂死，且暂停/删除都打不断（2026-12-12 审查）
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (ctrl) timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const resp = await fetch(url, { mode: "cors", cache: "no-store", ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (resp.ok) return await resp.blob();
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch { /* 下一次尝试 */ }
  if (attempt === 0) {
    await new Promise((r) => setTimeout(r, 400));
    return tryFetch(url, 1);
  }
  return null;
}

function extOf(url: string): string {
  const m = url.split("?")[0].match(/\.(webp|jpg|jpeg|png|gif)$/i);
  if (!m) return "";
  return m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
}

/**
 * 图片格式探测（读字节魔数）。
 *
 * ⚠️ 封面文件名不能只看 URL 后缀：图床的封面地址常常是 `.../media/albums/xxx`
 * 这种**不带后缀**的形式，早先 `extOf()` 对它返回 "bin"，于是落成 `cover.bin` ——
 * WebView 当初按扩展名发 MIME，`application/octet-stream` 交给 `<img>` 就不一定渲染了。
 * 落盘前拿真实字节判一次，文件名才和内容一致。
 */
function sniffImageExt(bytes: Uint8Array): string {
  const at = (i: number) => bytes[i] || 0;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpg";
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "png";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return "gif";
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46
    && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return "webp";
  if (at(0) === 0x42 && at(1) === 0x4d) return "bmp";
  return "";
}

function extFromMime(type?: string): string {
  const t = String(type || "").toLowerCase();
  if (t === "image/jpeg" || t === "image/jpg") return "jpg";
  if (t === "image/png") return "png";
  if (t === "image/gif") return "gif";
  if (t === "image/webp") return "webp";
  if (t === "image/bmp") return "bmp";
  return "";
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const pageFile = (page: number, ext: string) => "p" + String(page).padStart(4, "0") + "." + ext;

// ---------------------------------------------------------------- Cache 后端（Web / PWA）

/**
 * 原实现，一字未改语义 —— Web/PWA 上它工作良好（SW 能注册、CacheStorage 有硬件保障），
 * 没有理由把 Web 也换成 Filesystem 的 web 实现：那条路是 base64 存 IndexedDB，
 * 漫画页动辄几百 KB，体积 +33% 且全量过 JSON 序列化，老机型会卡。
 */
/**
 * 页序索引（web 后端）。
 *
 * Cache API 的 key 只有图片 URL，**没有"第几页"这回事**；旧实现按 URL 字典序读回，
 * 于是 `…/10.jpg` 会排到 `…/2.jpg` 前面 —— 页缓存全成功，打开照样是乱的。
 * 这里在同一个 cache 里存一条 JSON 记页序（与 `_cover_` 同思路），
 * 让 web 的顺序与 native 的 manifest 完全一致。老缓存没有这条记录时回落字典序（仍可读）。
 */
const ORDER_KEY = "https://jm.local/_porder_";
const ORDER_TAG = "_porder_";

interface PageOrderEntry { page: number; url: string }

class CacheBackend implements OfflineBackend {
  readonly kind = "cache" as const;
  private covers = new Map<string, string>();

  private async readOrder(cache: Cache): Promise<PageOrderEntry[]> {
    try {
      const hit = await cache.match(ORDER_KEY);
      if (!hit || !hit.ok) return [];
      const j = (await hit.json()) as { pages?: PageOrderEntry[] };
      return (j.pages || [])
        .filter((p) => p && p.url)
        .map((p) => ({ page: Number(p.page) || 0, url: String(p.url) }))
        .filter((p) => p.page > 0)
        .sort((a, b) => a.page - b.page);
    } catch {
      return [];
    }
  }

  private async writeOrder(cache: Cache, pages: PageOrderEntry[]): Promise<void> {
    // 纯文本 JSON 直接写：Cache API 存的是 Response，不需要 base64（与 Filesystem 不同）
    await cache.put(ORDER_KEY, new Response(JSON.stringify({ pages }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
  }

  private available(): boolean {
    return typeof window !== "undefined" && "caches" in window;
  }

  async has(id: string): Promise<boolean> {
    if (!this.available()) return false;
    try { return await caches.has(cacheName(id)); } catch { return false; }
  }

  async hasPage(id: string, url: string): Promise<boolean> {
    if (!this.available()) return false;
    try {
      if (!(await caches.has(cacheName(id)))) return false; // 只读先 has()，避免凭空造 cache（1.7.2 纪律）
      const cache = await caches.open(cacheName(id));
      const hit = await cache.match(url);
      return Boolean(hit && hit.ok);
    } catch {
      return false;
    }
  }

  download(url: string): Promise<Blob | null> { return tryFetch(url); }

  async putPage(id: string, page: number, url: string, blob: Blob): Promise<boolean> {
    if (!this.available()) return false;
    try {
      const cache = await caches.open(cacheName(id));
      await cache.put(url, new Response(blob, { status: 200 }));
      // 同时记页面号：同一页重下时替换旧条目，不重复堆叠
      const order = (await this.readOrder(cache)).filter((p) => p.page !== page && p.url !== url);
      order.push({ page, url });
      order.sort((a, b) => a.page - b.page);
      await this.writeOrder(cache, order);
      return true;
    } catch (err) {
      // Web/PWA 的配额错误就发生在 cache.put 这里：以前这层 catch 完全静默，
      // 任务失败只显示「有 N 页缓存失败，可重试」，用户看不出是空间问题（2026-12-13 加）
      noteFailure(failureStage("写入浏览器存储失败", err), err);
      return false;
    }
  }

  async putCover(id: string, coverUrl: string, blob: Blob | null): Promise<boolean> {
    // web 只能在拿到字节后转存；没字节就是失败（Cache API 无法自己发请求下载）。
    if (!this.available() || !blob) return false;
    try {
      const cache = await caches.open(cacheName(id));
      await cache.put(coverUrl + "_cover_", new Response(blob, { status: 200 }));
      return true;
    } catch (err) {
      noteFailure(failureStage("封面写入失败", err), err);
      return false;
    }
  }

  async listPages(id: string): Promise<Array<{ page: number; ext: string; key?: string }>> {
    if (!this.available()) return [];
    try {
      if (!(await caches.has(cacheName(id)))) return []; // 只读先 has()
      const cache = await caches.open(cacheName(id));
      // 优先用记录的页序；没有（老缓存）才回落字典序
      const order = await this.readOrder(cache);
      if (order.length) {
        return order.map((p) => ({ page: p.page, ext: extOf(p.url), key: p.url }));
      }
      const keys = (await cache.keys()).map((k) => String(k.url))
        .filter((u) => !u.includes("_cover_") && !u.includes(ORDER_TAG));
      keys.sort();
      // 老缓存没有页序记录：只能按 URL 字典序猜（可能乱序，但总比读不出来强）
      return keys.map((u, i) => ({ page: i + 1, ext: extOf(u), key: u }));
    } catch {
      return [];
    }
  }

  async manifest(): Promise<null> { return null; }

  async hasCover(id: string): Promise<boolean> {
    if (!this.available()) return false;
    try {
      if (!(await caches.has(cacheName(id)))) return false;
      const cache = await caches.open(cacheName(id));
      const keys = await cache.keys();
      return keys.some((k) => String(k.url).includes("_cover_"));
    } catch {
      return false;
    }
  }

  private async blobUrlOf(id: string, key: string): Promise<string> {
    try {
      if (!(await caches.has(cacheName(id)))) return "";
      const cache = await caches.open(cacheName(id));
      const hit = await cache.match(key);
      if (hit && hit.ok) return URL.createObjectURL(await hit.blob());
    } catch { /* ignore */ }
    return "";
  }



  async pageUrl(id: string, page: number, _ext: string): Promise<string> {
    if (!this.available()) return "";
    if (!(await caches.has(cacheName(id)))) return "";
    const cache = await caches.open(cacheName(id)).catch(() => null);
    if (!cache) return "";
    const order = await this.readOrder(cache);
    let key: string | undefined;
    if (order.length) {
      key = order.find((p) => p.page === page)?.url;
    } else {
      const keys = (await cache.keys()).map((k) => String(k.url))
        .filter((u) => !u.includes("_cover_") && !u.includes(ORDER_TAG)).sort();
      key = keys[page - 1];
    }
    return key ? this.blobUrlOf(id, key) : "";
  }

  async coverUrl(id: string, coverUrl: string): Promise<string> {
    if (!this.available() || !coverUrl) return "";
    const key = coverUrl + "_cover_";
    const cached = this.covers.get(key);
    if (cached) return cached;
    const url = await this.blobUrlOf(id, key);
    if (url) this.covers.set(key, url);
    return url;
  }

  /**
   * 作废本后端的封面 blob URL 缓存。
   * 必须在 `releaseOfflinePageUrls()`（阅读器卸载会 revoke 全部 blob）时调用：
   * 否则 Map 里留着已 revoke 的地址，缓存中心再挂载时拿到死链（2026-12-12 审查）。
   * 不能改成"每次取用时 fetch 校验"——那会让每个封面每次重新 createObjectURL，反而泄漏 blob。
   */
  invalidateCoverUrls(): void {
    this.covers.clear();
  }

  async removeDir(id: string): Promise<void> {
    if (!this.available()) return;
    try {
      // covers Map 的键是 coverUrl+"_cover_"（不含 id），删任一话时清空全部以保一致，
      // 避免删后重下拿到死链/旧图（2026-12-12 审查）
      this.covers.clear();
      await caches.delete(cacheName(id));
    } catch { /* ignore */ }
  }

  async allIds(): Promise<string[]> {
    if (!this.available()) return [];
    try {
      const names = await caches.keys();
      const out: string[] = [];
      for (const name of names.filter((n) => n.startsWith(OFFLINE_PREFIX))) {
        const id = name.slice(OFFLINE_PREFIX.length);
        const cache = await caches.open(name);
        const keys = await cache.keys();
        // 只有封面/只有页序记录都不算已缓存：空 cache 与"仅封面"不进结果（1.7.2 的判据）
        if (keys.some((k) => {
          const u = String(k.url);
          return !u.includes("_cover_") && !u.includes(ORDER_TAG);
        })) out.push(id);
      }
      return out;
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------- Filesystem 后端（Android / iOS）

/** 每个话题一个目录：<Data>/jm-offline/chapters/<话id>/，内含 p0001.webp… 与 meta.json */
const FS_ROOT = "jm-offline/chapters";

/**
 * Filesystem 必须**动态加载**，不能顶层 import：
 * `@capacitor/filesystem` 的入口会把 web 实现一起 re-export，在 jsdom 下加载它会
 * 直接把 vitest 的 fork worker 卡死（实测：worker 启动超时 60s，整个用例文件跑不起来）。
 * 只有原生后端会用到它，所以推迟到真正写文件的那一刻再 import，Web/PWA/单测完全不加载。
 */
let fsModule: Promise<typeof import("@capacitor/filesystem")> | null = null;
function FS(): Promise<typeof import("@capacitor/filesystem")> {
  if (!fsModule) fsModule = import("@capacitor/filesystem");
  return fsModule;
}

function base64FromBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000; // 分块，避免 apply 参数过多爆栈
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[]);
  }
  return btoa(bin);
}

/**
 * 最近一次原生后端失败的简短原因（诊断用）。
 *
 * 为什么需要它：缓存失败的两种原因（图下不下来 / 写不进沙盒）在旧代码里被两层 catch
 * 完全吞掉，界面只剩一句"缓存失败"——用户不知道怎么办，排查的人也拿不到线索。
 * 现在把原因记下来：`cacheTasks` 会把它拼进任务的错误文案（缓存中心可见），
 * 同时按「同一句只打一次」的节奏写 console（`loggingBehavior: "production"` 会转到 logcat）。
 */
let lastNativeFailure = "";
let lastLoggedFailure = "";
/**
 * 「写不进去是因为空间满了」判定。
 *
 * 浏览器侧是 QuotaExceededError（name = "QuotaExceededError"，Chrome 的 message 是
 * "The quota has been exceeded."），原生 Filesystem 在磁盘满时给的是 ENOSPC
 * （"No space left on device"）—— 两者对用户是同一件事：该清空间了。
 * 只认这几种关键字：其它写入失败（权限 / 路径 / 编码）不能被误报成空间问题。
 */
function isSpaceFailure(err: unknown): boolean {
  const name = String((err as { name?: unknown } | null | undefined)?.name || "").toLowerCase();
  const msg = String(err instanceof Error ? err.message : err ?? "").toLowerCase();
  return name.includes("quota") || msg.includes("quota")
    || msg.includes("no space left") || msg.includes("enospc") || msg.includes("not enough space");
}

/** 写入失败的 stage：空间不够时换成用户看得懂的原因，其余原样 */
function failureStage(stage: string, err: unknown): string {
  return isSpaceFailure(err) ? "存储空间不足" : stage;
}

function noteFailure(stage: string, detail: unknown): void {
  const text = String(detail instanceof Error ? detail.message : detail).replace(/\s+/g, " ").slice(0, 140);
  lastNativeFailure = stage + "：" + text;
  if (lastNativeFailure !== lastLoggedFailure) {
    lastLoggedFailure = lastNativeFailure;
    // 一话几十页，失败时同一个原因会刷满日志 —— 只打第一次
    try { console.warn("[jmd] 缓存失败 " + lastNativeFailure); } catch { /* ignore */ }
  }
}

/** 缓存任务失败时的原因（当前会话内最后一次；空字符串 = 没有可用信息） */
export function lastOfflineError(): string {
  return lastNativeFailure;
}

/** 每个缓存任务开始前清空：避免上一次的原因被当成这一次的（只能说"上一次为什么失败"） */
export function resetOfflineError(): void {
  lastNativeFailure = "";
}

/**
 * 封面失败与页失败**分开报**：页缓存失败会让整话 failed（用户会看到原因），
 * 而封面失败的话任务仍然是 done —— 如果不单独留一条日志，
 * "缓存好了但没封面"就永远只能靠猜。
 * 同一个 URL 只打一次（一话只存一张封面，但重试会命中同一条）。
 */
const warnedCovers = new Set<string>();
function warnCoverOnce(url: string): void {
  if (warnedCovers.has(url)) return;
  warnedCovers.add(url);
  if (warnedCovers.size > 50) warnedCovers.clear();
  try { console.warn("[jmd] 封面未缓存（与页图失败常见同一原因：图床不返回跨域头，或该地址已失效） " + url); } catch { /* ignore */ }
}

class NativeBackend implements OfflineBackend {
  readonly kind = "native" as const;
  private pageUrls = new Map<string, string>();

  private dir(id: string): string { return FS_ROOT + "/" + id; }
  private path(id: string, file: string): string { return this.dir(id) + "/" + file; }

  async has(id: string): Promise<boolean> {
    try {
      await (await FS()).Filesystem.readdir({ path: this.dir(id), directory: Directory.Data });
      return true;
    } catch {
      // 目录不存在 —— readdir 会抛，这正是我们想要的"不创建"语义
      return false;
    }
  }

  async hasPage(id: string, url: string): Promise<boolean> {
    const meta = await this.manifest(id);
    return Boolean((meta?.pages || []).some((p) => p.url === url));
  }

  async download(url: string): Promise<Blob | null> {
    // 原生壳里 fetch 由 Capacitor 补丁后的实现提供（无浏览器 CORS 限制），
    // 图床不发 CORS 头也能取到 —— 这条比 Web 端更宽松，是有意的。
    return tryFetch(url);
  }

  async putPage(id: string, page: number, url: string, blob: Blob): Promise<boolean> {
    try {
      // 页图扩展名不能只看 URL 后缀（无后缀图床页地址会被错命名成 .jpg，真实格式是 png/webp 时变坏页）：
      // 先从字节魔数判，再回落 URL 后缀（与封面链 sniffCoverFile 同口径，2026-12-12 审查）
      let ext = "";
      try {
        const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
        ext = sniffImageExt(head);
      } catch { /* 回落到 URL 后缀 */ }
      if (!ext) ext = extOf(url) || "jpg";
      const name = pageFile(page, ext);
      const data = base64FromBuffer(await blob.arrayBuffer());
      // 先写页文件（失败就直接返回，不会留下只有 manifest 的空目录）
      await (await FS()).Filesystem.writeFile({
        path: this.path(id, name),
        data,
        directory: Directory.Data,
        recursive: true
      });
      // 再更新 manifest：原始页地址（Cache 后端靠 URL 找图，这里必须显式存一份）
      const meta = (await this.manifest(id)) || {};
      const pages = (meta.pages || []).filter((p) => p.page !== page);
      pages.push({ page, url, name: pageNameOf(url) });
      pages.sort((a, b) => a.page - b.page);
      await this.writeManifest(id, { ...meta, pages });
      return true;
    } catch (err) {
      noteFailure(failureStage("写入沙盒失败", err), err);
      return false;
    }
  }

  async putCover(id: string, coverUrl: string, blob: Blob | null): Promise<boolean> {
    /**
     * 先落成 `cover.tmp`，等**真实字节**判出格式后再改成 `cover.<ext>`。
     * 直接按 URL 猜后缀会踩两个坑：封面地址常常不带后缀（→ 旧代码落成 `cover.bin`），
     * 或者带一个和真实内容不符的后缀。文件名一旦写错，`<img>` 拿到的 MIME 就可能是
     * `application/octet-stream`，表现正好是「路径都对、图就是不显示」。
     */
    const tmp = COVER_NAME + ".tmp";
    try {
      if (blob) {
        const data = base64FromBuffer(await blob.arrayBuffer());
        await (await FS()).Filesystem.writeFile({
          path: this.path(id, tmp),
          data,
          directory: Directory.Data,
          recursive: true
        });
      } else {
        /**
         * 字节没下到（绝大多数情况是图床不返回 `Access-Control-Allow-Origin`，
         * 而 `fetch(..., { mode: "cors" })` 在 WebView 里会因此直接 reject）。
         *
         * 这里改走原生下载：`Filesystem.downloadFile` 用的是原生 HTTP 栈，
         * **不受 CORS 约束**，也不需要把整张图 base64 过一遍 JS。
         * 这是封面能落盘的最后一层保障 —— 在此之前失败是完全静默的，
         * 表现就是"缓存下来的漫画永远只有首字占位"。
         */
        // downloadFile 不像 writeFile 那样带 recursive，目录得先建好
        await (await FS()).Filesystem.mkdir({ path: this.dir(id), directory: Directory.Data, recursive: true });
        await (await FS()).Filesystem.downloadFile({
          url: coverUrl,
          path: this.path(id, tmp),
          directory: Directory.Data
        });
      }
      // 真实格式：字节魔数 > Content-Type > URL 后缀；都不认识就按 jpg
      // （比 "bin" 可靠得多 —— WebView 按扩展名发 MIME，`.bin` 会拿到 octet-stream）
      const sniffed = await this.sniffCoverFile(id, tmp);
      const ext = sniffed || extFromMime(blob?.type) || extOf(coverUrl) || "jpg";
      await this.replaceCoverFile(id, tmp, COVER_NAME + "." + ext);
      const meta = (await this.manifest(id)) || {};
      await this.writeManifest(id, { ...meta, coverUrl, coverExt: ext });
      return true;
    } catch (err) {
      noteFailure(failureStage("封面写入失败", err), err);
      return false;
    }
  }

  /** 读封面文件头判断图片格式（封面通常几百 KB，这点开销换来文件名与内容一致） */
  private async sniffCoverFile(id: string, name: string): Promise<string> {
    try {
      const r = await (await FS()).Filesystem.readFile({ path: this.path(id, name), directory: Directory.Data });
      if (typeof r.data !== "string" || !r.data) return "";
      return sniffImageExt(base64ToBytes(r.data).subarray(0, 16));
    } catch {
      return "";
    }
  }

  /**
   * 把临时封面改成最终名，并清掉同目录里其它 `cover.*`。
   * 不清旧的会留下 cover.jpg + cover.webp 两份（上次按后缀命名、这次按魔数命名），
   * `coverFileName()` 取到哪张就全看 readdir 的顺序 —— 那是最难查的一类"有时有、有时没有"。
   */
  private async replaceCoverFile(id: string, tmp: string, name: string): Promise<void> {
    const Fs = (await FS()).Filesystem;
    try {
      const r = await Fs.readdir({ path: this.dir(id), directory: Directory.Data });
      for (const f of r.files) {
        if (!COVER_FILE_RE.test(f.name)) continue;
        if (f.name.toLowerCase() === name.toLowerCase()) continue;
        await Fs.deleteFile({ path: this.path(id, f.name), directory: Directory.Data }).catch(() => { /* 已被删掉 */ });
      }
    } catch { /* 目录读不到就让 rename 自己报错 */ }
    try {
      await Fs.rename({ from: this.path(id, tmp), to: this.path(id, name), directory: Directory.Data });
    } catch {
      // 某些平台的 rename 不覆盖已存在的目标：先删再改名
      await Fs.deleteFile({ path: this.path(id, name), directory: Directory.Data }).catch(() => { /* 不存在 */ });
      await Fs.rename({ from: this.path(id, tmp), to: this.path(id, name), directory: Directory.Data });
    }
  }

  /** 封面文件的实际名字（只认磁盘，不认 manifest —— manifest 里那行可能没写成） */
  private async coverFileName(id: string): Promise<string> {
    try {
      const r = await (await FS()).Filesystem.readdir({ path: this.dir(id), directory: Directory.Data });
      const hit = r.files.map((f) => f.name).filter((n) => COVER_FILE_RE.test(n));
      return hit[0] ? hit[0].toLowerCase() : "";
    } catch {
      return "";
    }
  }

  /**
   * manifest 是**文本**，必须显式声明 UTF-8。
   *
   * ⚠️ 这里曾经漏了 `encoding`，代价是「缓存从来没成功过」：
   *    Capacitor Filesystem 的默认语义是**二进制** —— `writeFile` 不给 `encoding` 时，
   *    它会把 `data` 当成 base64 去解码，**非 base64 文本直接抛错**（官方文档原话：
   *    "If you do not provide encoding and use non-base64 data, an error will be thrown"）；
   *    `readFile` 不给 `encoding` 时则按二进制读、**返回 base64 字符串**。
   *    于是 `writeManifest(JSON.stringify(...))` 必然抛错 → 被 `putPage` 的 catch 吞掉 →
   *    每页都返回 false → 整个缓存任务 failed。图片页文件其实写进去了（它是合法 base64），
   *    所以还白占了空间；而 `manifest()` 读回来的是 base64，`JSON.parse` 也必然失败。
   *    两者叠加 = 「任何漫画都缓存不了」，且因为两层 catch 都是静默的，界面上只剩一句"缓存失败"。
   *
   *    页图（putPage / putCover）反而不能加：它本来就是二进制，base64 正是它要的形式。
   */
  private async writeManifest(id: string, meta: { pages?: PageEntry[]; coverUrl?: string; coverExt?: string }): Promise<void> {
    await (await FS()).Filesystem.writeFile({
      path: this.path(id, MANIFEST_NAME),
      data: JSON.stringify(meta),
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      recursive: true
    });
  }

  async manifest(id: string): Promise<{ pages?: PageEntry[]; coverUrl?: string; coverExt?: string } | null> {
    try {
      const r = await (await FS()).Filesystem.readFile({
        path: this.path(id, MANIFEST_NAME),
        directory: Directory.Data,
        encoding: Encoding.UTF8
      });
      const text = typeof r.data === "string" ? r.data : "";
      if (!text) return null;
      // 兼容：修复前若有 manifest 侥幸落盘（某些平台把非 base64 当文本写进去了），
      // 也可能是一段 base64。解析失败时再试一次 base64 解码，避免老用户的目录被判成"无 manifest"。
      try {
        return JSON.parse(text);
      } catch {
        try {
          const decoded = atob(text);
          return decoded ? JSON.parse(decoded) : null;
        } catch {
          return null;
        }
      }
    } catch {
      return null;
    }
  }

  async hasCover(id: string): Promise<boolean> {
    // 以**磁盘上的图**为准：manifest 里那行 `coverUrl` 是"打算存"，不是"已存"。
    // 之前只看 manifest，一旦它被并发写覆盖 / 老版本没写成，就会出现
    // 「图明明在沙盒里，缓存中心却说没封面，于是每次进来都重下一遍」。
    if (await this.coverFileName(id)) return true;
    const meta = await this.manifest(id);
    return Boolean(meta?.coverUrl);
  }

  async listPages(id: string): Promise<Array<{ page: number; ext: string; key?: string }>> {
    try {
      const r = await (await FS()).Filesystem.readdir({ path: this.dir(id), directory: Directory.Data });
      const pages: Array<{ page: number; ext: string }> = [];
      for (const f of r.files) {
        const m = f.name.match(/^p(\d+)\.([a-z0-9]+)$/i);
        if (m) pages.push({ page: Number(m[1]), ext: m[2].toLowerCase() });
      }
      pages.sort((a, b) => a.page - b.page);
      return pages;
    } catch {
      return [];
    }
  }

  async pageUrl(id: string, page: number, ext: string): Promise<string> {
    // 快路径：按调用方给的 ext 直取（绝大多数情况命中，不额外碰文件系统）
    const fastKey = this.path(id, pageFile(page, ext || "jpg"));
    const fastHit = this.pageUrls.get(fastKey);
    if (fastHit) return fastHit;
    try {
      const uri = await (await FS()).Filesystem.getUri({ path: fastKey, directory: Directory.Data });
      const url = Capacitor.convertFileSrc(uri.uri);
      this.pageUrls.set(fastKey, url);
      return url;
    } catch { /* 快路径没这个文件：走下面的真实文件名兜底 */ }
    // 兜底：老缓存的扩展名可能与实际不符（URL 无后缀时曾一律落成 .jpg），
    // 按目录里 `pXXXX.*` 前缀搜真实文件名再取一次（2026-12-12 审查）
    let name = "";
    try {
      const r = await (await FS()).Filesystem.readdir({ path: this.dir(id), directory: Directory.Data });
      name = r.files.map((f) => f.name)
        .find((n) => new RegExp("^p" + String(page).padStart(4, "0") + "\\.", "i").test(n)) || "";
    } catch { /* ignore */ }
    if (!name) return "";
    const key = this.path(id, name);
    const cached = this.pageUrls.get(key);
    if (cached) return cached;
    try {
      const uri = await (await FS()).Filesystem.getUri({ path: key, directory: Directory.Data });
      const url = Capacitor.convertFileSrc(uri.uri);
      this.pageUrls.set(key, url);
      return url;
    } catch {
      return "";
    }
  }

  async coverUrl(id: string, _coverUrl: string): Promise<string> {
    /**
     * 名字从目录里读，不从 manifest 的 `coverExt` 拼。
     * 旧写法在 manifest 缺字段时回落到 `cover.bin` —— 而实际文件可能叫 cover.jpg，
     * 于是 getUri 抛错、函数返回空串，界面就永远只有首字占位。
     */
    let name = await this.coverFileName(id);
    if (!name) {
      const meta = await this.manifest(id);
      const ext = meta?.coverExt || "";
      if (!ext) return "";
      name = COVER_NAME + "." + ext;
    }
    try {
      const uri = await (await FS()).Filesystem.getUri({ path: this.path(id, name), directory: Directory.Data });
      return Capacitor.convertFileSrc(uri.uri);
    } catch {
      return "";
    }
  }

  async removeDir(id: string): Promise<void> {
    try {
      // 作废该话缓存的 file:// URL（pageUrls/pageUrls），避免删后重下拿死链
      for (const k of this.pageUrls.keys()) {
        if (k.startsWith(this.dir(id) + "/")) this.pageUrls.delete(k);
      }
      await (await FS()).Filesystem.rmdir({ path: this.dir(id), directory: Directory.Data, recursive: true });
    } catch { /* 目录不存在：正常 */ }
  }

  async allIds(): Promise<string[]> {
    try {
      const r = await (await FS()).Filesystem.readdir({ path: FS_ROOT, directory: Directory.Data });
      return r.files.filter((f) => f.type === "directory").map((f) => f.name);
    } catch {
      return [];
    }
  }
}

function pageNameOf(url: string): string {
  return pageKeyName(url);
}

// ---------------------------------------------------------------- 后端选择

const cacheBackend = new CacheBackend();
const nativeBackend = new NativeBackend();

/**
 * 后端选择：原生壳（android/ios）用沙盒文件，其余（web / PWA / jsdom 单测）用 Cache API。
 *
 * 🚨 必须**惰性**解析，不能在模块求值时定死：`Capacitor.getPlatform()` 读的是
 * `window.webkit.messageHandlers.bridge` / `window.androidBridge`，而本模块是在应用入口
 * 的依赖图里被求值的 —— 万一那一刻原生桥还没注入完，就会把 Android 也判成 web，
 * 于是整个离线库继续走 Cache API（在原生壳里可能静默不落盘），而且**永远纠不回来**。
 * 缓存一次结果即可：平台在一个进程生命周期内不会变。
 */
let backendCache: OfflineBackend | null = null;
let backendOverride: OfflineBackend | null = null;

function backend(): OfflineBackend {
  if (backendOverride) return backendOverride;
  if (!backendCache) {
    const p = getPlatform();
    backendCache = p === "android" || p === "ios" ? nativeBackend : cacheBackend;
  }
  return backendCache;
}

/** 单测用：钉住某一个后端（不需要伪造整个 Capacitor 桥） */
export function __setBackendForTests(b: "native" | "cache"): void {
  backendOverride = b === "native" ? nativeBackend : cacheBackend;
}

/** 当前后端类型（诊断用：排查"离线到底存哪了"） */
export function offlineBackendKind(): "native" | "cache" {
  return backend().kind;
}

// ---------------------------------------------------------------- 扫描（带记忆）

let scanCache: { at: number; value: Map<string, CachedChapterInfo> } | null = null;
const SCAN_TTL_MS = 1500;

/** 缓存被写入/删除后调用，让下一次扫描重新计算（避免高频扫描同时保证及时性） */
export function invalidateCacheScan(): void {
  scanCache = null;
}

function blank(): Map<string, CachedChapterInfo> {
  return new Map<string, CachedChapterInfo>();
}

/**
 * 扫描「已缓存的话」：目录/cache 名只是候选，必须确认里面有非封面条目。
 *
 * ids 省略 = 全库扫描（后端 keys 之后逐个 open 取条目），结果带 1.5s 记忆。
 * ids 传入 = **只查这几话**（先 has() 再 open）：进某本书的缓存详情、阅读器切话
 * 只需要自己那几十话，没必要把整机所有目录都读一遍 —— 老机型上这是"进详情页要等半天"的主因。
 */
export async function scanCachedChapters(ids?: Iterable<string>): Promise<Map<string, CachedChapterInfo>> {
  const filtered = ids !== undefined;
  if (!filtered && scanCache && Date.now() - scanCache.at < SCAN_TTL_MS) return scanCache.value;
  const value = blank();
  try {
    const names = filtered
      ? Array.from(new Set(Array.from(ids!, (x) => String(x)).filter(Boolean)))
      : await backend().allIds();
    await Promise.all(names.map(async (id) => {
      try {
        if (filtered && !(await backend().has(id))) return; // 不存在直接跳过
        const pages = await backend().listPages(id);
        const cover = await backend().hasCover(id);
        // 判据与 1.7.2 修复一致：**有页才算已缓存**；只有封面 / 空目录不算（但封面单独记下来）
        if (pages.length > 0) value.set(id, { pages: pages.length, cover });
        else if (cover) value.set(id, { pages: 0, cover: true });
      } catch { /* 单个目录读失败不影响其它 */ }
    }));
  } catch { /* ignore */ }
  if (!filtered) scanCache = { at: Date.now(), value };
  return value;
}

// ---------------------------------------------------------------- blob 游标（阅读器内存管理）

const activeBlobURLs = new Set<string>();

/** 离线读页的并发度：老机型上 8 已经能把"等它一张张转 blob"的时间压掉大半 */
const OFFLINE_READ_CONCURRENCY = 8;

/**
 * blob 游标：换话/换源前调用，返回当前已创建的 blob 数量。
 * 配合 releaseOfflinePageUrlsBefore()，只释放"上一话"的 blob —— 若换话时立刻全放，
 * 屏上还没被替换掉的旧页图片会瞬间裂开（blob URL 已失效）。
 * native 后端给的是 file:// 地址，不需要 revoke，但游标本身仍然要维护（语义一致）。
 */
export function blobCheckpoint(): number {
  return activeBlobURLs.size;
}

/** 释放游标之前的 blob（本次新加的保留）；返回释放数量 */
export function releaseOfflinePageUrlsBefore(cursor: number): number {
  let i = 0;
  let n = 0;
  for (const url of activeBlobURLs) {
    if (i++ >= cursor) break;
    try { URL.revokeObjectURL(url); n += 1; } catch { /* ignore */ }
    activeBlobURLs.delete(url);
  }
  return n;
}

/** 释放全部离线阅读 blob URL（阅读器卸载时调用，防止内存泄漏） */
export function releaseOfflinePageUrls(): number {
  let n = 0;
  for (const url of activeBlobURLs) {
    try { URL.revokeObjectURL(url); n += 1; } catch { /* ignore */ }
  }
  activeBlobURLs.clear();
  // 封面 blob URL 也在这批里被 revoke 了：同步作废后端缓存，否则下次拿到死链
  cacheBackend.invalidateCoverUrls();
  return n;
}

function trackBlob(url: string): string {
  if (url.startsWith("blob:")) activeBlobURLs.add(url);
  return url;
}

// ---------------------------------------------------------------- 对外 API

/** 把已缓存页替换成本地地址；该话没有缓存时原样返回（不创建任何东西） */
export async function toOfflinePageUrls(id: number | string, pages: ReadPage[]): Promise<ReadPage[]> {
  const sid = String(id);
  try {
    if (!(await backend().has(sid))) return pages;
  } catch {
    return pages;
  }
  // 逐页串行会退化成 N 次往返（40 页 = 40 次 readdir+blob），改成有界并发：保序写回数组
  const out: ReadPage[] = new Array(pages.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= pages.length) return;
      const p = pages[i];
      try {
        // 用**真实页号**而不是数组下标：中途有页失败过的话页号会有洞（1,2,4…），
        // 下标会把第 4 页当第 3 页去找，读到的就是空（回落联网）。
        const url = await backend().pageUrl(sid, p.page || i + 1, extOf(p.image) || "jpg");
        if (!url) { out[i] = p; continue; }
        // blob URL 会丢失文件名；scramble 重排需要原名，因此随页携带
        out[i] = { page: p.page, image: trackBlob(url), name: p.name || pageFileName(p.image) };
      } catch {
        out[i] = p;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OFFLINE_READ_CONCURRENCY, Math.max(pages.length, 1)) }, worker));
  return out;
}

function pageFileName(url: string): string {
  return pageKeyName(url);
}

/**
 * 从落盘内容反推页列表：IndexedDB 记录丢失（老版本配额溢出/迁移中断）时，
 * 只要图片还在就能继续离线阅读。scramble 需要的 scrambleId 由调用方另行补。
 */
export async function pagesFromCache(id: number | string): Promise<ReadPage[]> {
  const sid = String(id);
  try {
    if (!(await backend().has(sid))) return [];
    const list = await backend().listPages(sid);
    if (list.length === 0) return [];
    const meta = await backend().manifest(sid);
    const byPage = new Map<number, PageEntry>();
    for (const p of meta?.pages || []) byPage.set(p.page, p);
    return list.map((item) => {
      const entry = byPage.get(item.page);
      // 原始地址来源按后端分：Cache 后端就是 cache 里的 URL（item.key）；
      // native 后端靠 manifest 里存的 url（页文件名 p0001.webp 无法还原原地址）
      const url = entry?.url || item.key || "";
      return {
        // 页号以 listPages 给的真实页号为准（item.page），**不能**用数组下标 i+1：
        // 中途有页失败过的话页号有洞，下标会把第 3 页重新编号成第 2 页，之后取图就错位了。
        page: entry?.page ?? item.page,
        image: url,
        name: entry?.name || (url ? pageFileName(url) : "p" + String(item.page).padStart(4, "0"))
      };
    });
  } catch {
    return [];
  }
}

/**
 * 同一话的写入必须串行。
 *
 * 原因：写一页要做三件事 —— 分配页号、写页文件、更新 manifest（读-改-写）。
 * 这三件事没有一件是并发安全的：
 *   · 页号来自「现在已有几页」，4 个并发会读到同一个数 → **拿到同一个页号**；
 *   · manifest 后写者会用旧快照覆盖先写者 → **丢掉刚加的页条目**。
 * 两者叠加的实际后果（2026-12 实测）：8 页并发缓存，目录里只剩 2 页，且是每批
 * 最后完成的那一页 —— 打开缓存漫画就是"缺页 + 顺序乱"。
 *
 * 下载仍然并发（那是耗时大头），只把落盘这一小段排队。
 */
const writeLocks = new Map<string, Promise<unknown>>();

function withWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  // 前一次失败也要继续排队（否则一次写失败会把这一话后续所有写全部短路）
  const next = prev.then(fn, fn);
  // 尾巴统一吃掉异常，只用来串行，不承载结果
  const tail = next.then(() => undefined, () => undefined);
  writeLocks.set(key, tail);
  // 队列空了就把 key 回收：缓存中心的章节数可以很多，别让它变成一张只增不减的表
  void tail.then(() => { if (writeLocks.get(key) === tail) writeLocks.delete(key); });
  return next;
}

/**
 * 缓存单页图片（已存在则跳过）；先下载成功再落盘，避免失败留下空目录。
 *
 * `page` = **该页在原始页列表里的序号（1 起）**，由调用方按页列表下标传入。
 * 不传时才回落到"数目录"（老调用方式，仅串行场景正确）。
 */
export async function cachePage(id: number | string, url: string, page?: number): Promise<boolean> {
  const sid = String(id);
  try {
    if (await backend().hasPage(sid, url)) return true; // 幂等：同一张图不重复下载
  } catch { /* 继续走下载 */ }
  const blob = await backend().download(url);
  if (!blob) {
    // 下载失败与写入失败是两种完全不同的故障（网络/图床 vs 沙盒/权限），必须区分记录
    noteFailure("图片下载失败", url);
    return false;
  }
  // 页号分配 + 写文件 + 写 manifest 一起进锁：下载并发，落盘串行
  return withWriteLock(sid, async () => {
    const finalPage = await nextPageIndex(sid, url, page);
    return backend().putPage(sid, finalPage, url, blob);
  });
}

/**
 * 该 URL 应该落在第几页。
 *
 * 优先级：
 *   1. manifest 里见过同一张图 → 复用原页码（重下/续下不重排，幂等）；
 *   2. 调用方给了原始序号且该页号还空着 → 用它（**批次并发下唯一可靠的顺序来源**：
 *      "目录里有几页"只能说下一个空位，下载完成顺序一变页序就跟着乱）；
 *   3. 其余情况（老调用、换源未清空）→ 追加到末尾，保持原有语义。
 */
async function nextPageIndex(id: string, url: string, hint?: number): Promise<number> {
  const meta = await backend().manifest(id);
  const pages = meta?.pages || [];
  const known = pages.find((p) => p.url === url);
  if (known) return known.page;
  if (hint && hint > 0 && !pages.some((p) => p.page === hint)) return hint;
  const list = await backend().listPages(id);
  const used = new Set(list.map((x) => x.page));
  // max + 1 而不是 length + 1：页号可能有洞（某页失败过），length 会撞上已占用的号
  return (used.size ? Math.max(...used) : 0) + 1;
}

/** 封面按 URL 缓存在专辑同目录（key 与页面图区分）；同样先下载成功再写 */
export async function cacheCover(id: number | string, coverUrl: string): Promise<boolean> {
  const sid = String(id);
  if (!coverUrl) return false;
  try {
    const meta = await backend().manifest(sid);
    // 已经有同一张就跳过（避免每次打开缓存中心都重下一遍）
    if (meta?.coverUrl === coverUrl) return true;
  } catch { /* 继续 */ }
  const blob = await backend().download(coverUrl);
  /**
   * `blob === null` 也照样交给后端 —— native 侧会用原生下载再试一次。
   * 这条退路是为了绕开 WebView 的 CORS：图床普遍不给 `Access-Control-Allow-Origin`，
   * 而 `<img src>` 不受 CORS 约束，所以「列表有封面、缓存没有」完全可能同时成立。
   */
  // 封面写入与 putPage 共用同一把按 id 的写锁：putCover 的文件操作 + manifest 更新
  // 不能与并发的 putPage 互相覆盖（2026-12-12 审查）
  const ok = await withWriteLock(sid, async () => backend().putCover(sid, coverUrl, blob));
  if (ok) {
    // 扫描结果有 1.5s 记忆：不主动作废的话，刚补上的封面在缓存中心里要等过期才出现
    invalidateCacheScan();
  } else {
    warnCoverOnce(coverUrl);
  }
  return ok;
}

/**
 * 补封面：给「页已经缓存、但封面没有」的话补一次。
 *
 * 这是历史数据的唯一出口 —— 2.3.3 及更早版本里整话缓存是失败的（manifest 写不进去），
 * 页图却已经落盘（它在 manifest 之前写），于是留下一批"有页、无 manifest、无封面"的半成品目录。
 * 升级后这些目录不会自己重跑任务，封面也就永远补不上。
 */
export async function ensureCovers(list: Array<{ id: string; cover?: string }>, limit = 6): Promise<number> {
  let fixed = 0;
  for (const t of list) {
    if (fixed >= limit) break;
    if (!t.cover || !t.id) continue;
    // 封面在 = 不用管；目录都不在 = 不是已缓存的话（补了会凭空造目录）
    if (await backend().hasCover(t.id)) continue;
    if (!(await backend().has(t.id))) continue;
    if (await cacheCover(t.id, t.cover)) fixed += 1;
  }
  return fixed;
}

/**
 * 读取已缓存封面（cache 不存在时直接返回空，不创建任何东西）。
 *
 * `coverUrl` 允许为空：**封面在不在磁盘上，和调用方记不记得那张图的地址是两件事**。
 * 老任务、从缓存中心/收藏进阅读器缓存的那些话，任务里的 `cover` 字段可能是空串，
 * 但图早就存下来了 —— 原来这里 `if (!coverUrl) return ""` 把这种情况全判死，
 * 于是用户看到的就是「缓存好了，但永远没有封面」。
 */
export async function cachedCoverUrl(id: number | string, coverUrl = ""): Promise<string> {
  const sid = String(id);
  try {
    if (!(await backend().has(sid))) return "";
    const url = await backend().coverUrl(sid, coverUrl);
    return url ? trackBlob(url) : "";
  } catch {
    return "";
  }
}

/**
 * 等某一话的写队列清空。
 * 删目录（重下 / 清理）之前必须等：锁把落盘推迟了，若不等待，
 * "删除"会发生在"在途的写"之前，删完又被写回几页旧图 —— 新任务从第 1 页重来，就撞车了。
 */
export async function waitWritesIdle(id: number | string): Promise<void> {
  const tail = writeLocks.get(String(id));
  if (tail) await tail.catch(() => { /* 结果不影响删除 */ });
}

export async function deleteAlbumCache(id: number | string): Promise<void> {
  try {
    await waitWritesIdle(id);
    await backend().removeDir(String(id));
    invalidateCacheScan();
  } catch { /* ignore */ }
}

/** 清理全部离线专辑缓存（含封面），返回删除的专辑缓存数量 */
export async function clearAllAlbumCaches(): Promise<number> {
  let n = 0;
  try {
    await Promise.all([...writeLocks.values()].map((p) => p.catch(() => undefined)));
    const ids = await backend().allIds();
    await Promise.all(ids.map(async (id) => {
      try { await backend().removeDir(id); n += 1; } catch { /* ignore */ }
    }));
  } catch { /* ignore */ }
  invalidateCacheScan();
  return n;
}

/**
 * 清理零条目的空目录/cache（历史版本 caches.open 副作用留下的垃圾）。
 * exclude 传「正在下载中的话 id」，避免打断进行中的任务。
 */
export async function pruneEmptyCaches(exclude: Set<string> = new Set()): Promise<number> {
  let n = 0;
  try {
    const all = backend().kind === "cache" ? (await rawCacheNames()) : await backend().allIds();
    await Promise.all(all.map(async (id) => {
      if (exclude.has(id)) return;
      try {
        const pages = await backend().listPages(id);
        const meta = await backend().manifest(id);
        const hasCover = backend().kind === "cache"
          ? await backend().hasCover(id)   // Web 后端：封面存在时不算空（manifest 恒 null，旧判据会误删纯封面缓存）
          : Boolean(meta?.coverUrl);
        if (pages.length === 0 && !hasCover) {
          await backend().removeDir(id);
          n += 1;
        }
      } catch { /* ignore */ }
    }));
  } catch { /* ignore */ }
  if (n > 0) invalidateCacheScan();
  return n;
}

/** Cache 后端下"所有离线 cache 名"（含空 cache —— allIds 会把空的过滤掉，这里需要全量） */
async function rawCacheNames(): Promise<string[]> {
  if (typeof window === "undefined" || !("caches" in window)) return [];
  try {
    const names = await caches.keys();
    return names.filter((n) => n.startsWith(OFFLINE_PREFIX)).map((n) => n.slice(OFFLINE_PREFIX.length));
  } catch {
    return [];
  }
}
