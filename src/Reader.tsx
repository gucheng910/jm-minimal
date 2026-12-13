import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { client } from "./core/api";
import { cacheList, enqueueCache, type CacheTaskMeta } from "./core/cacheTasks";
import { blobCheckpoint, pagesFromCache, releaseOfflinePageUrls, releaseOfflinePageUrlsBefore, scanCachedChapters, toOfflinePageUrls, type CachedChapterInfo } from "./core/offline";
import { chapterLabel, getChapter, listChapters, type BookChapter, type ChapterMeta } from "./core/offlineMeta";
import { saveHistory } from "./core/history";
import { useBackHandler } from "./hooks/useBackHandler";
import { popSheetLock, pushSheetLock } from "./core/uiLocks";
// 阅读器内 4 个弹层（更快的源 / 阅读设置 / 换话 / 选话缓存）已整体搬到 ui/sheets：
// 外壳走 ui/blocks 的 Sheet，弹体各自独立成组件。Reader 这边只留状态与调用。
import { ReaderCacheSheet, ReaderChapterSheet, ReaderSettingsSheet, ReaderSourceSheet } from "./ui/sheets";
import LottieLoader from "./ui/LottieLoader";
import { measureImagesSmart, pickFastestSource, type SpeedItem } from "./core/speed";
import { loadChromeLayout, saveChromeLayout, toggleChromeUnit, visibleChromeUnits } from "./core/chromeLayout";
import type { ChromeLayoutConfig } from "./core/chromeLayout";
import { READER_AUTOHIDE_MS, applyReaderStyle, clearReaderStyle, loadReaderStyle } from "./core/readerStyle";
import type { ReaderStyleConfig } from "./core/readerStyle";
import { TAP_ZONES_CONTINUOUS, TAP_ZONES_SINGLE, loadTapInvert, resolveTapAction, saveTapInvert } from "./core/tapZones";
import { READER_STATUS_UNITS, READER_TOOL_UNITS, READER_TOP_UNITS, renderChromeUnits } from "./ui/chrome/units";
import type { ReaderStatusCtx, ReaderToolCtx, ReaderTopCtx } from "./ui/chrome/units";
import { pushToast } from "./ui/toast";
import { deseaOn, makeCanvas, needsUnscramble, pageNameOf, pageNeedsUnscramble, scrambleSliceCount, SEAM_VISIBLE_SCORE, setDeseam } from "./core/scramble";
import { cancelFused, decodeFusedPage, fusedHostBlocked, offloadAvailable, paintScrambled, releaseScrambleWorker, retainScrambleWorker, type PaintResult } from "./core/scrambleOffload";
import { resolveReaderScrollHost, scrollByHost, scrollToTopOf, scrollTopOf } from "./core/scrollHost";
import { prefersReducedMotion, type SpringAnimation } from "./core/spring";
import { chapterEstimate, pageWindow, prefetchOrder, ratioPct, windowCounts, type ScrollDir } from "./core/readerWindow";
import { NO_SEAM, UI_KEYS } from "./core/constants";
import { isLowFx } from "./core/lowfx";
import type { ReadPage } from "./core/types";
import type { BookMeta } from "./core/offlineMeta";
import { emit, on } from "./core/bus";

type ReaderMode = "continuous" | "single";

// 阅读模式的存储键统一走 UI_KEYS（原来这里和 core/constants.ts 各写了一份字面量）
const MODE_KEY = UI_KEYS.readerMode;

/** 翻页预取页数（非低配机）；低配机由 isLowFx() 降到 1 页 */
const PRELOAD_AHEAD_PAGES = 6; // 预加载前探（fetch+decode）：慢网下给追赶留余量
/**
 * 预取的**反方向**名额（最多再取几页）。
 *
 * 旧实现固定 [current-1, current+1..+6]：往下的主动预取有 6 页、往上只有 1 页。
 * 可 <img> 的懒加载只提前约 1~2 屏（4G 下 1250px），快滑回翻时上面的图根本还没开始取 ——
 * 这就是「翻到后面再往上翻，前面的内容加载不出来」的另一半来源。
 * 现在**两个方向都主动预取**，名额随滚动方向对调（见下面的 ahead/behind 计算）。
 * 不能给太多：预取的 Image 持有解码后的位图（一页 1200×1800 ≈ 8.6MB）。
 */
const PRELOAD_BACK_PAGES = 2;
/** 预取防抖：停下翻页 60ms 后再发请求（原来是 180ms，快速连翻时等于没预取） */
const PRELOAD_DEBOUNCE_MS = 120; // 预加载节流间隔（距上次执行不足这个值时排尾巴，见预加载 effect）

/**
 * 连续模式的**窗口化渲染**：只有视口附近的这些页真正挂载 `<figure>`+`<img>`，
 * 其余页退化成"比例盒占位"——同一个 `.jm-figure` 类、同样的 `--jm-ar` 撑高，
 * 只是里面**没有 img、没有 canvas**。
 *
 * 为什么必须做：整章一次性挂载时，每页不只有一个解码后的位图，切块重排还会给每页
 * 额外留一张**全分辨率 CPU 画布**（core/scramble 的 `willReadFrequently`，
 * 一张 1200×1800 就是 8.6 MB），200 页的章节光画布就过 GB —— 于是滚动掉帧、
 * WebView 被系统回收。占位页一换，位图和画布随 DOM 一起回收（canvas 是插在
 * figure 里的，React 卸载 figure 时自然带走了它）。
 *
 * 取值权衡：一屏约放得下 1.5~2 页 → 前 4 页 ≈ 提前两屏开始解码，够一次普通手势滑动；
 * 后 2 页让"往回翻一点"不必重新解码。低配机（isLowFx）再砍一半，别和主线程抢解码。
 */
// 前后名额不再写死：它现在**跟着滚动方向变**（往下 6/3、往上 3/6、停稳 5/4，低配减半），
// 数据层在 core/readerWindow 的 windowCounts（有单测）。总名额与改造前同量级，内存不涨。
// 旧实现固定 6/3 —— 往上翻时「下一屏」在上侧，只有 3 页余量，一快就被占位盒追上。

interface Props {
  albumId: number | string;
  pages: ReadPage[];
  title: string;
  scrambleId?: number | string;
  onBack: () => void;
  meta?: { author?: string; category?: string; cover?: string };
  /** 书级元数据（简介/标签/作者/目录）：缓存时一并写入 IDB，离线详情页依赖它 */
  bookMeta?: BookMeta;
  /** 当前话名称（"第12话"）与序号 */
  chapterName?: string;
  chapterSort?: number;
  /**
   * 在阅读器内换了话：把新话回写给外层（详情页同步"当前话"）。
   * 不接这个回调就会出现"阅读器里翻了好几话，退回详情页还停在进入时那一话"。
   */
  onChapterChange?: (id: string, label: string, sort?: number) => void;
  /** 离线阅读模式：隐藏图源测速/切换等在线功能 */
  offline?: boolean;
}

function imageName(p: ReadPage): string {
  if (p.name) return p.name;
  const clean = (p.image || "").split("?")[0].split("/").pop() || "";
  return clean.replace(/\.(webp|jpg|jpeg|png|gif)$/i, "");
}

/**
 * 页图 URL（带一次去重的诊断日志）。
 * 放在模块级：窗口化之后只有挂载中的那几页会调用它，日志量随之降到"真正取过的页"。
 */
function pageSrc(p: ReadPage): string {
  const src = p.image;
  const key = imageName(p) + "|" + src;
  if (!loggedSrc.has(key)) {
    if (loggedSrc.size >= LOGGED_SRC_MAX) loggedSrc.clear(); // 容量上限：不随着阅读时长无界增长
    loggedSrc.add(key);
    jlog("pageSrc page=" + imageName(p) + " → " + src.split("//").slice(-1)[0].slice(0, 70));
  }
  return src;
}

// 去条纹 = 纯本地图像修复（不消耗额外流量）：
//   按条带边界量测"超额跳变"，未达标的做逐列加权垂直高斯（平坦列全量、
//   有垂直细节或落着内容横边的列一点不动），修完复测该边界，没换来改善就回滚收工。
// 可见阈值（1.0）在 core/scramble 里定义一次（SEAM_VISIBLE_SCORE），这里不再各写一份。

function jlog(...args: unknown[]) {
  try { console.log("[jmd]", ...args); } catch { /* ignore */ }
}
/**
 * 调试日志去重用的 Set —— **必须有上限**。
 * 原本只 add 不删：翻一部长篇会把整本书每一页的 URL 常驻内存（审查发现的无界增长）。
 * 到顶就整体清空（比 LRU 简单，且这里只是日志去重，偶尔重复打一条无所谓）。
 */
const LOGGED_SRC_MAX = 300;
const loggedSrc = new Set<string>();

// 带 CORS 加载失败（个别图床不发 CORS 头）时，回退为普通加载——此时 canvas 会被污染，
// 评分/平滑会自动跳过（见 measureSeamScore 的 try/catch），不影响阅读
let expressHintShown = false;

/**
 * 正文页失败后的重试节奏（毫秒）。
 *
 * 为什么必须有：这里以前只重试 **一次**（去 crossorigin 再拉一遍），失败就把该页永久钉死
 * —— 2026-10-06 用无头 Chromium 复现过：把 /media/photos/* 断 6 秒再放开，
 * 页面 15 秒后依然是 77 张全失败、0 张成功，永远不会自己恢复。
 * 用户看到的就是"首次进阅读器正文加载不出来"，只能靠「换源」把 <img> 重挂一遍才好
 * （这也解释了"更快的源选中的依然是当前源，却能加载出正文"——起作用的是重挂，不是换源）。
 *
 * 节奏：先用快速退避打掉瞬时抖动（首次连接被 reset / 图床抽风），再放慢继续试。
 * 与列表封面（ui/AlbumCard 的 Cover）同一套思路，封面能自愈、正文也必须能。
 */
const PAGE_RETRY_DELAYS = [700, 1500, 3000, 8000, 20000];
/**
 * 快速退避用尽后的慢速恢复间隔：这时页面已经亮出"点按重试"，
 * 但我们仍然每隔 30s 自己再试一次 —— 否则"断网/图床抽风几十秒后恢复"的场景，
 * 还得让用户一页一页手点（原来连一次重试都没有，只能整本换源）。
 */
const PAGE_RETRY_SLOW_MS = 30000;
/** 页图挂起看门狗阈值：连接挂死时 img 既不 load 也不 error，超时按失败走同一条退避重试链 */
const PAGE_STALL_MS = 15000;
/** 快速 5 次 + 慢速 8 次（≈4 分钟）后彻底放弃，避免死图床一直空跑 */
const PAGE_RETRY_MAX = PAGE_RETRY_DELAYS.length + 8;
/** 同一话内累计这么多页彻底失败就自动换源一次 */
const PAGE_FAIL_HEAL_MIN = 3;
/** 一话最多自动换源几次 / 两次之间至少隔多久 */
const PAGE_HEAL_MAX = 2;
const PAGE_HEAL_COOLDOWN_MS = 60 * 1000;

/**
 * 右侧浮标：把"轻点"和"拖动"分开的位移阈值（px）。
 *
 * 为什么必须有它：浮标常时可命中之后，右边缘那 22px 上的每一次按下都会先落到浮标上。
 * 没有阈值的话，触摸时那几像素的抖动就会被判成"拖动进度条"，于是**轻点右边缘翻页**
 * 会变成"跳到与手指高度成正比的那一页"——一个 300 话的章节里差几十页。
 * 6px 远小于人手抖动之外的有意拖动，也不会让人感觉"拖不动"。
 */
const RAIL_DRAG_PX = 6;

/** 重试用的独立 URL：换 URL 才能绕开浏览器里那条失败的缓存记录（同 Cover 的 retry=N 招数） */
function retryUrl(src: string, n: number): string {
  const clean = src.replace(/[?&]retry=\d+/g, "");
  return clean + (clean.includes("?") ? "&" : "?") + "retry=" + n;
}

function pageBoxOf(im: HTMLImageElement): HTMLElement | null {
  return im.closest<HTMLElement>(".jm-figure, .jm-single-wrap");
}

/** 定时器挂在元素上，翻页/卸载时能清掉，避免离场元素还去发请求 */
const pageRetryTimers = new Map<HTMLImageElement, number>();
function clearPageRetry(im: HTMLImageElement): void {
  const t = pageRetryTimers.get(im);
  if (t) { window.clearTimeout(t); pageRetryTimers.delete(im); }
}

/**
 * 页图加载失败的统一处理：CORS 回退 → 退避重试 → 彻底失败时标记 + 通知阅读器自愈。
 * 模块级是因为它只碰 DOM 与定时器；需要"上报失败"时通过 ctx 回调交给组件（组件才拿得到状态）。
 */
function handlePageImgError(e: React.SyntheticEvent<HTMLImageElement>, onGiveUp: () => void): void {
  const im = e.currentTarget;
  if (!im.dataset.origSrc) im.dataset.origSrc = im.src;
  // express（图源 0 / 快速通道）实测只给 logo 不给正文图（photos 被 CDN 重置）：
  // 用户手动选到它时给一次明确提示，而不是对着一片黑猜哪里坏了（每次会话只提示一次）
  if (!expressHintShown && String(client.imageShunt) === "0" && /jm-page|jm-single/.test(im.className)) {
    expressHintShown = true;
    pushToast("快速通道（图源 0）拉不到正文图，请到「换源」换回普通图源", "err");
  }
  const n = Number(im.dataset.retryN || "0");
  if (n === 0) {
    // 第 1 次：图床可能不发 CORS 头 → 去掉 crossorigin 立刻重来（canvas 变污染只影响去条纹）
    im.dataset.retryN = "1";
    im.removeAttribute("crossorigin");
    im.src = im.dataset.origSrc;
    return;
  }
  if (n >= PAGE_RETRY_MAX) {
    markPageFailed(im, onGiveUp);
    return;
  }
  im.dataset.retryN = String(n + 1);
  // 快速退避阶段：只重试，不打扰用户；转入慢速阶段后先把失败态亮出来（并上报一次）
  const fast = n <= PAGE_RETRY_DELAYS.length;
  const delay = fast ? PAGE_RETRY_DELAYS[n - 1] : PAGE_RETRY_SLOW_MS;
  if (!fast) markPageFailed(im, onGiveUp);
  clearPageRetry(im);
  const timer = window.setTimeout(() => {
    pageRetryTimers.delete(im);
    // 窗口化之后页会随滚动卸载：元素已经不在文档里就不要再拉一遍
    // （设置一个游离 <img> 的 src 照样会发请求，等于给已经看不见的页白烧流量）
    if (!im.isConnected) return;
    im.src = retryUrl(im.dataset.origSrc || im.src, n);
  }, delay);
  pageRetryTimers.set(im, timer);
  jlog("page retry " + n + "/" + PAGE_RETRY_MAX + " in " + delay + "ms page=" + (im.dataset.page || "?"));
}

/** 标记"这页彻底失败"并只上报一次（同一页重复报会让自愈阈值提前达成） */
function markPageFailed(im: HTMLImageElement, onGiveUp: () => void): void {
  const box = pageBoxOf(im);
  if (box && box.dataset.failed !== "1") {
    box.dataset.failed = "1";
    // 图床健康评分：这一张彻底失败了 → 记一笔（连续失败会让该 host 进入退避冷却，见 core/hostHealth）
    client.noteImageResult(im.dataset.origSrc || im.src, false, "page give up");
    onGiveUp();
  }
}

/** "点按重试"：清掉失败态与计数，从原地址重新来一轮 */
function resetPageImage(im: HTMLImageElement): void {
  clearPageRetry(im);
  delete im.dataset.retryN;
  const box = pageBoxOf(im);
  if (box) delete box.dataset.failed;
  const src = im.dataset.origSrc || im.src;
  im.src = retryUrl(src, Date.now() % 100000); // 换 URL：绕开失败缓存
  jlog("page retry by tap page=" + (im.dataset.page || "?"));
}

// —— 去条纹（接缝修复）延后执行 ——
// 重排（拼回切块）是「能不能读懂」的前提，必须随图片加载立刻出图；
// 去条纹只是画质优化，实测单页 measure+smooth 最坏 191 ms，同步做会把主线程堵死，
// 导致后续图片迟迟不加载、切片迟迟不重排。所以：先出未修复的图 → 进入视口后再修。
//
// v2.3.x 起这两步都尽量在 **Worker** 里跑（core/scrambleOffload）：主线程只把回来的位图贴一次。
// 没有 Worker 的老内核自动降级成原来那套同步路径，下面的队列/空闲调度两种路径共用。
/** img=普通 <img> 页（从元素重绘）；fusedSrc=融合页（无 <img>，Worker 整趟重取字节） */
interface SeamTask { pageName: string; parts: number; img?: HTMLImageElement; fusedSrc?: string }
const seamTasks = new WeakMap<HTMLCanvasElement, SeamTask>();
const seamQueue: HTMLCanvasElement[] = [];
let seamPumping = false;
let seamObserver: IntersectionObserver | null = null;

