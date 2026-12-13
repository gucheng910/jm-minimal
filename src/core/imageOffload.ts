/**
 * 封面图解码降采样的主线程客户端（配套 core/imageWorker.ts）。
 *
 * 收益两层：
 *   1. **不在主线程解码**，而且只解到显示尺寸（列表 56×72 / 网格 183×244，原图常见 600×800）；
 *   2. **持久缓存**（core/coverCache，存在 Worker 侧的 IndexedDB 里）：看过的封面下次直接读盘，
 *      0 次网络请求 —— 这是"封面一下就出来"的关键，光靠解码优化做不到。
 *
 * 排队：**解码（用户在看）优先，预热（滚到后面才用）靠后**。两条队列共用一个 Worker，
 * 在途上限由网络策略给出（core/net/profile 的 effectiveCoverConcurrency：Wi-Fi 8、低配 6、
 * 4G 7 / 3G 6 / 2G 3 / 省流 4），每次出队现读 —— 弱网下调后新任务立刻被挡住，不再写死常量。
 *
 * 三条安全阀（任何一条触发都静默退回原来的 `<img>` 路径，观感与改造前一致）：
 *   1. **内核不支持**（没有 Worker / OffscreenCanvas / createImageBitmap）；
 *   2. **图床不给 CORS**：`fetch` 会失败 —— 按 **host** 拉黑，之后同一图床不再尝试，
 *      不会每张封面都白跑一次跨域请求（`<img>` 本来不需要 CORS，所以这条路更严格）；
 *   3. **超时/异常**：单张 10s 没回来只放弃这一次尝试（调用方退避续试），不拉黑、不永久退回。
 */
import type { CoverJob, CoverReply } from "./imageWorker";
import { effectiveCoverConcurrency } from "./net/profile";

/** 单张封面的超时：须大于 Worker 侧取字节超时（9s）+ 解码余量。上一版拉到 15s 后慢图床上封面在队列里干等太久、
 * 还拖着不回落 <img>，实测反而更慢——10s 是「真实慢图多给点时间」与「死图及时止损」的折中。计时从任务发出时起算，不含排队时间 */
const JOB_TIMEOUT_MS = 10000;
/**
 * 并发上限的注入口（测试/宿主用）：非 null 时压过网络策略。
 * 正式路径每次出队现读 effectiveCoverConcurrency()（策略值 + 低配闸门都在 core/net/profile 收口）。
 */
let concurrencyOverride: number | null = null;

/** 测试/宿主注入并发上限；传 null 恢复按网络策略取值 */
export function setCoverConcurrency(n: number | null): void {
  concurrencyOverride = n;
}

/** 当前并发上限（每次出队现读；非法值兜底 1，绝不让队列卡死） */
function coverConcurrency(): number {
  const n = Math.floor(Number(concurrencyOverride ?? effectiveCoverConcurrency()));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}
/** 目标尺寸上限（CSS px × dpr 之后的封顶）：再大的封面对列表也没有意义 */
const MAX_TARGET_PX = 720;

/** 拿不到 CORS 的图床：直接跳过 Worker 路径（键是 host） */
const blockedHosts = new Set<string>();
/** 各 host 的 CORS 失败连击数：单次失败也可能是网络抖动，攒够才拉黑 */
const hostCorsFails = new Map<string, number>();
const CORS_FAIL_BLOCK_AFTER = 3;

/** 这个 host 是否已被确认不给 CORS（调用方据此决定是否永久退回 `<img>` 路径） */
export function isCoverHostBlocked(url: string): boolean {
  const host = hostOf(url);
  return !!host && blockedHosts.has(host);
}

interface Pending {
  id: number;
  host: string;
  warm: boolean;
  resolve: (reply: CoverReply | null) => void;
  timer: number;
}

interface Task {
  url: string;
  width: number;
  height: number;
  warm: boolean;
  resolve: (reply: CoverReply | null) => void;
}