function idleRun(cb: () => void): void {
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") ric(cb, { timeout: 1500 });
  else window.setTimeout(cb, 40);
}

function ensureSeamObserver(): IntersectionObserver | null {
  if (seamObserver) return seamObserver;
  if (typeof IntersectionObserver === "undefined") return null;
  seamObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const cv = e.target as HTMLCanvasElement;
      seamObserver?.unobserve(cv);
      if (cv.isConnected && !cv.dataset.seamRepaired) enqueueSeam(cv);
    }
  }, { rootMargin: "400px 0px" });
  return seamObserver;
}

function enqueueSeam(cv: HTMLCanvasElement): void {
  if (seamQueue.includes(cv)) return;
  seamQueue.push(cv);
  pumpSeam();
}

/**
 * 修一条边界的接缝，并把诊断打进 [jmd] 日志。
 * 日志字段与改造前逐字一致（判定值 / 残留 / 边界跳变 / 干净列数 / 剔除列数 / 保留遍数）——
 * 唯一区别是这些数据现在由 Worker 回传，而不是在这里同步量出来。
 */
/** 融合页的二遍修复：让 Worker 整趟重取字节并顺带修复，回传位图贴回同一画布（尺寸不变） */
async function repairFusedSeam(cv: HTMLCanvasElement, task: SeamTask): Promise<PaintResult> {
  /**
   * 二遍修复是画质活：分数给一个大常数，让它在优先级队列里**永远排在读者正要看的页后面**
   * （否则滑过一屏时几页修复的 smoothSeams 会挡住真正要出图的那几页）。
   * key 与首遍不同：两者是不同的计算，不能共用去重表里的同一个 Promise。
   */
  const fused = await decodeFusedPage(task.fusedSrc as string, task.parts, true, SEAM_VISIBLE_SCORE, {
    key: "fused-repair:" + task.fusedSrc,
    score: () => 1000,
  }).catch(() => null);
  if (!fused) return { ok: false, fixed: 0, bands: [], offloaded: true };
  const ctx = cv.getContext("2d");
  if (!ctx) { try { fused.bitmap.close(); } catch { /* ignore */ } return { ok: false, fixed: 0, bands: [], offloaded: true }; }
  /**
   * 按**目标画布尺寸**贴：主线程画布已按显示盒分配（见 ReaderFusedPage 的首遍 effect），
   * 这里若按位图原始尺寸贴，只会画进左上角一块（看起来像"修复把图裁了"）。
   */
  ctx.drawImage(fused.bitmap, 0, 0, cv.width, cv.height);
  try { fused.bitmap.close(); } catch { /* ignore */ }
  return { ok: true, fixed: fused.fixed, bands: fused.bands, offloaded: true };
}

async function repairSeams(cv: HTMLCanvasElement, task: SeamTask): Promise<void> {
  const res = task.fusedSrc
    ? await repairFusedSeam(cv, task)
    : task.img
      ? await paintScrambled(cv, task.img, { parts: task.parts, repair: true, threshold: SEAM_VISIBLE_SCORE }).catch(() => null)
      : null;
  if (!res || !res.ok) return;
  const bandLines: string[] = [];
  let bands = 0;
  let bad = 0;
  let maxLevel = 0;
  let maxEnd = 0;
  let sumDrop = 0;
  for (const info of res.bands) {
    bands += 1;
    if (info.level > maxLevel) maxLevel = info.level;
    if (info.endLevel > maxEnd) maxEnd = info.endLevel;
    if (info.level <= SEAM_VISIBLE_SCORE) continue;
    bad += 1;
    sumDrop += Math.max(0, info.jumpBefore - info.jumpAfter);
    // 每条超标边界都记全：判定值 / 残留 / **边界跳变（肉眼指标）** / 干净列数 /
    // 被内容判据剔除的列数 / 保留遍数。
    // 「跳变降了多少」是验收指标（2026-10-10 的回归就是只量遍数才放过去的）；
    // 「干净列数 + 剔除列数」用来判断判定是否过严。
    bandLines.push("b=" + info.b + " lv=" + info.level.toFixed(2) + "→" + info.endLevel.toFixed(2) +
      " 跳" + info.jumpBefore.toFixed(0) + "→" + info.jumpAfter.toFixed(0) +
      " n=" + info.n + " 剔除=" + info.rejected + " 修" + info.repaired);
  }
  const tail = bad === 0
    ? " 达标跳过"
    : (sumDrop > 0 ? " → 跳变共降 " + sumDrop.toFixed(0) + " 灰阶（保留 " + res.fixed + " 遍，残留 " + maxEnd.toFixed(2) + "）"
                   : " → 未修（回滚 / 样本不足）");
  jlog("seam page=" + task.pageName + " 超额 " + maxLevel.toFixed(2) + "，超标 " + bad + "/" + bands + " 条边界" + tail + (res.offloaded ? " [worker]" : ""));
  if (bad > 0) jlog("seam bands page=" + task.pageName + " " + bandLines.join(" | "));
}

function pumpSeam(): void {
  if (seamPumping) return;
  seamPumping = true;
  const step = () => {
    const cv = seamQueue.shift();
    if (!cv) { seamPumping = false; return; }
    const task = seamTasks.get(cv);
    if (cv.isConnected && !cv.dataset.seamRepaired && deseaOn() && task) {
      cv.dataset.seamRepaired = "1"; // 先占位：Worker 路径是异步的，不能让同一张画布排两次队
      void repairSeams(cv, task)
        .catch((err) => jlog("seam skip page=" + task.pageName + " " + String(err).slice(0, 60)))
        .then(() => idleRun(step));
      return;
    }
    idleRun(step);
  };
  idleRun(step);
}

/**
 * 把这一页重排（拼回切块）画进 canvas，可选顺带修复接缝。
 *
 * ⚠️ 现在是**异步**的（Worker 回传位图后主线程贴一次）：调用方必须等它完成再 `markPageReady`，
 * 否则 figure 会先切到 `height:auto`、而画布还是空的 → 页面高度塌成 0。
 * 返回 `null` 表示"这一页不需要重排"或"还没解码完"，调用方照旧直接 markPageReady。
 */
function applyScramble(img: HTMLImageElement, albumId: number | string, scrambleId?: number | string): Promise<void> | null {
  // 尚未解码完成先不动（交给 onLoad）；否则会把键写死，后续再也不会还原
  if (!img.complete || img.naturalWidth === 0) return null;
  // 变量名不要叫 `on`：会遮蔽从 core/bus 导入的事件订阅函数 on()（no-shadow），
  // 一旦后面在这段作用域里写 on("jm:xxx", ...) 就会变成 "boolean is not a function"
  const repairOn = deseaOn();
  // 键 = scrambleId + 开关状态 + 当前图源地址：图源切换、scrambleId 迟到/变化、开关切换都必须重绘
  const key = String(scrambleId ?? "") + "|" + (repairOn ? "fix" : "raw") + "|" + (img.currentSrc || img.src);
  if (img.dataset.scrambleKey === key) return null;
  // 图源/页面变化时允许对新图重新做一次接缝修复
  delete img.dataset.seamRepaired;
  img.dataset.scrambleKey = key;
  if (!needsUnscramble(img, albumId, scrambleId)) {
    // 整图（gif / 早于 scramble_id 的老专辑）：把可能残留的 canvas 清掉，恢复原图
    const p = img.parentElement;
    if (p) p.querySelectorAll("canvas.scramble-canvas").forEach((c) => c.remove());
    img.style.display = "";
    return null;
  }
  const pageName = pageNameOf(img);
  const parts = scrambleSliceCount(albumId, pageName);
  // Worker 路径只贴一次位图、从不回读 → 画布保持 GPU 侧（合成更快）；
  // 降级路径要反复 getImageData → 必须 CPU 侧（willReadFrequently）。
  const canvas = makeCanvas(img, !offloadAvailable());
  canvas.classList.add("scramble-canvas");
  canvas.style.display = "none"; // 画好之前不显示：空画布在个别内核上会闪一帧黑
  if (img.dataset.page) canvas.dataset.page = img.dataset.page;
  img.parentElement?.insertBefore(canvas, img.nextSibling);

  // 第一遍：只重排（不改像素）。出图很快，用户先能读；修复随后由视口观察器触发。
  return paintScrambled(canvas, img, { parts, repair: false })
    .then((res) => {
      if (!res.ok || !canvas.isConnected) {
        canvas.remove();
        return;
      }
      // 画好了才把旧 canvas 摘掉、把原图藏起来 —— 中间不留空白帧
      const parent = img.parentElement;
      if (parent) parent.querySelectorAll("canvas.scramble-canvas").forEach((c) => { if (c !== canvas) c.remove(); });
      canvas.style.display = "";
      img.style.display = "none";
      if (!scrambleId || NO_SEAM || !repairOn) {
        if (scrambleId) jlog("unscramble page=" + pageName + (NO_SEAM ? "" : "（去条纹关闭）"));
        return;
      }
      // 去条纹排队：等进入视口（观察器）+ 主线程空闲再做。NO_SEAM 构建里这段会被整块摇掉。
      seamTasks.set(canvas, { pageName, parts, img });
      const obs = ensureSeamObserver();
      if (obs) obs.observe(canvas); else enqueueSeam(canvas);
    })
    .catch(() => {
      // 同步降级路径遇污染画布时 paintScrambled 会 reject（SecurityError）：
      // 已插入的隐藏 canvas 必须摘掉，否则残留在 figure 里累积（2026-12-12 审查）
      canvas.remove();
    });
}

/**
 * "HH:MM"（补零）—— 状态栏「时间」条目的值。
 *
 * 放在模块层：`useState(() => hhmm())` 要在组件体外就能引用。
 * 刻意**不用 `padStart`**：那是运行时方法（Chrome 57 才进标准），ES5 转译不会补它，
 * 而我们的兼容目标是 WebView 57 起 —— 手写两行更稳（与项目里其它格式化处的写法一致）。
 */
function hhmm(d: Date = new Date()): string {
  const two = (n: number) => (n < 10 ? "0" + n : String(n));
  return two(d.getHours()) + ":" + two(d.getMinutes());
}

/**
 * 页图挂起看门狗：连接挂死时 <img> 既不 load 也不 error，永远停在骨架。
 * 每 3s 巡查一次：超过 PAGE_STALL_MS 仍无尺寸就按失败走同一条退避重试链。
 * 重试是命令式改 src（retryN 在 dataset 里递增、prop 不变），故以 dataset.retryN
 * 的变化作为「新一轮加载开始」的信号重新计时——旧实现只装一次（effect 依赖 [src]），
 * 第一跳之后的重试再挂死就无人发现（2026-12-12 审查）。
 * active=false 时不巡查（单页融合页未在场、窗口外占位页等）。
 */