let worker: Worker | null | undefined; // undefined = 还没创建；null = 冷却中（到期重建，不再整会话永久降级）
let workerDeadUntil = 0;
const WORKER_COOLDOWN_MS = 30000;
let seq = 0;
let inFlight = 0;
const urgent: Task[] = [];
const idle: Task[] = [];
const pending = new Map<number, Pending>();
/** 预热去重（同 URL 已在队列/在途就不再重复入队）与 idle 队列上限（翻列表时旧预热不无限积压） */
const warmInFlight = new Set<string>();
const IDLE_QUEUE_MAX = 60;

function bumpStat(key: string, n = 1): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as Record<string, number | undefined>;
  w[key] = (w[key] || 0) + n;
}

/** 有没有封面解码通道可用 */
export function imageOffloadAvailable(): boolean {
  return typeof Worker !== "undefined"
    && typeof OffscreenCanvas !== "undefined"
    && typeof createImageBitmap === "function";
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ""; }
}

function dispose(reason: string): void {
  const w = worker;
  worker = null;
  workerDeadUntil = Date.now() + WORKER_COOLDOWN_MS;
  try { w?.terminate(); } catch { /* ignore */ }
  for (const [, p] of pending) {
    window.clearTimeout(p.timer);
    p.resolve(null);
  }
  pending.clear();
  inFlight = 0;
  const left = [...urgent, ...idle];
  urgent.length = 0;
  idle.length = 0;
  for (const t of left) t.resolve(null);
  if (typeof console !== "undefined") console.log("[jmd] 封面 Worker 关闭：" + reason);
}

function ensureWorker(): Worker | null {
  if (worker === null && Date.now() >= workerDeadUntil) worker = undefined;
  if (worker !== undefined) return worker;
  if (!imageOffloadAvailable()) { worker = null; workerDeadUntil = Date.now() + WORKER_COOLDOWN_MS; return null; }
  try {
    const w = new Worker(new URL("./imageWorker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<CoverReply>) => {
      const reply = e.data;
      const p = pending.get(reply.id);
      if (!p) {
        // 迟到的回音（主线程已超时判负）：位图已转移过来，记得关掉别漏
        if (reply.bitmap) { try { reply.bitmap.close(); } catch { /* ignore */ } }
        return;
      }
      pending.delete(reply.id);
      window.clearTimeout(p.timer);
      inFlight = Math.max(0, inFlight - 1);
      if (reply.ok) {
        if (reply.cached) bumpStat("__jmCoverHits");
        if (p.warm) bumpStat("__jmCoverWarm");
        if (p.host) hostCorsFails.delete(p.host);
      } else if (p.host && reply.failKind === "cors") {
        // 只有「疑似跨域拒绝」才累计拉黑证据：HTTP 错误/超时/解码失败多半是网络状态，
        // 以前任何失败都一次拉黑整个图床，慢网下一张超时就能把整批封面打回 <img>。
        const n = (hostCorsFails.get(p.host) || 0) + 1;
        hostCorsFails.set(p.host, n);
        if (n >= CORS_FAIL_BLOCK_AFTER) blockedHosts.add(p.host);
      }
      p.resolve(reply.ok ? reply : null);
      pump();
    };
    w.onerror = () => dispose("worker onerror");
    w.onmessageerror = () => dispose("worker onmessageerror");
    worker = w;
    return w;
  } catch (err) {
    worker = null;
    workerDeadUntil = Date.now() + WORKER_COOLDOWN_MS;
    if (typeof console !== "undefined") console.log("[jmd] 封面 Worker 建不起来，走 <img>：" + String(err).slice(0, 80));
    return null;
  }
}

/** 投递：先清空紧急队列，再轮到预热队列 */
function pump(): void {
  const w = ensureWorker();
  if (!w) return;
  while (inFlight < coverConcurrency()) {
    const task = urgent.shift() || idle.shift();
    if (!task) return;
    inFlight += 1;
    const id = ++seq;
    const host = hostOf(task.url);
    const timer = window.setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      inFlight = Math.max(0, inFlight - 1);
      p.resolve(null);
      pump();
    }, JOB_TIMEOUT_MS);
    pending.set(id, { id, host, warm: task.warm, resolve: task.resolve, timer });
    bumpStat("__jmCoverJobs");
    try {
      (w as Worker).postMessage({ id, url: task.url, width: task.width, height: task.height, warm: task.warm } satisfies CoverJob);
    } catch {
      pending.delete(id);
      window.clearTimeout(timer);
      inFlight = Math.max(0, inFlight - 1);
      task.resolve(null);
    }
  }
}