function useImgStallWatchdog(
  imRef: { current: HTMLImageElement | null },
  onError: (e: React.SyntheticEvent<HTMLImageElement>) => void,
  armKey: string | number,
  active = true
): void {
  const errRef = useRef(onError);
  errRef.current = onError;
  useEffect(() => {
    if (!active) return;
    let lastN = -1;
    let changedAt = Date.now();
    let firedN = -1;
    const tick = () => {
      const im = imRef.current;
      if (!im || !im.isConnected) return;
      if (im.complete && im.naturalWidth > 0) { window.clearInterval(t); return; }
      const n = Number(im.dataset.retryN || "0");
      if (n !== lastN) { lastN = n; changedAt = Date.now(); }
      /**
       * 🚨 `currentSrc` 为空 = 浏览器**还没开始取这张图**（连续模式窗口前探了 6 页，
       * 而 <img> 是 loading="lazy"：视口下方那几页此刻 complete=false / naturalWidth=0，
       * 与"连接挂死"长得一模一样）。不排除它们的话，"停在某一页读 1.5 分钟"这种
       * 完全正常的阅读节奏会把下方 6 页全部判成挂死：
       *   假失败遮罩 → noteImageResult(host,false) 污染图床健康分 → 累计 3 页后
       *   自动换源 → commitRestage 里 setCurrent(1)，阅读位置被打回第 1 页。
       * 顺手也保住了 crossorigin（第一次误报就会 removeAttribute("crossorigin") 强制重来，
       * 那之后这张图的 canvas 变污染，去条纹会静默失效）。
       * 每轮把计时基准往后推，于是它真正开始取图时能拿到完整的 15s。
       */
      if (!im.currentSrc) { changedAt = Date.now(); return; }
      if (Date.now() - changedAt < PAGE_STALL_MS) return;
      if (firedN === n) return;
      firedN = n;
      errRef.current({ currentTarget: im } as unknown as React.SyntheticEvent<HTMLImageElement>);
    };
    const t = window.setInterval(tick, 3000);
    /**
     * 切后台回来时 `Date.now()` 会跳变一大段：所有已布防的页会在同一秒里集体超过 15s 阈值，
     * 于是"锁屏 15 秒回来"= 整屏假失败 + 自动换源。恢复可见时把基准重置一次即可
     * 等价于"这 15s 从恢复那一刻重新算"。
     */
    const onVis = () => { if (document.visibilityState === "visible") changedAt = Date.now(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, armKey, imRef]);
}

/**
 * 比例盒占位页 —— 与真页**共用** `.jm-figure` 类：
 * `height:0 + padding-top:var(--jm-ar)` 让它的高度与真页骨架一像素不差，
 * 所以滚动条长度、滚动位置、当前页计数、`#jm-pg-N` 跳页全都不受影响，
 * 唯一区别是里面没有 img / canvas（→ 位图与画布不会为离屏页常驻）。
 */
const ReaderSlot = memo(function ReaderSlot({ page, ar }: { page: number; ar: number }) {
  return (
    <div className="jm-figure" id={"jm-pg-" + page} data-page={page}
      style={{ "--jm-ar": ar + "%" } as CSSProperties} />
  );
});

/**
 * 真正渲染出来的一页：`<img>` + 失败重试按钮。
 * 抽成 memo 组件是窗口化的配套：窗口滑动时只有进出窗口的那 1~2 页重渲染，
 * 占位页和窗口内的其它页全部命中 memo 直接跳过（否则每次跨页都要重建两百个元素）。
 */
const ReaderPageView = memo(function ReaderPageView({ page, ar, src, name, known, onLoad, onError, onRetry }: {
  page: number;
  ar: number;
  src: string;
  name: string;
  /** 这一页在本话里已经"亮过"（滚走过又滚回来）：不要再走 140ms 淡入，否则往回翻像在闪 */
  known: boolean;
  onLoad: (im: HTMLImageElement) => void;
  onError: (e: React.SyntheticEvent<HTMLImageElement>) => void;
  onRetry: (im: HTMLImageElement | null) => void;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  // 挂起看门狗：共用 useImgStallWatchdog（重试后重新计时，见其注释）
  useImgStallWatchdog(imgRef, onError, src);
  // 卸载时把本页画布从 seam 观察者摘掉：否则观察者强引用已脱离文档的 canvas 只增不减（长章节累积上千）
  useEffect(() => () => {
    const cv = imgRef.current?.parentElement?.querySelector("canvas.scramble-canvas");
    if (cv) seamObserver?.unobserve(cv as HTMLCanvasElement);
  }, []);
  return (
    <figure className="jm-figure" id={"jm-pg-" + page} data-page={page}
      data-known={known ? "1" : undefined}
      style={{ "--jm-ar": ar + "%" } as CSSProperties}>
      <img ref={imgRef} className="jm-page" data-page={page} src={src} alt={name} crossOrigin="anonymous"
        loading="lazy" decoding="async" draggable={false}
        onLoad={(e) => { onLoad(e.currentTarget); }}
        onError={onError} />
      {/* 重试全用尽才显示（CSS 按 figure[data-failed] 控制）：以前失败页和"还在加载"长得一模一样，
          用户只能靠「换源」把整块重挂一遍来蒙 —— 现在失败是可见的，并且能单页重来 */}
      <button type="button" className="jm-retry" onClick={(e) => {
        e.stopPropagation();
        onRetry(e.currentTarget.parentElement?.querySelector<HTMLImageElement>("img.jm-page") ?? null);
      }}>加载失败 · 点按重试</button>
    </figure>
  );
});

/**
 * 融合页：正文图由 Worker 直取字节一趟解码重组（decodeFusedPage），主线程不再先解码乱码图。
 * 任何一步走不通（无 CORS 头/超时/HTTP 失败）就整页回落 <img> 老路（ReaderPageView，
 * 含它那套重试与失败按钮），行为与融合前一致；CORS 类失败由 offload 按 host 拉黑，后续页不再试融合。
 * 去条纹第二遍与 <img> 路共用 seam 队列：本组件留存未修复位图，开关关时直接重画它（不重取）。
 */
const ReaderFusedPage = memo(function ReaderFusedPage(props: {
  page: number;
  ar: number;
  src: string;
  name: string;
  known: boolean;
  parts: number;
  repairOn: boolean;
  single?: boolean;
  /** 单页模式方向（next/prev/none）：透传给 wrap 的 data-dir，none 时不渲染属性走纯淡入 */
  dirAttr?: string;
  /** 取图优先级打分（离当前页多远）：越小越先发车，见 core/scrambleOffload 的优先级队列 */
  pageScore?: (page: number) => number;
  onReady: (page: number, w: number, h: number, src: string, el: HTMLElement) => void;
  onLoad: (im: HTMLImageElement) => void;
  onError: (e: React.SyntheticEvent<HTMLImageElement>) => void;
  onRetry: (im: HTMLImageElement | null) => void;
}) {
  const { page, ar, src, name, known, parts, repairOn, single, dirAttr, pageScore, onLoad, onError, onRetry } = props;
  const readyRef = useRef(props.onReady);
  readyRef.current = props.onReady;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rawRef = useRef<ImageBitmap | null>(null);
  const fbImgRef = useRef<HTMLImageElement | null>(null);
  const [useImg, setUseImg] = useState(false);
  // 融合失败回落的普通 <img>（单页）同样要挂起看门狗（回落页最容易出现「半天不出图」）
  useImgStallWatchdog(fbImgRef, onError, src, useImg && !!single);

  // 首遍：只重组不修复（与 <img> 路同一节奏），就绪收尾后把画布交给 seam 观察器排队二遍修复
  useEffect(() => {
    if (useImg) return;
    let alive = true;
    const reqKey = "fused:" + src;
    void (async () => {
      const fused = await decodeFusedPage(src, parts, false, undefined, {
        key: reqKey,
        score: pageScore ? () => pageScore(page) : undefined,
      }).catch(() => null);
      if (!alive) { try { fused?.bitmap.close(); } catch { /* ignore */ } return; }
      const cv = canvasRef.current;
      if (!fused || !cv) { setUseImg(true); return; }
      const srcW = fused.bitmap.width;
      const srcH = fused.bitmap.height;
      /**
       * 🚨 画布按**显示盒**分配，不按原图分辨率（2026-12-12 复审）。
       *
       * 原实现 `cv.width = bitmap.width`：一张 1200×1800 的页在 CSS 宽 390 的屏上就是
       * 8.6MB 的画布像素存储，而窗口常驻 10 页（前 6 后 3）→ 86MB；再叠上 rawRef 留一份
       * → 170MB，加 Worker 侧瞬时 ≈ 250MB。Android WebView 渲染进程 256~512MB 就开始回收，
       * 这正是"读长章节久了白屏/被杀"的直接原因。而列表封面早就按显示盒解码了
       * （AlbumCard 的"解到显示盒 × dpr 封顶 2"）—— 这里只是漏掉了同一条纪律。
       *
       * 显示宽拿不到（还没布局）时**不降采样**：宁可多占内存，也不能画成一块糊图。
       */
      const boxEl = cv.parentElement;
      const cssW = (boxEl ? boxEl.clientWidth : 0) || cv.clientWidth || 0;
      const dpr = Math.min(2, Math.max(1, typeof devicePixelRatio === "number" ? devicePixelRatio : 1));
      const outW = cssW > 0 ? Math.min(srcW, Math.max(1, Math.round(cssW * dpr))) : srcW;
      const outH = outW === srcW ? srcH : Math.max(1, Math.round((srcH * outW) / srcW));
      cv.width = outW;
      cv.height = outH;
      const ctx = cv.getContext("2d");
      if (!ctx) { try { fused.bitmap.close(); } catch { /* ignore */ } setUseImg(true); return; }
      ctx.drawImage(fused.bitmap, 0, 0, outW, outH);
      /**
       * 未修复位图（供"关掉去条纹立刻对照原图"）也存**降采样副本**：否则 10 页各留一张
       * 全分辨率位图 = 86MB，降采样的收益全被它吃掉。resize 选项在个别内核上不支持 ——
       * 失败就退回原图，只是内存与改造前一样（不会画错，下面贴图带目标尺寸）。
       */
      let rawSmall: ImageBitmap | null = null;
      if (outW < srcW) {
        try { rawSmall = await createImageBitmap(fused.bitmap, { resizeWidth: outW, resizeHeight: outH }); }
        catch { rawSmall = null; }
        if (!alive) {
          try { rawSmall?.close(); } catch { /* ignore */ }
          try { fused.bitmap.close(); } catch { /* ignore */ }
          return;
        }
      }
      rawRef.current?.close();
      rawRef.current = rawSmall || fused.bitmap;
      if (rawSmall) { try { fused.bitmap.close(); } catch { /* ignore */ } }
      // 比例学习仍用**原图**尺寸：那是"这一页真实宽高比"的唯一真相源（不该随 dpr / 机型变化）
      readyRef.current(page, srcW, srcH, src, cv);
      if (!NO_SEAM) {
        seamTasks.set(cv, { pageName: name, parts, fusedSrc: src });
        const obs = ensureSeamObserver();
        if (obs) obs.observe(cv); else enqueueSeam(cv);
      }
    })().catch((err) => {
      /**
       * 画布/位图异常（真机见过「image source is detached」：位图在绘制前被别处 close 了）：
       * 回落 <img> 老路，绝不让它变成未捕获的 Promise —— 那会在屏上弹一条红色「Promise错误」。
       */
      jlog("fused page failed: " + String(err).slice(0, 90));
      if (alive) setUseImg(true);
    });
    return () => {
      alive = false;
      /**
       * 页被卸出窗口（或本组件重跑）= 读者已经看不见它了：还在**排队**的那条立刻取消，
       * 别让它继续占着 3 个并发位之一、把真正要看的那几页挡在后面。
       * 在途的不打断（最多 3 条，成本有限），见 core/scrambleOffload.cancelFused 的注释。
       */
      cancelFused(reqKey);
    };
  }, [src, parts, name, page, useImg, pageScore]);

  // 去条纹开关切换：关 → 用留存的未修复位图重画（零网络）；开且还没修过 → 重新入队修复
  useEffect(() => {
    if (NO_SEAM) return; // NO_SEAM 包里整条 seam 链必须摇干净（check-bundle 校验）
    const cv = canvasRef.current;
    const raw = rawRef.current;
    if (!cv || !raw || useImg) return;
    if (!repairOn) {
      if (cv.dataset.seamRepaired === "1") {
        const ctx = cv.getContext("2d");
        // raw 可能是降采样副本，也可能是全分辨率原图（resize 不支持的降级路径）：
        // 一律按目标画布尺寸贴 —— 不带尺寸会在小画布上裁切掉右下角。
        if (ctx) ctx.drawImage(raw, 0, 0, cv.width, cv.height);
        delete cv.dataset.seamRepaired;
      }
      return;
    }
    if (cv.dataset.seamRepaired !== "1") {
      requestAnimationFrame(() => { if (canvasRef.current?.isConnected) enqueueSeam(canvasRef.current); });
    }
  }, [repairOn, useImg]);

  useEffect(() => () => {
    rawRef.current?.close(); rawRef.current = null;
    if (canvasRef.current) seamObserver?.unobserve(canvasRef.current);
  }, []);

  if (useImg) {
    if (single) {
      return (
        <div className="jm-single-wrap" data-dir={dirAttr}>
          <span className="loading-spinner" aria-hidden="true" />
          <img ref={fbImgRef} className="jm-single" src={src} alt={name} crossOrigin="anonymous" loading="lazy" decoding="async"
            onLoad={(e) => { onLoad(e.currentTarget); }}
            onError={onError} />
          <button type="button" className="jm-retry" onClick={(e) => {
            e.stopPropagation();
            onRetry(e.currentTarget.parentElement?.querySelector<HTMLImageElement>("img.jm-single") ?? null);
          }}>加载失败 · 点按重试</button>
        </div>
      );
    }
    return <ReaderPageView page={page} ar={ar} src={src} name={name} known={known} onLoad={onLoad} onError={onError} onRetry={onRetry} />;
  }
  const canvas = <canvas ref={canvasRef} className={"scramble-canvas" + (single ? "" : " jm-page")} data-page={page} aria-label={name} />;
  if (single) {
    return (
      <div className="jm-single-wrap" data-dir={dirAttr}>
        <span className="loading-spinner" aria-hidden="true" />
        {canvas}
      </div>
    );
  }
  return (
    <figure className="jm-figure" id={"jm-pg-" + page} data-page={page} data-known={known ? "1" : undefined}
      style={{ "--jm-ar": ar + "%" } as CSSProperties}>
      {canvas}
    </figure>
  );
});

export default function ReaderPanel({
  albumId: albumIdProp, pages: pagesProp, title: titleProp, scrambleId: scrambleIdProp,
  onBack, meta, bookMeta, chapterName, chapterSort, onChapterChange, offline = false
}: Props) {
  // —— 阅读器内换话：本组件自己维护「当前话」覆盖值，不打断父级的页面栈 ——
  const [override, setOverride] = useState<{ id: string; pages: ReadPage[]; scrambleId?: number | string; label: string; sort?: number } | null>(null);
  /** 阅读器挂载时刻（真机排障用）：页面 ready 的相对耗时 = 网络+解码+去条纹的合计 */
  const openPerfRef = useRef(typeof performance !== "undefined" ? performance.now() : 0);
  const albumId = override ? override.id : albumIdProp;
  const pages = override ? override.pages : pagesProp;
  const scrambleId = override ? override.scrambleId : scrambleIdProp;
  const title = override ? [bookMeta?.name, override.label].filter(Boolean).join(" ") : titleProp;
  /** 连载目录（多话才有；单本为空数组 → 不显示换话/多选缓存） */
  const chapters = useMemo(() => (bookMeta && bookMeta.chapters.length > 1 ? bookMeta.chapters : []), [bookMeta]);
  const curChapter = chapters.find((c) => String(c.id) === String(albumId));
  /**
   * 下一话 = 当前话在**列表里的下一项**（连载列表本身就是阅读顺序）。
   *
   * 为什么不直接按 sort 挑"比当前话号大的最小者"：实测有连载的 series.sort 全是一个值
   * （id=1159383 的 48 话 sort 全是 1），按 sort 挑会一个都挑不出来 → 按钮永远显示"已是最后一话"。
   * 所以只用 sort 判**列表方向**：单调递增 = 正序（取 idx+1），否则按倒序取 idx-1；
   * sort 缺失/全相等时判为"不递减"，退化成列表顺序 —— 也就是用户在弹窗里看到的顺序。
   */
  const nextChapter = useMemo(() => {
    if (chapters.length < 2) return null;
    const idx = chapters.findIndex((c) => String(c.id) === String(albumId));
    if (idx < 0) return null;
    const ascending = chapters.every((c, i) => i === 0 || !(Number(c.sort) < Number(chapters[i - 1].sort)));
    const chapter = (ascending ? chapters[idx + 1] : chapters[idx - 1]) || null;
    // index = 它在列表里是第几话（1 起始），用于话号重复时消歧
    return chapter ? { chapter, index: ascending ? idx + 2 : idx } : null;
  }, [chapters, albumId]);

  /**
   * 「下一话」按钮文案。
   * 部分连载的 series.sort 全是一个值（实测 id=1159383 的 48 话 sort 全是 1、name 为空），
   * 那时每一话都叫"第1话"，直接拼出来就是"下一话 · 第1话"（和当前话一模一样，等于没说）——
   * 这种情况用它在列表里的位置消歧。
   */
  const nextChapterText = (() => {
    if (!nextChapter) return "";
    const label = chapterLabel(nextChapter.chapter) || ("#" + nextChapter.chapter.id);
    const cur = chapterLabel(curChapter) || (curChapter ? "#" + curChapter.id : "");
    return label && label !== cur ? "下一话 · " + label : "下一话（列表第 " + nextChapter.index + " 话）";
  })();
  const curLabel = override ? override.label : (chapterLabel(curChapter) || chapterName || "");
  const curSort = override ? override.sort : (Number(chapterSort) || Number(curChapter?.sort) || undefined);
  // —— 弹窗状态 ——
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceRows, setSourceRows] = useState<Array<{ key: string; title: string; host?: string; ms?: number; ok?: boolean }>>([]);
  const [chapOpen, setChapOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cacheOpen, setCacheOpen] = useState(false);
  // 四个浮层的出入场动画现在由 ui/blocks 的 Sheet 自理（它内部调 useSheetTransition）。
  // 逻辑状态仍然是上面的 boolean：返回键 / 锁屏判定不受动画影响。
  const [cacheSel, setCacheSel] = useState<Set<string>>(new Set());
  const [cachedIds, setCachedIds] = useState<Map<string, CachedChapterInfo>>(new Map());
  const [chapterMetas, setChapterMetas] = useState<ChapterMeta[]>([]);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  /** 正在生效的那一话（该行显示转圈、整层不可点） */
  const [switchKey, setSwitchKey] = useState<string | null>(null);
  /** 正在生效的那一个图源 */
  const [sourceBusy, setSourceBusy] = useState<string | null>(null);
  /** 测速代际：关闭弹窗就 +1，让在途的测速结果作废（不再切源、不再刷新列表） */
  const speedGenRef = useRef(0);
  /**
   * 切章/换源提交代际（2026-12-12 审查）：每个 await 回来先验代际才提交，
   * 卸载时 +1 作废一切在途操作；busy 的 state 守卫在连点时读到旧值可双开，
   * 故另加同步 ref 守卫（与 state 并行，ref 先行）。
   */
  const stageGenRef = useRef(0);
  const switchBusyRef = useRef(false);
  const sourceBusyRef = useRef(false);
  const testingRef = useRef(false);
  const cacheBusyRef = useRef(false);
  /** 自愈测速的延时定时器句柄（卸载时清掉，否则退出后还会拉起测速并全局换源） */
  const healTimerRef = useRef(0);
  /** 浮标拖动的 pointerId 守卫：第二根手指不许覆写在途拖动状态 */
  const railPointerIdRef = useRef<number | null>(null);
  /** 单页模式普通 <img> 的 ref（挂起看门狗用） */
  const singleImgRef = useRef<HTMLImageElement | null>(null);
  /** refreshCached 代际：异步扫描回来后若已切书/切话，旧结果不落盘 */
  const cachedGenRef = useRef(0);

  const [mode, setMode] = useState<ReaderMode>(() => {
    const saved = localStorage.getItem(MODE_KEY);
    return saved === "single" ? "single" : "continuous";
  });
  const [current, setCurrent] = useState(1);
  /**
   * 渲染代数：换话 / 换源后 +1，用作页面容器的 key → 整块重建（新骨架、新 canvas、从头渲染），
   * 而不是在旧 DOM 上逐张替换（旧做法会留下上一话的 canvas/尺寸状态，观感像"打补丁"）。
   */
  const [stageGen, setStageGen] = useState(0);
  /** 换话/换源那一刻的 blob 游标：等新一话提交渲染后再释放它之前的 blob（否则屏上旧图会裂） */
  const blobCursorRef = useRef(0);
  /**
   * 每页骨架的估算比例（高 ÷ 宽 × 100）。页数在进入阅读器时就已知，先用它把每页"撑起来"：
   * 图片/拼图就绪后 figure 再切回自然高度（同一话内页面尺寸基本一致，学到的比例误差通常只有 1px 级）。
   */
  const ratioRef = useRef(139.5);
  /**
   * 每页实测过的高度比例（高 ÷ 宽 × 100），按页码存。
   * 窗口化的占位盒用它撑高：学过的一页换成占位盒时高度分毫不差，
   * 没学过（读者是从中间跳进来的）才退回本话的估算值 `ratioRef`。
   * 换话/换源（stageGen）时清空 —— 那是另一批图，比例没有可比性。
   */
  const pageRatioRef = useRef<Map<number, number>>(new Map());
  /** 本话里已经亮过的页（滚走过又滚回来）：重挂时不再淡入，见 ReaderPageView 的 known */
  const seenPagesRef = useRef<Set<number>>(new Set());
  /** 最近几页的比例样本：本话估算值取它的中位数（判据见 core/readerWindow 的 chapterEstimate） */
  const ratioSamplesRef = useRef<number[]>([]);
  /** 最近一次滚动计算的时刻（compute 时打）：估算比例刷新据此避开滚动中（见 learnRatio） */
  const lastScrollAtRef = useRef(0);
  /** 滚动中被推迟的估算刷新定时器句柄（停稳后统一刷，刷时走 keepAnchor 补偿） */
  const estimateFlushTimerRef = useRef(0);
  /** 滚动速度（px/s，帧间平滑）：窗口前探与翻页弹簧初速度共用 */
  const scrollVelRef = useRef(0);
  /** 滚动方向（粘滞 -1 上 / 0 停稳 / 1 下）：窗口名额与预取顺序按它分配 */
  const scrollDirRef = useRef<ScrollDir>(0);
  const scrollLastStRef = useRef(0);
  const scrollLastTRef = useRef(0);
  /** 当前页检测函数：骨架→内容切换会改变高度，切完要重算一次，避免计数停在旧值 */
  const recomputeRef = useRef<(() => void) | null>(null);
  const recomputeRafRef = useRef(0);
  const [jumpInput, setJumpInput] = useState("1");
  // 沉浸阅读：控件默认不显示，点画面中间唤出、3 秒无操作自动淡出
  const [chromeOn, setChromeOn] = useState(false);
  const chromeTimer = useRef<number | null>(null);
  /**
   * 控制条的**单元编排**（上排：返回/作品名/页码；下排：进度条 + 工具）。
   * 与 App 的两个栏同一套：数据层 core/chromeLayout.ts、渲染层 ui/chrome/units.tsx。
   * 默认配置逐字等于改造前写死的这 7 个元素（顺序、类名、条件渲染都没动）。
   * ⚠️ 变量名避开 `chrome`：这个组件里 `chromeOn` / `chromeTimer` 已经占用同名语义。
   */
  const [chromeCfg, setChromeCfg] = useState<ChromeLayoutConfig>(() => loadChromeLayout());
  useEffect(() => on("jm:chromeLayout", () => setChromeCfg(loadChromeLayout())), []);
  /**
   * 阅读器**观感**（v3.13）：滚动条档位 + 控制条自动隐藏时长。见 `core/readerStyle.ts`。
   *
   * `scrollbar` 必须写到 `<html>` 上而不是这个组件里的某个 div：连续模式滚的是**整个文档**
   * （index.css 里 `html.jm-reading { scrollbar-width: none }`），滚动条属于滚动容器。
   * 另外这层同时带 CSS 变量那条路的兜底 `applyReaderStyle` 每次变更重跑一次就够了 ——
   * 属性名固定、值只有三个，不存在"部分应用"的中间态。
   */
  const [rdStyle, setRdStyle] = useState<ReaderStyleConfig>(() => loadReaderStyle());
  useEffect(() => on("jm:readerStyle", () => setRdStyle(loadReaderStyle())), []);
  useEffect(() => {
    applyReaderStyle(rdStyle);
    // 退出阅读器必须把标记摘掉：否则普通页面（首页/详情）的滚动条会带着阅读器的档位
    // ——阅读器是沉浸深色页，那里选"常显"不代表别处也要。
    return () => clearReaderStyle();
  }, [rdStyle]);
  /** 状态栏要显示哪几条（默认全关 ⇒ 空数组 ⇒ 整行不渲染，红线：默认 DOM 一字不差） */
  const rdStatusIds = visibleChromeUnits(chromeCfg, "readerStatus");
  /**
   * 状态栏的「时间」条目：**只在它被打开时**才起定时器（30 秒一跳，只为了跨过分钟边界）。
   * 没开这一条的用户不会多一个常驻 interval —— 与"缓存扫描只在打开筛选时才跑"同一条纪律。
   * ⚠️ 不能每秒跑：一次 setState 就是一帧重渲染，阅读器里每帧都贵。
   */
  const [clockText, setClockText] = useState(() => hhmm());
  const clockOn = rdStatusIds.indexOf("clock") >= 0;
  useEffect(() => {
    if (!clockOn) return;
    setClockText(hhmm());
    const t = window.setInterval(() => setClockText(hhmm()), 30000);
    return () => window.clearInterval(t);
  }, [clockOn]);
  const [task, setTask] = useState<CacheTaskMeta | undefined>(() => cacheList().find((t) => t.id === String(albumId)));
  const [testing, setTesting] = useState(false);
  // —— B 方案：右侧页数浮标（阅读进度指示 + 拖动/点按跳页）——
  const [railVisible, setRailVisible] = useState(false);
  const [railTop, setRailTop] = useState(64);
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  // —— 去条纹：本地修复开关（持久化、全局生效、默认开启）——
  // 按钮亮 = 显示修复后效果；按钮灭 = 显示原图（点击即切换，无需长按）
  const [deseam, setDeseamState] = useState<boolean>(() => deseaOn());
  /** 左右点击分区是否反转（左手 / 右起翻页），持久化 */
  const [tapInvert, setTapInvert] = useState<boolean>(() => loadTapInvert());
  // 「去条纹」的真值在 core/scramble 的模块状态里，订阅它的变化事件同步按钮态。
  // 之前 jm:deseam 只发不收（半截契约），按钮态与真值一旦分头修改就会不一致。
  useEffect(() => on("jm:deseam", (v) => setDeseamState(Boolean(v))), []);
  const currentRef = useRef(1);
  /**
   * 一页的取图优先级（越小越先发车）：离当前页越近越先；同距离时**行进方向**那侧先。
   * 交给 ReaderFusedPage 的 decodeFusedPage（见 core/scrambleOffload 的实时优先级队列）——
   * 旧实现是先进先出，读者往回翻时新挂载的页只能排在几十个「已经翻过去」的页后面。
   * 用 useCallback([]) 保持稳定引用：转给 memo 组件的 prop 每次换新会让 memo 失效。
   */
  const pageScore = useCallback((page: number) => {
    const d = page - currentRef.current;
    const dir = scrollDirRef.current;
    const far = Math.abs(d);
    // 反向那侧同距离时让 0.5 分：回头的一瞬间，用户真正要看的那几页先取
    if (dir > 0 && d < 0) return far + 0.5;
    if (dir < 0 && d > 0) return far + 0.5;
    return far;
  }, []);
  /** 已预取（并正在解码）的相邻页：键是页码，翻过去即释放 */
  const preloadRef = useRef<Map<number, HTMLImageElement>>(new Map());
  /**
   * 窗口化之后页会反复挂载/卸载，传给 memo 页的回调必须是**稳定引用**
   * （否则每次渲染都换新函数 → memo 形同虚设，两百个元素照样重建）；
   * 但同时又必须总是调到最后一次渲染的闭包 —— 用 ref 转发，与上面 `dialogRef` 同一手法。
   */
  const pageHooks = useRef<{
    load: (im: HTMLImageElement) => void;
    err: (e: React.SyntheticEvent<HTMLImageElement>) => void;
    retry: (im: HTMLImageElement | null) => void;
  }>({ load: () => { /* 挂载后才赋值 */ }, err: () => { /* 同上 */ }, retry: () => { /* 同上 */ } });
  const onPageLoadStable = useCallback((im: HTMLImageElement) => pageHooks.current.load(im), []);
  const onPageErrorStable = useCallback((e: React.SyntheticEvent<HTMLImageElement>) => pageHooks.current.err(e), []);
  const onPageRetryStable = useCallback((im: HTMLImageElement | null) => pageHooks.current.retry(im), []);
  /** 本话累计"彻底失败"的页数；自愈次数与上次自愈时间（允许隔一段时间再自愈一次，不再一话只给一次机会） */
  const pageFailRef = useRef(0);
  const healCountRef = useRef(0);
  const healAtRef = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const railTimer = useRef<number | null>(null);
  const draggingRef = useRef(false);
  /** 这次按住有没有真的拖动过（跨过下面的阈值）。用来区分"拖动进度条"与"轻点一下" */
  const railMovedRef = useRef(false);
  /** 按下时的 Y：跨阈值判定要用位移，不能用"有没有 pointermove"（触摸总会抖几个像素） */
  const railDownYRef = useRef(0);
  const scrubRaf = useRef(0);

  useEffect(() => {
    return on("jm:caches", () => setTask(cacheList().find((t) => t.id === String(albumId))));
  }, [albumId]);

  /**
   * 已缓存话实况 + 每话缓存记录（弹窗显示「已缓存 · N 页」）。
   * 依赖 bookId 而不是 bookMeta 对象：bookMeta 每次渲染都是新对象，
   * 之前用它会每渲染一次就重扫一遍 Cache API（实测静置 5s 触发 5 次）。
   */
  const bookId = bookMeta?.bookId || "";
  const refreshCached = useCallback(async () => {
    const gen = ++cachedGenRef.current;
    // 只扫「本书的话 + 当前话」：阅读器切话、开缓存弹窗都只关心自己这本书，
    // 全库扫描在老机型上要遍历整机所有 cache（几十秒级的等待就是这么来的）
    const metas = bookId ? await listChapters(bookId) : [];
    if (gen !== cachedGenRef.current) return; // 期间已切书/切话：旧扫描结果作废，不串话
    const ids = metas.map((c) => String(c.chapterId));
    if (albumId) ids.push(String(albumId));
    const scanned = await scanCachedChapters(ids);
    if (gen !== cachedGenRef.current) return;
    setCachedIds(scanned);
    if (bookId) setChapterMetas(metas);
  }, [bookId, albumId]);

  useEffect(() => { if (bookId) void refreshCached(); }, [bookId, refreshCached]);

  /**
   * 弹窗打开时系统返回键只关弹窗。
   * 必须「只注册一次」：jm:back 按注册顺序派发，若依赖弹窗状态重新注册，
   * 监听器会被排到父级之后 → 父级先消费 → 直接退出阅读器（真机反馈的 bug）。
   */
  const dialogRef = useRef({ sourceOpen: false, chapOpen: false, cacheOpen: false, settingsOpen: false });
  dialogRef.current = { sourceOpen, chapOpen, cacheOpen, settingsOpen };
  useBackHandler(() => {
    const d = dialogRef.current;
    if (d.sourceOpen) { closeSourcePicker(); return; }
    if (d.settingsOpen) { setSettingsOpen(false); return; }
    if (d.chapOpen) { setChapOpen(false); return; }
    if (d.cacheOpen) { setCacheOpen(false); return; }
    return false;
  }, []);

  // 有弹窗时给父级一个信号：不要消费返回键（缓存中心的返回监听注册得更早）
  // 注意：新增阅读器弹窗必须同时加进 dialogRef 和这里，否则系统返回键会直接退出阅读器
  const anySheetOpen = sourceOpen || chapOpen || cacheOpen || settingsOpen;
  useEffect(() => {
    if (!anySheetOpen) return;
    pushSheetLock();
    return () => popSheetLock();
  }, [anySheetOpen]);

  useEffect(() => { currentRef.current = current; }, [current]);

  // 换话/换源：新一话已提交渲染（stageGen 变化），此时才释放上一话的 blob（避免屏上旧图裂开）
  useEffect(() => {
    if (stageGen === 0) return;
    releaseOfflinePageUrlsBefore(blobCursorRef.current);
  }, [stageGen]);

  // 换话/换源 = 换了一批图：每页比例表作废（页码会从 1 重新开始，留着就是拿上一话的尺寸撑这一话）
  useEffect(() => {
    pageRatioRef.current.clear();
    seenPagesRef.current.clear();
    ratioSamplesRef.current.length = 0;
  }, [stageGen, albumId]);

  const [pageUrls, setPageUrls] = useState<ReadPage[]>(pages);
  // 父组件先以空 pages[] 渲染阅读器（立即进入），后台获取到实际数据后更新 props → 同步到内部状态
  useEffect(() => { if (pages.length > 0) setPageUrls(pages); }, [pages]);
  // scrambleId 迟到/变化时补一次还原（在线 payload 分批、离线缓存缺字段等），已还原且键相同的页不会重复绘制
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const pending: Promise<void>[] = [];
    keepAnchor(() => {
      root.querySelectorAll<HTMLImageElement>("img.jm-page").forEach((img) => {
        if (!img.complete || img.naturalWidth === 0) return; // 还没解码：等 onLoad
        const p = applyScramble(img, albumId, scrambleId);
        if (p) pending.push(p.then(() => { if (img.isConnected) markPageReady(img); }));
        else markPageReady(img);
      });
    });
    // 这一轮重排是异步的（Worker）：画好后再各自 markPageReady（见 onPageLoaded 的同一条理由）
    void Promise.allSettled(pending);
  }, [albumId, scrambleId, pageUrls]);


  const total = pages.length;

  /**
   * 连续模式的渲染窗口（页下标，闭区间）：以「当前页」为中心取前后各若干页。
   * 窗口外的页只渲染 `ReaderSlot` 占位盒（同样的 `.jm-figure` + `--jm-ar`，高度一致）。
   *
   * current 由滚动监维护（每跨一页 setState 一次），所以窗口是"跟着读者走"的：
   * 往下翻 → 后面补挂、前面卸载；往上翻反之。跳页（浮标/输入页码）同样走 current，
   * 目标页会立刻进入窗口，`#jm-pg-N` 的占位盒在跳转前就已经在 DOM 里，scrollIntoView 不受影响。
   */
  // 窗口中心助推：快滑时把渲染窗口往滚动方向多探两页（被占位盒追上=真页与占位互换、画面跳动）
  const [winBoost, setWinBoost] = useState(0);
  /** 滚动方向（粘滞）：窗口的「前探名额」要跟着旅客走，见 core/readerWindow.windowCounts */
  const [winDir, setWinDir] = useState<ScrollDir>(0);
  const [winFrom, winTo] = useMemo(() => {
    const n = pageUrls.length;
    if (n === 0) return [0, -1] as [number, number];
    let idx = pageUrls.findIndex((p) => Number(p.page) === current);
    if (idx < 0) idx = 0;
    idx = Math.min(n - 1, Math.max(0, idx + winBoost));
    const counts = windowCounts(winDir, isLowFx());
    const w = pageWindow(idx, n, counts.ahead, counts.behind);
    return [w.from, w.to] as [number, number];
  }, [pageUrls, current, winBoost, winDir]);

  useEffect(() => { localStorage.setItem(MODE_KEY, mode); }, [mode]);

  // 翻页预解码：节流后提前**取+解码**当前页两侧的相邻页（单页/连续均生效）。
  // 正文图实测 119,908 B（2026-12-12 打点），移动网络下单张几百毫秒 —— 翻页几乎必然要等。
  //
  // 旧实现的取法：`[current-1, current+1..current+6]` —— 往下有 6 页主动预取、往上只有 1 页。
  // 而 <img> 的懒加载只提前约 1~2 屏，快滑回翻时上面的图根本还没开始取，于是「往上翻加载不出来」。
  // 现在两个方向都取，顺序由 prefetchOrder 按滚动方向排（行进方向先、由近到远）。
  // 张数按机型分档：低配机只取 1+1 页，别和主线程抢解码。
  // 持有的 Image 只保留仍在窗口附近的页，翻过去的当帧释放（一张解码后 8.6MB）。
  const preloadTimerRef = useRef(0);
  const preloadLastRef = useRef(0);
  useEffect(() => {
    // 节流而非防抖：老实现每翻一页就把防抖定时器清掉重排，快滑时 current 连续变化、预加载被无限推迟，停稳时前方反而空白。
    // 改「距上次执行满间隔立刻执行、否则排一个尾巴」：连滑时以恒定节奏向前探，松手后尾巴再补一轮。
    const run = () => {
      const low = isLowFx();
      const dir = scrollDirRef.current;
      // 名额跟着行进方向对调：往哪边翻，哪边就是「下一屏」，由近到远先取
      const fwd = low ? 1 : PRELOAD_AHEAD_PAGES;
      const back = low ? 1 : PRELOAD_BACK_PAGES;
      const ahead = dir < 0 ? back : fwd;
      const behind = dir < 0 ? fwd : back;
      const keep = new Map<number, HTMLImageElement>();
      const byNo = new Map<number, ReadPage>();
      for (const p of pageUrls) byNo.set(Number(p.page), p);
      // 页码按 1..pageUrls.length 连续编号；prefetchOrder 会丢掉越界的那些
      const order = prefetchOrder(current, pageUrls.length, dir, ahead, behind);
      for (const pageNo of order) {
        const next = byNo.get(pageNo);
        if (!next) continue;
        const held = preloadRef.current.get(pageNo);
        if (held) { keep.set(pageNo, held); continue; } // 已预取过，别重复发请求
        /**
         * 🚨 融合页不渲染 <img>（正文由 canvas 承载），这里 new Image()+decode 只是
         * 把 7 张永远不会显示的位图钉在内存里（1200×1800×4 ≈ 60MB），并且故意再下一次
         * 同一张图（Worker 已经在取）。而窗口前探 6 页时这些页的 ReaderFusedPage 早已挂载，
         * 预取在这里是纯重复。判据与 renderPage 共用 willUseFused，避免两处漂移。
         */
        if (willUseFused(next.image, scrambleSliceCount(albumId, imageName(next)))) continue;
        const im = new Image();
        im.decoding = "async";
        im.src = next.image;
        if (typeof im.decode === "function") {
          im.decode().catch(() => { /* 解码失败不影响正常流程 */ });
        }
        keep.set(pageNo, im);
      }
      preloadRef.current = keep;
    };
    const now = Date.now();
    const wait = PRELOAD_DEBOUNCE_MS - (now - preloadLastRef.current);
    if (wait <= 0) {
      preloadLastRef.current = now;
      run();
    } else {
      if (preloadTimerRef.current) window.clearTimeout(preloadTimerRef.current);
      preloadTimerRef.current = window.setTimeout(() => {
        preloadTimerRef.current = 0;
        preloadLastRef.current = Date.now();
        run();
      }, wait);
    }
    return () => {
      if (preloadTimerRef.current) { window.clearTimeout(preloadTimerRef.current); preloadTimerRef.current = 0; }
    };
    // 依赖是「当前页 + 页列表 + 滚动方向」：换章/换源时 pageUrls 必换，而 albumId / scrambleId
    // 与它同批变化；willUseFused 是读同一批值的纯函数（不是新状态源）。
    // 方向进依赖是有意的：读者一回头，预取名额的分配就该当场翻过来（一次 setState 而已）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, pageUrls, winDir]);

  // 卸载时放掉预取引用（图片缓存本身由浏览器管，不在这里动）
  useEffect(() => () => { preloadRef.current.clear(); }, []);

  useEffect(() => {
    if (!client.setting) {
      client.getSetting().catch(() => { /* ignore */ });
    }
  }, []);

  // 卸载时释放离线阅读 blob URL，防止泄漏
  useEffect(() => {
    return () => { releaseOfflinePageUrls(); };
  }, []);

  // 进阅读器给共享 Worker 记一笔引用；卸载时作废一切在途异步操作（切章/换源/测速/自愈定时器），
  // 最后一个实例退出才真正关线程（双阅读器共存时任一实例卸载不再打断另一实例）
  useEffect(() => {
    retainScrambleWorker();
    return () => {
      stageGenRef.current += 1;
      speedGenRef.current += 1;
      cachedGenRef.current += 1;
      if (healTimerRef.current) { window.clearTimeout(healTimerRef.current); healTimerRef.current = 0; }
      stepSpringRef.current?.cancel();
      releaseScrambleWorker();
    };
  }, []);


  const loadedPage = useMemo(() => pages.find((p) => Number(p.page) === current) || pages[0], [pages, current]);

  // 单页方向滑入用：与上一页页码比较定方向；首次挂载与快速连点（<200ms）置 none 只淡入防堆积
  const prevSinglePageRef = useRef<number | null>(null);
  const lastSingleAtRef = useRef(0);
  const [singleDir, setSingleDir] = useState<"none" | "next" | "prev">("none");
  useEffect(() => {
    if (mode !== "single" || !loadedPage) return;
    const cur = Number(loadedPage.page);
    const prev = prevSinglePageRef.current;
    prevSinglePageRef.current = cur;
    const now = Date.now();
    const quick = now - lastSingleAtRef.current < 200;
    lastSingleAtRef.current = now;
    setSingleDir(prev === null || prev === cur || quick ? "none" : cur > prev ? "next" : "prev");
  }, [mode, loadedPage?.page]);

  /** ±1 页步进弹簧（键盘/控制条翻页）：进行中的一趟动画，新调用直接接管 */
  const stepSpringRef = useRef<SpringAnimation | null>(null);
  const cancelStepSpring = useCallback(() => {
    stepSpringRef.current?.cancel();
    stepSpringRef.current = null;
  }, []);
  /**
   * 把滚动缓动到目标页顶（±1 页步进专用）：240ms 固定时长曲线一趟走完、整数像素收尾；
   * 用户触摸/滚轮一接管立刻取消，绝不与手动滚动打架。找不到页元素返回 false 由调用方瞬时定位。
   */
  const springStepToPage = useCallback((p: number) => {
    const hostInfo = resolveReaderScrollHost(rootRef.current);
    const host = hostInfo.measured;
    const el = document.getElementById("jm-pg-" + p);
    if (!el) return false;
    const hostRectTop = hostInfo.isWindow ? 0 : host.getBoundingClientRect().top;
    const target = Math.min(
      Math.max(scrollTopOf(hostInfo) + (el.getBoundingClientRect().top - hostRectTop), 0),
      Math.max(0, host.scrollHeight - host.clientHeight),
    );
    const from = scrollTopOf(hostInfo);
    cancelStepSpring();
    const stopOnUser = () => cancelStepSpring();
    const evs: Array<keyof WindowEventMap> = ["touchstart", "wheel"];
    for (const ev of evs) window.addEventListener(ev, stopOnUser, { passive: true, once: true });
    // 固定时长缓动而非弹簧：弹簧从静止起步第一帧只走约 2.4% 距离（白白起了个加速段），程序触发的整页步进
    // 用它必然迟钝；且逐帧写 scrollTop 本就会回到主线程执行，那就用 240ms 曲线一趟走完（easeOutCubic
    // 起步快、收尾软），整数像素落位避免末帧抖。触摸/滚轮接管逻辑保持不变（stopOnUser 监听在上面）。
    const stepStart = performance.now();
    const stepDur = 240;
    let stepRaf = 0;
    let stepDead = false;
    const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
    const stepTick = (now: number) => {
      if (stepDead) return;
      const t = Math.min(1, (now - stepStart) / stepDur);
      scrollToTopOf(hostInfo, Math.round(from + (target - from) * easeOutCubic(t)));
      if (t < 1) { stepRaf = requestAnimationFrame(stepTick); return; }
      scrollToTopOf(hostInfo, target);
      for (const ev of evs) window.removeEventListener(ev, stopOnUser);
      stepSpringRef.current = null;
    };
    stepRaf = requestAnimationFrame(stepTick);
    stepSpringRef.current = {
      cancel: () => {
        stepDead = true;
        cancelAnimationFrame(stepRaf);
        for (const ev of evs) window.removeEventListener(ev, stopOnUser);
        stepSpringRef.current = null;
      },
    };
    return true;
  }, [cancelStepSpring]);

  const jumpTo = useCallback((target: number, opts?: { instant?: boolean }) => {
    // 非数字输入（跳页框粘字母）会让 target 变 NaN：Math.min/max 对 NaN 无效，
    // 一旦 current=NaN 后续 ±1 恒 NaN、浮标进度也变 NaN 且无法自恢复（2026-12-12 审查）
    if (!Number.isFinite(target)) return;
    const p = Math.min(Math.max(1, Math.round(target)), total);
    if (mode === "continuous") {
      // ±1 页步进走弹簧（键盘/控制条翻页的惯性感）；浮标拖动等显式 instant 的走瞬时定位（跟手优先）
      // 减少动态效果时不做 240ms 整屏滚动（逐帧写 scrollTop 不经过 CSS，CSS 的开关管不到它）
      const stepped = !opts?.instant && Math.abs(p - currentRef.current) === 1
        && !isLowFx() && !prefersReducedMotion() && springStepToPage(p);
      if (!stepped) {
        cancelStepSpring();
        const el = document.getElementById("jm-pg-" + p);
        el?.scrollIntoView({ block: "start" });
      }
    }
    setCurrent(p);
    setJumpInput(String(p));
    // 只更新"当前是第几页"的临时状态：不写存储（章节内位置不做记录）
  }, [mode, total, springStepToPage, cancelStepSpring]);

  // —— 浮标自动显隐（滚动/拖动/悬停唤起，静止 1.7s 后淡出）——
  //
  // ⚠️ v3.17：浮标从"只在滚完那 1.7 秒里可命中"改成**常时可命中**（CSS 去掉了
  //    `pointer-events: none`）。原因是它是阅读器里**唯一的跳页入口**，而触摸设备没有 hover、
  //    只有 scroll 会唤醒它 —— 用户想拖它的时候它恰好已经淡出了，等于抓不到。
  //    常时可命中带来两个必须一起做的配套（见下）：拖动阈值、轻点委托。
  /** 浮标"应保持可见到"的时间戳：滚动路径每帧都会调 showRail，不能每帧增删定时器 */
  const railVisibleUntilRef = useRef(0);
  const showRail = useCallback(() => {
    /**
     * 滚动时 compute() 每帧都会调到这里。原实现"每帧 clearTimeout + setTimeout"
     * 等于 60 次/秒的定时器增删，纯浪费。改成：只延长"应可见到"的时间戳，
     * 定时器只在第一次挂上，到点后按时戳决定"再等一会儿还是真的隐藏"。
     */
    railVisibleUntilRef.current = Date.now() + 1700;
    if (railTimer.current !== null) return;
    setRailVisible(true);
    const tick = () => {
      const left = railVisibleUntilRef.current - Date.now();
      if (left > 0) { railTimer.current = window.setTimeout(tick, left); return; }
      railTimer.current = null;
      setRailVisible(false);
    };
    railTimer.current = window.setTimeout(tick, 1700);
  }, []);

  const scrubPageFromY = useCallback((clientY: number): number => {
    const el = railRef.current;
    if (!el) return 1;
    const rect = el.getBoundingClientRect();
    const ratio = rect.height > 0 ? Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)) : 0;
    return Math.round(ratio * (total - 1)) + 1;
  }, [total]);

  /** 拖动过程合并跳页：每帧最多一次 scrollIntoView，避免 pointermove 洪峰 */
  const railJump = useCallback((page: number) => {
    if (scrubRaf.current) cancelAnimationFrame(scrubRaf.current);
    scrubRaf.current = requestAnimationFrame(() => {
      scrubRaf.current = 0;
      jumpTo(page, { instant: true }); // 拖动浮标必须跟手：弹簧会拖慢到位，这里保持瞬时跳页
    });
  }, [jumpTo]);

  const onRailPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (total <= 1) return;
    // 第二根手指不许接管在途拖动（覆写 downY 会提前结束本次拖动）
    if (draggingRef.current) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    railPointerIdRef.current = e.pointerId;
    draggingRef.current = true;
    railMovedRef.current = false;
    railDownYRef.current = e.clientY;
    // 按住期间浮标**常显**：先把定时器停掉，松手时再由 onRailPointerEnd 重新计时
    if (railTimer.current !== null) window.clearTimeout(railTimer.current);
    railTimer.current = null;
    setRailVisible(true);
    /**
     * ⚠️ 这里**故意不跳页**（v3.17 改）。
     *
     * 改动前：按下即 `scrubPageFromY` + 跳页。那时浮标是 `pointer-events:none`（隐藏态不可命中），
     * 所以只有"可见的那 1.7 秒"能按到它，跳页是"我就是要拖进度条"的合理推断。
     * 现在浮标**常时可命中**（那正是这次要修的东西：唯一的跳页入口以前根本抓不到），
     * 于是"按下即跳"就变成了：在右边缘轻轻点一下 → 正文被扔到**与手指高度成正比**的那一页。
     * 所以按下只"抓住"，跨过 6px 才算拖动。
     */
  }, [total]);

  const onRailPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || e.pointerId !== railPointerIdRef.current) return;
    if (!railMovedRef.current) {
      // 触摸按下总会抖几个像素：不设阈值的话，"轻点"也会变成"拖到手指那一页"
      if (Math.abs(e.clientY - railDownYRef.current) < RAIL_DRAG_PX) return;
      railMovedRef.current = true;
    }
    const p = scrubPageFromY(e.clientY);
    setScrubPage(p);
    railJump(p);
  }, [railJump, scrubPageFromY]);

  const onRailPointerEnd = useCallback((e?: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    if (e && railPointerIdRef.current !== null && e.pointerId !== railPointerIdRef.current) return;
    railPointerIdRef.current = null;
    draggingRef.current = false;
    if (railMovedRef.current) setScrubPage(null);
    showRail();
  }, [showRail]);

  /**
   * 浮标上的轻点（没有拖过的松手）。
   *
   * 浮标常时可命中之后，"点一下"必须有个交代：**不改阅读位置，让它照常冒泡给 onReaderTap**
   * 走原来的分区判定 —— 单页模式点右边缘 = 下一页、连续滚动模式 = 唤出/收起控制条。
   * 这与浮标隐藏时的旧行为逐字一致（那时它 `pointer-events:none`，事件本来就穿透过去）。
   *
   * 唯一要拦的是"拖过之后那一次松手"：那也是一次 click，不拦住就会在松手时顺手翻一页。
   */
  const onRailClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (!railMovedRef.current) return;
    railMovedRef.current = false;
    e.stopPropagation();
  }, []);

  /**
   * 键盘操作（浮标是 `role="slider"`，加上 onClick 之后 a11y 规则就要求它可聚焦 ——
   * 那条规则是对的：一个只能拖、不能聚焦的滑块，对键盘/读屏用户等于不存在）。
   * 上下键按页走一步，`jumpTo` 自己会夹在 [1, total]。
   */
  const onRailKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const back = e.key === "ArrowUp" || e.key === "ArrowLeft";
    const fwd = e.key === "ArrowDown" || e.key === "ArrowRight";
    if (!back && !fwd) return;
    e.preventDefault();
    showRail();
    jumpTo(current + (fwd ? 1 : -1));
  }, [current, jumpTo, showRail]);

  // 卸载/切图源时清理浮标定时器与跳页 rAF
  useEffect(() => () => {
    if (railTimer.current !== null) window.clearTimeout(railTimer.current);
    if (scrubRaf.current) cancelAnimationFrame(scrubRaf.current);
  }, []);

  // 连续阅读时隐藏系统滚动条（由右侧浮标承担进度），只在本阅读器挂载期间生效
  useEffect(() => {
    if (mode !== "continuous") return;
    const root = document.documentElement;
    root.classList.add("jm-reading");
    return () => root.classList.remove("jm-reading");
  }, [mode]);

  // 浮标纵向范围：避开顶部工具栏（可换行）与底部提示行
  // 注意：工具栏是整屏遮罩（position:fixed; inset:0），它的底边=屏幕底，拿它算浮标起点会把浮标推到屏幕外、高度算成 0
  // （1.8.3 的 .reader-toolbar 没有这条样式，内流小盒子底边≈顶栏底边，所以那时的写法是对的）。这里改取顶栏 .rt-top 的底边。
  useEffect(() => {
    if (mode !== "continuous") return;
    const update = () => {
      const bar = document.querySelector<HTMLElement>(".reader-toolbar .rt-top");
      const y = (bar ? bar.getBoundingClientRect().bottom : 0) + 6;
      const max = Math.max(64, window.innerHeight - 96 - 80); // 底部 96px 提示行 + 至少 80px 轨道
      setRailTop(Math.min(y > 0 ? y : 64, max));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [mode]);

  // —— 当前页检测（扫 .jm-figure 容器而非 img，兼容切块重组/懒加载）——
  // 兼容两种滚动宿主：在线阅读（窗口滚动）与缓存中心离线阅读（fixed overlay 内滚动）。
  // 注意：**不恢复也不记录章节内的页码** —— 按产品要求，阅读只保留"上次读到哪一话"（历史记录），
  // 章节内位置属于临时状态，退出重进从第一页开始。
  useEffect(() => {
    if (mode !== "continuous") return; // 单页模式页码由翻页/跳页控制，无需监听滚动
    // 查询限定在本阅读器内：缓存中心那份离线阅读器可能同时挂载，
    // 不限定范围会扫到它的 .jm-figure（页码、锚点、浮标都会算错）
    const scope: ParentNode = rootRef.current || document;
    // ⚠️ 这里**不能**把 .jm-figure 的 NodeList 缓存到闭包里：窗口化之后离屏页会被卸载成
    // 占位盒再挂回来，缓存的节点一旦脱离文档，getBoundingClientRect 全是 0，页码会永远停在 1。
    // 所以每次计算都现查（一次 querySelectorAll + 一次布局，已经被下面的 rAF 节流压到每帧一次）。
    // 滚动宿主判定统一在 core/scrollHost.ts（判定条件只有一份，双宿主与老内核兜底都在那里）
    const hostInfo = resolveReaderScrollHost(rootRef.current);
    const host = hostInfo.measured;
    const isWin = hostInfo.isWindow;
    const compute = () => {
      // 布局还没立起来时不要判定：图片未解码时每页 0 高 → scrollHeight≈0 会让下面的
      // "滚到底 ⇒ total" 条件第一帧就成立，计数器一进阅读器就跳到最后一页。
      // 骨架比例盒已经把高度撑起来了，这里再兜一道（短章节也不会误判）。
      if (host.scrollHeight < host.clientHeight * 1.2) return;
      lastScrollAtRef.current = Date.now();
      // 阅读参考线：滚动视口（窗口或 overlay 容器）45% 高度处
      const lineY = (isWin ? 0 : host.getBoundingClientRect().top) + host.clientHeight * 0.45;
      let cur = 1;
      for (const f of scope.querySelectorAll<HTMLElement>(".jm-figure")) {
        const top = f.getBoundingClientRect().top;
        if (top > lineY) break; // 参考线以下无需再扫
        cur = Number(f.dataset.page || String(f.id).replace(/^jm-pg-/, "") || 1);
      }
      // 已滚到底：最后一页可能不足以越过参考线
      const st = scrollTopOf(hostInfo);
      // 滚动速度样本（平滑）：窗口前探助推与翻页弹簧初速度共用；长静止后直接清零防误判
      const nowMs = Date.now();
      const dtMs = nowMs - scrollLastTRef.current;
      if (dtMs > 0 && dtMs <= 300 && scrollLastTRef.current > 0) {
        const inst = ((st - scrollLastStRef.current) / dtMs) * 1000;
        scrollVelRef.current = scrollVelRef.current * 0.6 + inst * 0.4;
      } else if (dtMs > 300) {
        // 长静止后首个事件：速度样本作废（停稳期间 boost 不再残留到下一次滚动帧上）
        scrollVelRef.current = 0;
      }
      scrollLastStRef.current = st;
      scrollLastTRef.current = nowMs;
      const vel = scrollVelRef.current;
      setWinBoost(vel > 1400 ? 2 : vel > 500 ? 1 : vel < -500 ? -1 : 0);
      /**
       * 方向（粘滞）：只要还在往某一侧动就记住它。窗口的「前探名额」与预取顺序都按它分配
       * —— 往上翻时余量给上侧，这就是「以用户当前所在页为中心、方向优先」的开关。
       * 阈值取得很小（80px/s，正常慢拖也超过它），免得读者刚回头的那一两屏还按旧方向分配。
       */
      if (vel > 80) scrollDirRef.current = 1;
      else if (vel < -80) scrollDirRef.current = -1;
      setWinDir(scrollDirRef.current);
      if (st + host.clientHeight >= host.scrollHeight - 6) cur = total;
      // 当前页的 ref 当场更新：融合解码的优先级打分要读最新值（不能等 setState 那一帧）
      currentRef.current = cur;
      setCurrent(cur);
      setJumpInput(String(cur));
      showRail();
    };
    const target = isWin ? window : host;
    /**
     * 滚动事件的**每帧一次**节流。
     * 原来直接挂 compute：一次手势里 scroll 会连发十几到几十次，每次都强制一次布局
     * （读 200 个 getBoundingClientRect）再 setState —— 这就是长章节里"页码跳得卡、滚动发涩"
     * 的一半来源。合并到 rAF 之后每帧最多一次，且与绘制对齐。
     */
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        compute();
      });
    };
    target.addEventListener("scroll", onScroll, { passive: true });
    recomputeRef.current = compute; // 骨架切内容后高度变了，需要主动重算一次
    compute();
    return () => {
      target.removeEventListener("scroll", onScroll);
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (recomputeRef.current === compute) recomputeRef.current = null;
      if (recomputeRafRef.current) { cancelAnimationFrame(recomputeRafRef.current); recomputeRafRef.current = 0; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [albumId, mode, total, pageUrls, showRail]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 输入框里打字（跳页框方向键/空格）与弹窗打开时不翻页（2026-12-12 审查）：
      // 原先无条件 preventDefault+翻页，弹窗底下的页面会被改动、输入光标被劫持
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      const d = dialogRef.current;
      if (d.sourceOpen || d.chapOpen || d.cacheOpen || d.settingsOpen) return;
      if (e.key === "ArrowDown" || e.key === "PageDown" || e.key === " ") { e.preventDefault(); jumpTo(current + 1); }
      if (e.key === "ArrowUp" || e.key === "PageUp") { e.preventDefault(); jumpTo(current - 1); }
      if (e.key === "ArrowLeft") { e.preventDefault(); jumpTo(current - 1); }
      if (e.key === "ArrowRight") { e.preventDefault(); jumpTo(current + 1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, jumpTo]);

  // 单页普通 <img> 的挂起看门狗（与连续模式 ReaderPageView 同一条链；融合页走 Worker 不经此 img）
  useImgStallWatchdog(singleImgRef, (e) => onImgError(e), mode + ":" + String(loadedPage?.page ?? "") + ":" + stageGen, mode === "single");

  /** 图源候选：快速通道 + 官方图源列表 */
  function buildSourceRows(): Array<{ key: string; title: string }> {
    const rows: Array<{ key: string; title: string }> = [{ key: "0", title: "快速通道" }];
    for (const s of client.setting?.app_shunts || []) {
      const k = String(s.key ?? "");
      if (k && !rows.some((x) => x.key === k)) rows.push({ key: k, title: String(s.title || k) });
    }
    return rows;
  }

  /**
   * 当前话正文图的路径（含 query）：换源测速的探针。blob:（离线缓存）与相对地址都不能用，跳过。
   */
  function pageProbePath(): string {
    for (const p of pageUrls) {
      const src = String(p.image || "");
      if (!/^https?:\/\//i.test(src)) continue;
      try { const u = new URL(src); return u.pathname + u.search; } catch { /* 跳过这个 */ }
    }
    return "";
  }

  /**
   * 页图彻底失败（重试链走完快速阶段）时上报。
   * 一话里累计到阈值就自动换源一次 —— 等于替用户点一下「更快的源」，不再让用户自己摸索。
   * 每话最多自动跑 HEAL_MAX 次、两次之间至少隔 HEAL_COOLDOWN：弱网下不会反复重载，
   * 但也不会像"一话只许一次"那样，第一轮自愈正好撞上全网不通就用完了机会。
   */
  function onPageGiveUp() {
    pageFailRef.current += 1;
    if (offline || pageFailRef.current < PAGE_FAIL_HEAL_MIN) return;
    if (healCountRef.current >= PAGE_HEAL_MAX) return;
    if (Date.now() - healAtRef.current < PAGE_HEAL_COOLDOWN_MS) return;
    healCountRef.current += 1;
    healAtRef.current = Date.now();
    pageFailRef.current = 0;
    pushToast("正文图连续加载失败，正在自动换源…", "err");
    // 定时器存句柄：卸载时清掉（否则退出后仍拉起测速并全局换源，见卸载清理）
    if (healTimerRef.current) window.clearTimeout(healTimerRef.current);
    healTimerRef.current = window.setTimeout(() => { healTimerRef.current = 0; void runSpeedTest(undefined, { avoidCurrent: true }); }, 700);
  }

  /** <img onError>：CORS 回退 → 退避重试 → 彻底失败时上报（见 handlePageImgError） */
  function onImgError(e: React.SyntheticEvent<HTMLImageElement>) {
    handlePageImgError(e, onPageGiveUp);
  }

  /** <img onLoad>：先把重试计数与失败态清掉（慢速恢复里成功了也要把界面复原），再重排 */
  function onPageLoaded(im: HTMLImageElement) {
    {
      const t = typeof performance !== "undefined" ? Math.round(performance.now() - openPerfRef.current) : 0;
      const tail = String(im.currentSrc || im.src || "").split("/").slice(-1)[0].slice(0, 36);
      jlog("page ready " + (im.dataset.page || "?") + " t=" + t + "ms " + tail);
    }
    clearPageRetry(im);
    delete im.dataset.retryN;
    const box = pageBoxOf(im);
    if (box) delete box.dataset.failed;
    // 图床健康评分：这一张成功了 → 清掉该 host 的冷却（退避之后能自己回来）
    client.noteImageResult(im.currentSrc || im.src, true);
    const pending = applyScramble(im, albumId, scrambleId);
    if (!pending) { markPageReady(im); return; }
    // 重排现在是异步的（Worker 回传位图）：画好再切 data-ready，
    // 否则 figure 会先变成 height:auto 而画布还是空的 → 整章高度塌掉。
    void pending.then(() => { if (im.isConnected) markPageReady(im); }).catch(() => {
      if (im.isConnected) markPageReady(im);
    });
  }

  /** 手动选源：立刻关浮层，阅读器先进加载骨架，再按新源从头填充（失败把原页放回） */
  async function changeSource(key: string) {
    if (sourceBusyRef.current) return;
    sourceBusyRef.current = true;
    const gen = ++stageGenRef.current;
    setSourceBusy(key);
    client.setImageShunt(key);
    closeSourcePicker();
    // 换源 = 同一个源换了图床，**页序没变**：记下当前页，提交后落回同一页
    const keepPage = currentRef.current;
    const prevPages = beginRestage();
    try {
      if (key !== "0") await client.getSetting();
      if (gen !== stageGenRef.current) return; // 期间已切章/换源/卸载：旧结果不提交
      // 预检开着：万一这个源返回的页 URL 落在拉不动的图床上，会自动换成同路径的可用镜像
      const [r] = await Promise.all([client.getRead(albumId), holdStage()]);
      if (gen !== stageGenRef.current) return;
      // 服务端 200 + 空 images（付费未购/会话过期/图源抽风）不能当成功：否则永久卡骨架。
      // 保留已切的图源不回滚（源本身未必错），只把原页放回并明说（2026-12-12 审查）。
      if (!r || !Array.isArray(r.images) || r.images.length === 0) {
        setPageUrls(prevPages);
        pushToast("该图源暂无可读内容，已保留原页", "err");
        return;
      }
      setPageUrls(r.images);
      commitRestage(keepPage, r.images.length);
      pushToast(key === "0" ? "已开启快速通道" : "图源已切换", "ok");
    } catch {
      if (gen !== stageGenRef.current) return;
      pushToast("图源切换失败，请重试", "err");
      setPageUrls(prevPages);
    } finally {
      // 无条件复位：并发已由 sourceBusyRef 挡住（同一时刻只有一个换源在跑），
      // 而 stageGenRef 会被**别的**操作（切章）顶掉 —— 若按代际复位，
      // 一旦切章插进来 sourceBusyRef 就永久为 true，换源功能彻底失效到重进阅读器。
      sourceBusyRef.current = false;
      setSourceBusy(null);
    }
  }

  /** 「更快的源」：立即弹窗并自动开始测速；测速完成后弹窗不关闭 */
  function openSourcePicker() {
    setSourceRows(buildSourceRows());
    setSourceOpen(true);
    void runSpeedTest(++speedGenRef.current);
  }

  /** 关闭弹窗 = 用户不想换源：作废在途测速（不再切源/刷新列表） */
  function closeSourcePicker() {
    speedGenRef.current += 1;
    setSourceOpen(false);
    setTesting(false);
  }

  /**
   * 阅读器内测速：实测各图源图床下载耗时，自动切到最快图源，并把结果写回弹窗列表。
   *
   * ⚠️ 探针对象必须是**这本书的正文图**，不是封面缩略图：
   * 封面是静态文件、CDN 边缘直吐，正文图要走回源+解密，两者会给出相反的排名
   * （启动选源那边同样踩过这个坑，见 core/api.ts 的 PROBE_PHOTO_PATHS）。
   * 以前这里测的是 /media/albums/<id>_3x4.jpg，于是"更快的源"可能选出一个封面快、
   * 正文慢甚至拉不到图的图床。现在拿当前话第 1 页的路径去换 host 测，测的就是真正要看的东西。
   */
  async function runSpeedTest(gen = ++speedGenRef.current, opts: { avoidCurrent?: boolean } = {}) {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    try {
      if (!client.setting) {
        try { await client.getSetting(); } catch { /* ignore */ }
      }
      if (gen !== speedGenRef.current) return;
      const rows = buildSourceRows();
      setSourceRows(rows.map((r) => ({ ...r })));
      // 并发探测每个图源的图床地址（只读，不改当前图源）
      const probes = await Promise.all(rows.map(async (k) => {
        let host = "";
        try { host = await client.probeImageHost(k.key); } catch { host = ""; }
        if (!host && k.key === "0") host = "cn-ms.jmapiproxy2.cc";
        return { key: k.key, host: host.replace(/^https?:\/\//, "") };
      }));
      const hostMap = new Map<string, string>();
      const items: SpeedItem[] = [];
      const stamp = String(Date.now());
      // 探针路径：优先当前话正文图（首页），拿不到（还没加载出页列表 / 离线 blob）才退回封面
      const samplePath = pageProbePath();
      const probePath = samplePath
        ? samplePath + (samplePath.includes("?") ? "&" : "?") + "bust="
        : "/media/albums/" + String(albumId) + "_3x4.jpg?v=";
      for (const p of probes) {
        if (!p.host) continue;
        hostMap.set(p.key, p.host);
        const label = rows.find((x) => x.key === p.key)?.title || p.key;
        items.push({
          label: label + "（" + p.host + "）",
          url: "https://" + p.host + probePath + stamp,
          tag: p.key
        });
      }
      if (items.length === 0) {
        pushToast("暂时无法获取图源图床", "err");
        return;
      }
      if (gen !== speedGenRef.current) return; // 弹窗已关闭：不再测速
      // 用 <img> 真实解码测：no-cors 的 fetch 对 403/404 也返回 ok，会把"连得上但不给图"的源当成可用
    // 与启动选优同一口径：先 Range 验真图，判断不了才回落整图解码（见 core/speed.measureImagesSmart）
    const samples = await measureImagesSmart(items);
      if (gen !== speedGenRef.current) return; // 测速期间被关闭：结果作废，不切源
      jlog("speedtest", samples.map((s) => String(s.tag) + "=" + s.ms + (s.ok ? "" : "×")).join(" "));
      // 每行写回耗时/可用性：按 tag 精确对应（原来拿 url.includes(host) 反查，host 互为子串时会串行）
      setSourceRows((list) => list.map((row) => {
        const host = hostMap.get(row.key);
        const s = samples.find((x) => x.tag === row.key);
        return { ...row, host, ms: s ? s.ms : undefined, ok: s ? s.ok : false };
      }));
      // 选源交给 core/speed.pickFastestSource：官方源优先于 express，且不再按 host 反查、失败不再静默落到 rows[0]
      let best = pickFastestSource(samples, "0");
      // 自愈场景（正文图已经连续失败）：当前源本身要避开，否则"换到当前源"等于什么也没换
      if (opts.avoidCurrent && best && String(best.tag) === String(client.imageShunt)) {
        const alt = pickFastestSource(samples.filter((s) => String(s.tag) !== String(client.imageShunt)), "0");
        if (alt) best = alt;
      }
      if (!best || best.tag === undefined) {
        pushToast("所有图源均测速失败，请检查网络后重试", "err");
        return;
      }
      if (gen !== speedGenRef.current) return; // 测速期间被关闭/卸载：不执行全局换源
      const bestKey = String(best.tag);
      const bestTitle = rows.find((x) => x.key === bestKey)?.title || "图源";
      client.setImageShunt(bestKey);
      // 换源同样是整块重载：与手动选源一致，先骨架再从第 1 页填充（失败把原页放回）
      // ⚠️ "从第 1 页填充"改掉了：自动/手动换源都保留当前页（见 commitRestage 的 restoreTo）
      const keepPage = currentRef.current;
      const stageOp = ++stageGenRef.current;
      const prevPages = beginRestage();
      try {
        // 预检开着：测速挑的是"图床"，而 /comic_read 可能把这个 key 落到另一个图床 ——
        // 预检正好补上这一环（真实页 URL 不可用就换同路径镜像），不会再出现"选了却全黑"
        const r = await client.getRead(albumId);
        if (gen !== speedGenRef.current || stageOp !== stageGenRef.current) return; // 已被更新的操作接管：不提交旧源页面
        if (!r || !Array.isArray(r.images) || r.images.length === 0) {
          // 200 + 空页不是成功（付费未购/图源抽风）：放回原页，不把人扔在骨架上（与 changeSource 同口径）
          setPageUrls(prevPages);
          pushToast("测速选出的图源暂无可读内容，已保留原页", "err");
          return;
        }
        setPageUrls(r.images); commitRestage(keepPage, r.images.length);
        // 快速通道（key 0）常常封面上排第一但正文拉不到图：跳过它时要说明，别让用户以为选错了
        const skippedExpress = bestKey !== "0"
          && samples.some((s) => s.ok && String(s.tag) === "0" && s.ms < best.ms);
        pushToast("已切换最快可用图源：" + bestTitle + "（" + best.ms + " ms）" + (skippedExpress ? "，已跳过快速通道（正文图不稳）" : ""), "ok");
      } catch {
        setPageUrls(prevPages);
        pushToast("测速切换失败，请重试", "err");
      }
    } catch {
      pushToast("测速切换失败，请重试", "err");
    } finally {
      testingRef.current = false;
      setTesting(false);
    }
  }

  function handleBack() {
    client.finishFastTrack();
    onBack();
  }

  /**
   * 唤出控制条并在一段时间后自动淡出（翻页/滚动/点按钮都会重新计时）。
   * 时长由「自定义 UI → 阅读器」的「控制条自动隐藏」决定，**默认 3 秒 = 改造前写死的值**；
   * `never`（0）不挂定时器 —— 那时控制条一直留着，再点一下画面仍可手动收起（hideChrome）。
   */
  const showChrome = useCallback(() => {
    setChromeOn(true);
    if (chromeTimer.current) { window.clearTimeout(chromeTimer.current); chromeTimer.current = null; }
    const ms = READER_AUTOHIDE_MS[rdStyle.autoHide];
    if (ms > 0) {
      chromeTimer.current = window.setTimeout(() => {
        chromeTimer.current = null;
        setChromeOn(false);
      }, ms);
    }
  }, [rdStyle.autoHide]);

  const hideChrome = useCallback(() => {
    if (chromeTimer.current) window.clearTimeout(chromeTimer.current);
    setChromeOn(false);
  }, []);

  useEffect(() => () => { if (chromeTimer.current) window.clearTimeout(chromeTimer.current); }, []);

  /**
   * 点画面的行为（沉浸阅读）：
   *   控件已显示 → 收起；控件隐藏时，单页模式点左右 1/3 翻页，点中间唤出控件；
   *   连续滚动模式点任意位置都唤出控件（滚动手势不受影响）。
   */
  /**
   * 翻页或滚动时如果控制条正显示着，重新计时（否则会在用户操作中途消失）。
   * 注意两种滚动宿主：在线阅读滚的是 window，缓存中心离线阅读滚的是 .cache-overlay，
   * 所以除 window 的 scroll 外，还要在阅读器根元素上听 wheel / touchmove。
   */
  useEffect(() => {
    if (!chromeOn) return;
    const bump = () => showChrome();
    const el = rootRef.current;
    window.addEventListener("scroll", bump, { passive: true });
    el?.addEventListener("wheel", bump, { passive: true });
    el?.addEventListener("touchmove", bump, { passive: true });
    return () => {
      window.removeEventListener("scroll", bump);
      el?.removeEventListener("wheel", bump);
      el?.removeEventListener("touchmove", bump);
    };
  }, [chromeOn, showChrome]);

  function onReaderTap(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    // 只放过浮层里的真实控件（按钮/输入框）；控制条覆盖全屏，如果整块都吃掉点击，
    // 用户就没办法"再点一下收起"了，所以空白处要能穿透到收起逻辑
    //
    // ⚠️ v3.17 起**不再排除 `.reader-rail`**：浮标改成常时可命中之后，"轻点浮标"
    //    就该和"轻点那块画面"一样走下面的分区判定（单页模式点右边缘 = 下一页）。
    //    拖动进度条那一路由 `onRailClick` 的 `stopPropagation` 拦住，不会误翻页。
    //    （以前排除它，是因为隐藏态浮标 `pointer-events:none`，事件本来就穿透过去 ——
    //     排除条款只在它可见时生效，那时"点它什么都不做"是对的。）
    if (target.closest(".reader-sheet")) return;
    if (target.closest("button, input, a, label")) return;
    if (chromeOn) { hideChrome(); return; }
    // 分区判定收在 core/tapZones（归一化坐标 + 可反转，参考 Mihon 的 ViewerNavigation）。
    // 语义是**固定**的（v3.15 删掉了"九宫格 × 动作"那套配置）：
    //   单页模式 左=上一页 / 中=唤出控制条 / 右=下一页；连续滚动模式 点哪都是唤出控制条。
    const rect = e.currentTarget.getBoundingClientRect();
    const x = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const y = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    const zones = mode === "single" ? TAP_ZONES_SINGLE : TAP_ZONES_CONTINUOUS;
    const action = resolveTapAction(zones, x, y, tapInvert);
    if (action === "prev") { jumpTo(current - 1); showChrome(); return; }
    if (action === "next") { jumpTo(current + 1); showChrome(); return; }
    showChrome();
  }

  /**
   * 取某话的原始页列表（不含 blob 转换，用于缓存）：
   * 当前话内存 → IndexedDB 记录 → 从 Cache API 反推（IDB 记录丢失时的补救）→ 网络。
   */
  async function rawPages(id: string): Promise<{ pages: ReadPage[]; scrambleId?: number | string } | null> {
    if (id === String(albumId) && pages.length > 0 && !String(pages[0].image || "").startsWith("blob:")) {
      return { pages, scrambleId };
    }
    const rec = await getChapter(id);
    if (rec && rec.pages.length > 0) return { pages: rec.pages, scrambleId: rec.scrambleId };
    const recovered = await pagesFromCache(id);
    if (recovered.length > 0) {
      // 只有图片、没有 IDB 记录：联网补一次 scrambleId（离线时拿不到，图片会保持未重排）
      const r = await client.getRead(id, { preflight: false }).catch(() => null);
      return { pages: recovered, scrambleId: r?.scramble_id };
    }
    // 批量缓存路径：不在这里做预检（每话都 HEAD 一次纯属浪费），源在进阅读器时已经验过
    const r = await client.getRead(id, { preflight: false }).catch(() => null);
    if (!r || !Array.isArray(r.images) || r.images.length === 0) return null;
    return { pages: r.images, scrambleId: r.scramble_id };
  }

  /**
   * 换话/换源的最短加载态：数据秒回时也能看见骨架，不会一闪而过。
   *
   * ⚠️ 180ms → 100ms（2026-12-12 复审）：`beginRestage()` 已经把 pageUrls 清空、骨架**立刻**上屏，
   * "防止骨架一闪而过"这个目标其实已经由骨架本身达成了；再叠一个 Promise.all 的固定下限，
   * 只是把内容统一推迟。对**离线/已缓存**的话（`resolvePages` 通常 5~20ms）每一话都白等 ~160ms，
   * 而连续翻话正是离线用户最高频的操作。100ms 既在"能感知卡顿"的下界之上，又把白等压到一半以内。
   */
  const STAGE_MIN_MS = 100;
  const holdStage = () => new Promise<void>((res) => window.setTimeout(res, STAGE_MIN_MS));

  /** 整块重载第一步：清空当前页 → 阅读器立刻显示骨架；返回原页以便失败时放回 */
  function beginRestage(): ReadPage[] {
    const prev = pageUrls;
    // 换话/换源必须清预加载：按页码 keep 的旧源 <img> 若留着，新源前方页会被误判「已预取」假命中
    preloadRef.current.clear();
    blobCursorRef.current = blobCheckpoint();
    // 新一话/新图源：失败计数归零（自愈次数与冷却保留，避免换源失败后立刻再自愈一次）
    pageFailRef.current = 0;
    setPageUrls([]);
    return prev;
  }

  /**
   * 整块重载第二步：新页已就绪。
   *
   * @param restoreTo 要落到的页码。**换源**（自动/手动）传当前页 —— 同一个源只是换了图床，
   *                  页序完全没变，把读者甩回第 1 页是纯损失；**切章**不传（新的一话从第 1 页开始）。
   * @param totalNow  新页总数，用于夹取（换源后页数理论上相同，但服务端可能变动）。
   *                  参数名不能叫 `total`：那会遮蔽组件里"当前话总页数"的 state（no-shadow）。
   */
  function commitRestage(restoreTo = 1, totalNow = 1): void {
    const target = restoreTo > 1 ? Math.min(restoreTo, Math.max(1, totalNow)) : 1;
    setCurrent(target);
    setJumpInput(String(target));
    setScrubPage(null);
    setStageGen((g) => g + 1);
    resetReaderScroll();
    if (target > 1) {
      /**
       * 保留阅读位置：占位盒的 `--jm-ar` 高度是确定的，即使新图还没解码，
       * scrollIntoView 也能落到正确位置。放 rAF 里是因为新页的 DOM 下一帧才提交。
       */
      window.requestAnimationFrame(() => {
        const el = document.getElementById("jm-pg-" + target);
        if (el) el.scrollIntoView({ block: "start" });
        else scheduleRecompute();
      });
    }
  }

  /** 阅读用页列表：本地命中就把已缓存页换成 blob URL，未缓存页回落原 URL */
  async function resolvePages(id: string): Promise<{ pages: ReadPage[]; scrambleId?: number | string } | null> {
    const raw = await rawPages(id);
    if (!raw) return null;
    return { pages: await toOfflinePageUrls(id, raw.pages), scrambleId: raw.scrambleId };
  }

  function recordHistory(id: string, label: string, sort?: number) {
    saveHistory({
      id,
      bookId: bookMeta?.bookId || id,
      name: bookMeta?.name || title,
      author: bookMeta?.author.join("/") || meta?.author,
      description: bookMeta?.description,
      chapterName: label,
      sort,
      chapters: chapters.length > 1 ? chapters.length : undefined,
      lastReadAt: Date.now()
    });
  }

  /** 阅读器内换话：离线/已缓存话走本地，其余走网络 */
  async function switchToChapter(c: BookChapter) {
    if (switchBusyRef.current) return;
    const id = String(c.id);
    const label = chapterLabel(c) || ("#" + id);
    // 同一话：只关浮层，不要 bump stageGen（否则会把在途的换源无谓作废）
    if (id === String(albumId)) { setChapOpen(false); return; }
    switchBusyRef.current = true;
    const gen = ++stageGenRef.current;
    setSwitchBusy(true);
    setSwitchKey(id);
    // 立刻关浮层并把当前页清空：阅读器先显示骨架（正在加载阅读数据…），新一话拿到后逐页填充
    setChapOpen(false);
    const prevPages = beginRestage();
    try {
      const [next] = await Promise.all([resolvePages(id), holdStage()]);
      // 慢的第一个切章可能后提交覆盖快的第二个（错位一话）：代际不对直接作废（2026-12-12 审查）
      if (gen !== stageGenRef.current) return;
      if (!next) { pushToast("该话本地数据缺失，联网后可加载", "err"); setPageUrls(prevPages); return; }
      setOverride({ id, pages: next.pages, scrambleId: next.scrambleId, label, sort: Number(c.sort) || undefined });
      commitRestage();
      recordHistory(id, label, Number(c.sort) || undefined);
      // 回写外层详情页的"当前话"：否则退回详情还停在进入阅读器时那一话
      onChapterChange?.(id, label, Number(c.sort) || undefined);
    } catch (err) {
      if (gen !== stageGenRef.current) return;
      pushToast("切换失败：" + String(err).replace(/^Error: /, "").slice(0, 80), "err");
      setPageUrls(prevPages);
    } finally {
      // 无条件复位（理由同 changeSource 的 finally）：并发已由 switchBusyRef 挡住，
      // 按 stageGenRef 复位会被别的操作顶掉而永久卡死切章。
      switchBusyRef.current = false;
      setSwitchBusy(false);
      setSwitchKey(null);
    }
  }

  /** 缓存入口：单本直接缓存；多话弹窗选章节（默认只选中当前话） */
  function openCacheDialog() {
    if (!pages.length) return;
    if (chapters.length <= 1) { void enqueueOne(String(albumId)); return; }
    setCacheSel(new Set([String(albumId)]));
    void refreshCached();
    setCacheOpen(true);
  }

  /** 把一话加入缓存队列；返回是否真的入队 */
  async function enqueueOne(id: string, label?: string, sort?: number): Promise<boolean> {
    const t = cacheList().find((x) => x.id === id);
    if (t && (t.status === "queued" || t.status === "running")) { pushToast("该话已在缓存队列中", "info"); return false; }
    if (t && t.status === "done") { pushToast("该话已缓存", "info"); return false; }
    const resolved = await rawPages(id);
    if (!resolved || resolved.pages.length === 0) { pushToast("该话暂无可用图片，无法缓存", "err"); return false; }
    await enqueueCache({
      id,
      bookId: bookMeta?.bookId,
      title: bookMeta?.name || title,
      chapterName: label ?? curLabel,
      sort: sort ?? curSort,
      author: meta?.author,
      category: meta?.category,
      cover: meta?.cover,
      scrambleId: resolved.scrambleId,
      pages: resolved.pages,
      bookMeta
    });
    return true;
  }

  /** 弹窗确认：逐话入队（已缓存的话在弹窗里不可选） */
  async function confirmCache() {
    if (cacheBusyRef.current) return;
    // 确认前按最新 cachedIds 再滤一遍：弹窗打开后刚缓存完的话不应再计入失败数（2026-12-12 审查）
    const picked = chapters.filter((c) => cacheSel.has(String(c.id)) && !cachedIds.has(String(c.id)));
    /**
     * ⚠️ 忙碌锁必须在"空选择早退"**之后**才置位。原来先置 true 再早退，而早退路径走不到
     * 下面的 finally → `cacheBusyRef` 恒为 true，此后**本阅读器会话内**点「确认缓存」
     * 永远在第一行 return（点了完全没反应），只能退出阅读器重进。
     * 触发路径很常见：选中几话 → 确认入队 → 后台 refreshCached 把它们标成已缓存 →
     * 再点确认时 filtered 集合已空。同文件的 switchToChapter / changeSource 都在
     * finally 里无条件复位，只有这一条漏了。
     */
    if (picked.length === 0) { pushToast("请至少选择一话", "info"); return; }
    cacheBusyRef.current = true;
    setCacheBusy(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const c of picked) {
        const done = await enqueueOne(String(c.id), chapterLabel(c), Number(c.sort) || undefined).catch(() => false);
        if (done) ok += 1; else fail += 1;
      }
      pushToast(fail === 0 ? "已加入缓存队列（" + ok + " 话）" : "已加入 " + ok + " 话，" + fail + " 话未能加入", fail === 0 ? "ok" : "err");
      setCacheOpen(false);
    } finally {
      cacheBusyRef.current = false;
      setCacheBusy(false);
    }
  }

  function toggleCacheSel(id: string) {
    setCacheSel((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** 全选：只选可选中的（已缓存的话跳过） */
  function selectAllChapters() {
    setCacheSel(new Set(chapters.filter((c) => !cachedIds.has(String(c.id))).map((c) => String(c.id))));
  }

  /** 反选：在可选中的范围内取反 */
  function invertChapters() {
    setCacheSel((prev) => {
      const next = new Set<string>();
      for (const c of chapters) {
        const id = String(c.id);
        if (cachedIds.has(id)) continue;
        if (!prev.has(id)) next.add(id);
      }
      return next;
    });
  }

  /**
   * 尺寸自校正的配套：改高度前后把滚动位置补回来。
   * 锚点取"视口里最上面那一页"——变化发生在它上方时它会被顶走同样的距离，补回去即可；
   * 变化在它下方时锚点不动（delta≈0），自然不补。
   * 不依赖 CSS scroll anchoring（老内核不一定支持；支持的内核已被 CSS 的 overflow-anchor:none 关掉，
   * 否则两层补偿会叠加成"跳两次"），两种滚动宿主都覆盖。
   */
  function keepAnchor(mutate: () => void): void {
    const root = rootRef.current;
    if (!root) { mutate(); return; }
    const figs = Array.from(root.querySelectorAll<HTMLElement>(".jm-figure"));
    const anchor = figs.find((f) => f.getBoundingClientRect().bottom > 0) || null;
    const before = anchor ? anchor.getBoundingClientRect().top : 0;
    mutate();
    if (!anchor) return;
    const delta = anchor.getBoundingClientRect().top - before;
    if (Math.abs(delta) < 0.5) return;
    scrollByHost(resolveReaderScrollHost(root), delta);
  }

  /** 换话/换源后回到顶部：窗口滚动与缓存中心 overlay 两种宿主都要处理 */
  function resetReaderScroll(): void {
    stepSpringRef.current?.cancel();
    stepSpringRef.current = null;
    scrollToTopOf(resolveReaderScrollHost(rootRef.current), 0);
  }

  /** 把当前本话估算比例刷到所有未就绪占位盒（learnRatio 与滚动停稳后的延迟刷新共用同一条路径） */
  function applyEstimateToPlaceholders(): void {
    rootRef.current?.querySelectorAll<HTMLElement>(".jm-figure:not([data-ready])").forEach((f) => {
      f.style.setProperty("--jm-ar", arOf(Number(f.dataset.page || 0)) + "%");
    });
  }

  /** 记住这一页的真实比例：同话后续页的骨架直接用它（比例没变就什么都不做） */
  function learnRatio(img: HTMLImageElement): void {
    // ⚠️ 判据必须是「真实比例」而不是「合理估算」：条漫单页可以到 1000%+、横向跨页可以到 50%，
    //    旧实现在这里用 60%~400% 过滤，把这两类页整页丢掉 → 占位盒退化成 139.5% →
    //    滚出窗口卸载时高度塌陷、滚动位置被夹回去 → 读者"卡在某一页"（见 core/readerWindow）。
    const pct = ratioPct(img.naturalWidth, img.naturalHeight);
    if (pct === null) return;
    learnFromPct(Number(img.dataset.page || 0), pct);
  }

  /** <img> 路径与融合路径（Worker 位图）共用：按页码+真实比例记账，本话估算该刷占位时照旧刷 */
  function learnFromPct(pageNo: number, pct: number): void {
    // **每页自己的比例**：窗口化之后离屏页会被换成占位盒，占位盒得按"这一页自己的"比例撑高，
    // 否则滚过一页跨页大图/长图时，卸载瞬间高度换个值，下面的内容会"啪"地跳一下
    // （卸载是 React 渲染期发生的，绕过 keepAnchor，没有补偿机会）。
    if (pageNo > 0) {
      pageRatioRef.current.set(pageNo, pct);
      seenPagesRef.current.add(pageNo);
    }
    // 本话估算值：常规页直接采用；条漫/跨页这类非常规比例要"连续三页一致"才采纳
    // （否则一张长图就能把整章占位盒带偏，见 core/readerWindow 的 chapterEstimate）
    const samples = ratioSamplesRef.current;
    samples.push(pct);
    if (samples.length > 6) samples.shift();
    const est = chapterEstimate(ratioRef.current, samples);
    if (est === ratioRef.current) return;
    ratioRef.current = est;
    // 还没就绪的骨架同步换成新比例（跑在 keepAnchor 里，所以不会把读者顶走）。
    // 用 arOf 而不是直接用 pct：已经学过自己比例的那几页不能被本话的估算值覆盖掉。
    // 滚动中例外：前沿占位盒集体涨缩会让刚滚到的页面当场伸缩（偶发滑动跳动的一个来源）——
    // 推迟到滚动停稳后再统一刷（刷时同样走 keepAnchor）；新挂载的页走渲染时的 arOf，
    // 本来就用最新估算，不受推迟影响。
    if (Date.now() - lastScrollAtRef.current < 200) {
      if (estimateFlushTimerRef.current) window.clearTimeout(estimateFlushTimerRef.current);
      estimateFlushTimerRef.current = window.setTimeout(() => {
        estimateFlushTimerRef.current = 0;
        keepAnchor(applyEstimateToPlaceholders);
      }, 220);
      return;
    }
    applyEstimateToPlaceholders();
  }

  /** 某一页占位盒该用的比例：优先用这页学过的高度，没学过才用本话的估算比例 */
  function arOf(page: number): number {
    return pageRatioRef.current.get(page) ?? ratioRef.current;
  }

  /** 内容就绪后下一帧重算当前页（骨架→内容高度变了，页码要跟上） */
  function scheduleRecompute(): void {
    if (recomputeRafRef.current) return;
    recomputeRafRef.current = requestAnimationFrame(() => {
      recomputeRafRef.current = 0;
      recomputeRef.current?.();
    });
  }

  /** 内容就绪：比例盒骨架 → 自然高度（先补偿滚动，再在下一帧重算当前页） */
  function markPageReady(img: HTMLImageElement): void {
    keepAnchor(() => {
      learnRatio(img);
      const fig = img.closest(".jm-figure");
      if (fig instanceof HTMLElement && fig.dataset.ready !== "1") fig.dataset.ready = "1";
      const single = img.closest(".jm-single-wrap");
      if (single instanceof HTMLElement) single.dataset.ready = "1";
    });
    scheduleRecompute();
  }

  /** 融合页就绪：与 markPageReady 同一收尾（图床记账+比例记账+切 data-ready+重算页码），尺寸由 Worker 回传 */
  function markFusedReady(page: number, w: number, h: number, src: string, el: HTMLElement): void {
    client.noteImageResult(src, true);
    keepAnchor(() => {
      const pct = ratioPct(w, h);
      if (pct !== null) learnFromPct(page, pct);
      const box = el.closest(".jm-figure, .jm-single-wrap");
      if (box instanceof HTMLElement) box.dataset.ready = "1";
    });
    scheduleRecompute();
  }

  /**
   * 这一页是否会走融合路径（正文由 Worker 直取字节 + 重组）。
   *
   * 渲染与预取**必须**共用同一个判据：两处表达式一旦漂移，预取就会去解码一张永远不会显示的图
   * （7 张 1200×1800 位图 ≈ 60MB，外加一次重复下载），或者该预热的页反而没预热。
   */
  function willUseFused(src: string, parts: number): boolean {
    return !offline && parts >= 2 && pageNeedsUnscramble(src, albumId, scrambleId)
      && /^https?:/i.test(src) && offloadAvailable() && !fusedHostBlocked(src);
  }

  function renderPage(p: ReadPage) {
    const src = pageSrc(p);
    const name = imageName(p);
    const known = seenPagesRef.current.has(p.page);
    // 融合路径（正文图 Worker 直取重组）：需重排的在线页首选——只解码一次、不经主线程乱码帧；
    // 无 CORS/无 Worker/离线/已拉黑的页回落原来的 <img> 路（组件内失败自动切换，这里只决定首选）。
    // 条数算法与 <img> 路共用同一把尺（name 即 <img> 的 alt，pageNameOf 的取值源）。
    const parts = scrambleSliceCount(albumId, name);
    if (willUseFused(src, parts)) {
      return (
        <ReaderFusedPage key={String(p.page)} page={p.page} ar={arOf(p.page)} src={src} name={name}
          known={known} parts={parts} repairOn={deseam} pageScore={pageScore}
          onReady={markFusedReady} onLoad={onPageLoadStable} onError={onPageErrorStable} onRetry={onPageRetryStable} />
      );
    }
    return (
      <ReaderPageView key={String(p.page)} page={p.page} ar={arOf(p.page)}
        src={src} name={name} known={known}
        onLoad={onPageLoadStable} onError={onPageErrorStable} onRetry={onPageRetryStable} />
    );
  }

  /**
   * 去条纹开关的回调。
   *
   * `NO_SEAM` 构建（老安卓包）里这个开关根本不渲染，所以整个函数是死代码 ——
   * 但**写成普通 function 声明就摇不掉**：它通过 `onToggleDeseam={toggleDeseam}` 被无条件引用，
   * 里面两句 toast 文案会留在包里（BUILDING.md §4.2 的产物校验要求「去条纹」0 条，
   * 2.2.6 是 0，§14 把弹层抽出去之后变成了 2）。写成 `NO_SEAM ? undefined : () => …`
   * 让常量条件吃掉这个引用，打包器就能整块摇掉。
   */
  const toggleDeseam = NO_SEAM ? undefined : () => {
    const next = !deseam;
    jlog("toggle pressed →", next ? "ON（显示修复后）" : "OFF（显示原图）", "album=" + albumId, "pages=" + pageUrls.length, "scrambleId=" + String(scrambleId));
    // 只写模块真值：它会派发 jm:deseam，上面的订阅再把按钮态同步过来（单一数据源）
    setDeseam(next);
    // 立即重绘已渲染页面：关闭 → 原图，开启 → 修复后效果。
    // 作用域限定本实例 root：双阅读器共存时全局扫会把另一实例的书按本实例的 albumId/scrambleId 重排（2026-12-12 审查）
    (rootRef.current ?? document).querySelectorAll<HTMLImageElement>("img.jm-page, img.jm-single").forEach((im) => {
      delete im.dataset.scrambleKey;
      // 单点重绘：失败就保持现状（不冒泡成未捕获 Promise —— 那会弹一条「Promise错误」红条）
      const p = applyScramble(im, albumId, scrambleId);
      if (p) void p.catch(() => { /* 保持现状 */ });
    });
    pushToast(
      next
        ? "去条纹已开启：显示修复后效果（本地处理，不消耗额外流量）"
        : "去条纹已关闭：显示原图",
      next ? "ok" : "info"
    );
  };

  const cacheTaskBusy = Boolean(task && (task.status === "queued" || task.status === "running"));
  /** 整本（或单本当前话）已全部缓存 → 按钮显示「已缓存」且不可点 */
  const allCached = chapters.length > 0
    ? chapters.every((c) => cachedIds.has(String(c.id)))
    : cachedIds.has(String(albumId));

  /**
   * 控制条（沉浸阅读）：默认不显示，点画面中间唤出、3 秒无操作自动淡出。
   * 分两行——上面是"我在哪"（返回 / 章节名 / 页码），下面是"我能做什么"（工具 / 翻页）。
   * 所有原有按钮一个不少，只是不再常驻屏幕。
   */
  const pagePct = total > 1 ? Math.min(100, Math.max(0, ((current - 1) / (total - 1)) * 100)) : 0;
  /**
   * 控制条的单元上下文：单元是纯函数，条件渲染（离线没有"更快的源"、单话没有"换话"、
   * 已缓存时按钮变"已缓存"）留在单元内部 —— 那是运行时事实，不是配置能决定的。
   */
  const rdTopCtx: ReaderTopCtx = { onBack: handleBack, title, current, total };
  const rdStatusCtx: ReaderStatusCtx = {
    chapter: String(curLabel || ""),
    current,
    total,
    pct: Math.round(pagePct),
    clock: clockText
  };
  const rdToolCtx: ReaderToolCtx = {
    offline,
    testing,
    onOpenSourcePicker: openSourcePicker,
    chaptersCount: chapters.length,
    switchBusy,
    curLabel,
    onOpenChapters: () => { void refreshCached(); setChapOpen(true); },
    allCached,
    cacheTaskBusy,
    pagesCount: pages.length,
    task,
    onOpenCache: openCacheDialog,
    noSeam: NO_SEAM,
    onOpenSettings: () => setSettingsOpen(true)
  };
  const toolbar = (
    <div className={"reader-toolbar" + (chromeOn ? " show" : "")} aria-hidden={!chromeOn} inert={!chromeOn}>
      <div className="rt-top">
        {renderChromeUnits(visibleChromeUnits(chromeCfg, "readerTop"), READER_TOP_UNITS, rdTopCtx, "readerTop")}
      </div>
      <div className="rt-bottom">
        <div className="rt-progress" aria-hidden="true"><i style={{ transform: "scaleX(" + (pagePct / 100) + ")" }} /></div>
        {rdStatusIds.length > 0 && (
          <div className="rt-status">
            {renderChromeUnits(rdStatusIds, READER_STATUS_UNITS, rdStatusCtx, "readerStatus")}
          </div>
        )}
        <div className="rt-tools">
          {renderChromeUnits(visibleChromeUnits(chromeCfg, "readerTools"), READER_TOOL_UNITS, rdToolCtx, "readerTools")}
        </div>
      </div>
    </div>
  );

  /**
   * 阅读器内弹窗（图源 / 换话 / 选话缓存）：底部抽屉，点遮罩或系统返回键关闭。
   * 必须 portal 到 body：否则会命中 .reader-wrap 的深色作用域规则
   * （.reader-wrap .row button 半透明白底 + 白字、.reader-wrap .muted 深灰），
   * 在浅色抽屉上表现为「文字过淡、像禁用」。
   */
  const overlays = createPortal((
    <>
      <ReaderSourceSheet
        open={sourceOpen}
        onClose={closeSourcePicker}
        testing={testing}
        rows={sourceRows}
        currentKey={String(client.imageShunt)}
        busyKey={sourceBusy}
        onChangeSource={changeSource}
        onRetest={() => { void runSpeedTest(); }}
      />

      {/* 阅读设置：模式 / 去条纹 / 跳页（原来这些都摊在工具栏上，阅读时太吵） */}
      <ReaderSettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        mode={mode}
        onMode={setMode}
        offline={offline}
        deseam={deseam}
        onToggleDeseam={toggleDeseam}
        tapInvert={tapInvert}
        onTapInvert={(v) => { setTapInvert(v); saveTapInvert(v); }}
        current={current}
        total={total}
        jumpInput={jumpInput}
        onJumpInput={setJumpInput}
        onJumpTo={jumpTo}
        statusOn={rdStatusIds}
        onToggleStatus={(id) => {
          /**
           * 状态栏条目的开关：**写同一份配置 + 广播同一个事件**（与将来那个大编辑器同源）。
           * 只 save + emit，不在这里 setState —— 本组件已经订阅了 `jm:chromeLayout`，
           * 走一条路径就不会出现"本地 state 与 localStorage 分叉"。
           */
          saveChromeLayout(toggleChromeUnit(chromeCfg, "readerStatus", id));
          emit("jm:chromeLayout");
        }}
      />

      <ReaderChapterSheet
        open={chapOpen}
        onClose={() => setChapOpen(false)}
        chapters={chapters}
        bookName={bookMeta?.name}
        albumId={albumId}
        curLabel={curLabel}
        offline={offline}
        cachedIds={cachedIds}
        chapterMetas={chapterMetas}
        switchBusy={switchBusy}
        switchKey={switchKey}
        nextChapter={nextChapter}
        nextChapterText={nextChapterText}
        onSwitch={switchToChapter}
      />

      <ReaderCacheSheet
        open={cacheOpen}
        onClose={() => setCacheOpen(false)}
        chapters={chapters}
        albumId={albumId}
        cachedIds={cachedIds}
        chapterMetas={chapterMetas}
        busy={cacheBusy}
        selected={cacheSel}
        onToggle={toggleCacheSel}
        onSelectAll={selectAllChapters}
        onInvert={invertChapters}
        onConfirm={confirmCache}
      />
    </>
  ), document.body);

  // 把"最后一次渲染"的处理器交给稳定回调（页卸载/挂载很频繁，但闭包必须是最新的：
  // 换话换源后 albumId / scrambleId 都变了，旧闭包会把图按旧切块数去重排）
  pageHooks.current.load = onPageLoaded;
  pageHooks.current.err = onImgError;
  pageHooks.current.retry = (im) => { if (im) resetPageImage(im); };

  const bubblePage = scrubPage ?? current;
  const bubbleRatio = total > 1 ? Math.min(1, Math.max(0, (bubblePage - 1) / (total - 1))) : 0;

  // 页数还没拿到（父组件先以空 pages 挂载）：先给几张等高骨架 + 转圈，而不是一张文字卡
  if (pageUrls.length === 0) {
    return (
      <div className={"reader-wrap" + (chromeOn ? " chrome-on" : "")} ref={rootRef} onClick={onReaderTap}>
        {toolbar}
        <h2 className="reader-title">{title}</h2>
        <div className="reader-cont" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <figure key={i} className="jm-figure" style={{ "--jm-ar": ratioRef.current + "%" } as CSSProperties} />
          ))}
        </div>
        <div className="loading-box small">
          <LottieLoader size={64} />
          <span className="muted">正在加载阅读数据…</span>
        </div>
        {overlays}
      </div>
    );
  }

  if (mode === "single") {
    const page = loadedPage;
    const singleSrc = page ? pageSrc(page) : "";
    const singleName = page ? imageName(page) : "";
    const singleParts = page ? scrambleSliceCount(albumId, singleName) : 0;
    const useFusedSingle = !!page && !offline && singleParts >= 2 && pageNeedsUnscramble(singleSrc, albumId, scrambleId) && /^https?:/i.test(singleSrc) && offloadAvailable() && !fusedHostBlocked(singleSrc);
    return (
      <div className={"reader-wrap" + (chromeOn ? " chrome-on" : "")} ref={rootRef} onClick={onReaderTap}>
        {toolbar}
        <h2 className="reader-title">{title}</h2>
        {/* key 跟着页走：换页时转圈重新出现，不会沿用上一页的"已就绪"标记 */}
        {useFusedSingle && page ? (
          <ReaderFusedPage key={stageGen + ":" + String(page.page)} single dirAttr={singleDir} page={page.page} ar={arOf(page.page)}
            src={singleSrc} name={singleName} known={seenPagesRef.current.has(page.page)} pageScore={pageScore}
            parts={singleParts} repairOn={deseam} onReady={markFusedReady}
            onLoad={onPageLoaded} onError={onImgError}
            onRetry={(im) => { if (im) resetPageImage(im); }} />
        ) : (
          <div className="jm-single-wrap" data-dir={singleDir} key={stageGen + ":" + (page ? String(page.page) : "none")}>
            <span className="loading-spinner" aria-hidden="true" />
            {page && <img ref={singleImgRef} key={String(page.page)} className="jm-single" src={pageSrc(page)} alt={imageName(page)} crossOrigin="anonymous" loading="lazy" decoding="async"
              onLoad={(e) => { onPageLoaded(e.currentTarget); }}
              onError={onImgError} />}
            <button type="button" className="jm-retry" onClick={(e) => {
              e.stopPropagation();
              const im = e.currentTarget.parentElement?.querySelector<HTMLImageElement>("img.jm-single");
              if (im) resetPageImage(im);
            }}>加载失败 · 点按重试</button>
          </div>
        )}

        {overlays}
      </div>
    );
  }

  return (
    <div className={"reader-wrap" + (chromeOn ? " chrome-on" : "")} ref={rootRef} onClick={onReaderTap}>
      {toolbar}
      <h2 className="reader-title">{title}</h2>
      {/* 窗口化：窗口外的页只留一个等高占位盒（不再挂 img / canvas）。
          顺序与 key 都不变，所以滚动条、当前页计数、#jm-pg-N 跳页的行为与整章全挂时一致。 */}
      <div className="reader-cont" key={"stage" + stageGen}>
        {pageUrls.map((p, i) => (i >= winFrom && i <= winTo
          ? renderPage(p)
          : <ReaderSlot key={String(p.page)} page={p.page} ar={arOf(p.page)} />))}
      </div>
      {total > 1 && (
        <div ref={railRef} role="slider" aria-label="阅读进度" aria-valuemin={1} aria-valuemax={total} aria-valuenow={bubblePage}
          className={"reader-rail" + (railVisible ? " show" : "")}
          style={{ top: railTop }}
          onPointerDown={onRailPointerDown} onPointerMove={onRailPointerMove}
          onPointerUp={onRailPointerEnd} onPointerCancel={onRailPointerEnd}
          onClick={onRailClick}
          // 可聚焦 + 键盘可分页：既是 a11y 规则的要求，也让"聚焦即显示"成立
          tabIndex={0} onFocus={showRail} onKeyDown={onRailKeyDown}
          onPointerEnter={showRail}>
          <div className="reader-rail-line" aria-hidden="true" />
          <div className="reader-thumb" style={{ top: bubbleRatio * 100 + "%" }}>
            <span className="reader-thumb-num mono-num">{bubblePage}</span>
            <i className="reader-thumb-dot" aria-hidden="true" />
          </div>
        </div>
      )}
      {overlays}
    </div>
  );
}