function enqueue(task: Omit<Task, "resolve">): Promise<CoverReply | null> {
  const w = ensureWorker();
  if (!w) return Promise.resolve(null);
  const host = hostOf(task.url);
  if (host && blockedHosts.has(host)) return Promise.resolve(null);
  return new Promise((resolve) => {
    // 预热去重 + 上限：已在队列/在途的同 URL 直接兑现失败（调用方会退回 <img> 预取）；
    // idle 超上限时丢最旧未派发预热，快速翻列表时旧预热不无限积留（2026-12-12 审查）
    if (task.warm) {
      if (warmInFlight.has(task.url)) { resolve(null); return; }
      warmInFlight.add(task.url);
      while (idle.length >= IDLE_QUEUE_MAX) {
        const dropped = idle.shift();
        if (!dropped) break;
        warmInFlight.delete(dropped.url);
        dropped.resolve(null);
      }
    }
    const wrapped = (reply: CoverReply | null) => {
      if (task.warm) warmInFlight.delete(task.url);
      resolve(reply);
    };
    (task.warm ? idle : urgent).push({ ...task, resolve: wrapped });
    pump();
  });
}

/** 目标宽度/高度的统一算法（CSS px × dpr，封顶） */
function targetPx(cssPx: number): number {
  const dpr = Math.min(2, Math.max(1, typeof devicePixelRatio === "number" ? devicePixelRatio : 1));
  return Math.min(MAX_TARGET_PX, Math.max(1, Math.round(cssPx * dpr)));
}

/**
 * 请求一张「按目标显示盒降采样后」的封面位图（命中本地缓存时 0 网络）。
 * 返回 `null` 表示这条路不可用（内核不支持 / 图床不给 CORS / 超时），调用方改用 `<img>`。
 * 拿到的 ImageBitmap **用完必须 close()**。
 */
export function decodeCover(url: string, boxW: number, boxH: number): Promise<ImageBitmap | null> {
  // blob:/data: 也走这条路：离线缓存的封面就是 blob URL，虽然省不了网络，
  // 但「解到显示尺寸 + 不在主线程解码」这两条照样成立。
  if (!url || !/^(https?|blob|data):/i.test(url)) return Promise.resolve(null);
  return enqueue({ url, width: targetPx(boxW), height: targetPx(boxH), warm: false })
    .then((reply) => (reply && reply.bitmap ? reply.bitmap : null));
}

/**
 * 预热：只把封面字节取回来**落进持久缓存**，不解码、不回传位图。
 * 列表翻页/预取用 —— 真正滚到那张时就是缓存命中，0 网络。
 * 返回是否成功（false = 这条路不通，调用方可以退回 `<img>` 预取）。
 */
export function warmCover(url: string, boxW = 120, boxH = 160): Promise<boolean> {
  if (!url || !/^(https?|blob|data):/i.test(url)) return Promise.resolve(false);
  return enqueue({ url, width: targetPx(boxW), height: targetPx(boxH), warm: true })
    .then((reply) => !!reply);
}

/**
 * 把位图按 `object-fit: cover` 的语义画进 canvas（居中裁切，绝不拉变形）。
 * 与 `<img class="thumb">` 的观感逐像素一致 —— 只是像素来源是 worker 解出来的小图。
 */
export function drawCover(canvas: HTMLCanvasElement, bmp: ImageBitmap): void {
  const cw = canvas.width;
  const ch = canvas.height;
  if (!cw || !ch || !bmp.width || !bmp.height) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scale = Math.max(cw / bmp.width, ch / bmp.height);
  const sw = cw / scale;
  const sh = ch / scale;
  const sx = (bmp.width - sw) / 2;
  const sy = (bmp.height - sh) / 2;
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, cw, ch);
}

/** 卸载时收工（避免残留线程） */
export function shutdownCoverWorker(): void {
  if (worker) dispose("主动关闭");
  worker = undefined;
  workerDeadUntil = 0;
  warmInFlight.clear();
}
