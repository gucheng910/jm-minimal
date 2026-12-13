/**
 * 切块重排 / 去条纹的 Worker 入口。
 *
 * 为什么要有它：这两件事都是**纯像素计算**，而它们原来跑在 WebView 主线程上 ——
 * 切块重排实测 ~9ms/页，接缝修复最坏 191ms/页，长章节连续翻页时正好和滚动、React 渲染
 * 抢同一个线程。搬到 Worker 之后主线程只做一次 `drawImage` 贴图。
 *
 * 协议（一条请求一条回复，双程都不复用画布）：
 *   主线程 → Worker：{ id, bitmap, w, h, parts, repair, threshold }
 *   Worker → 主线程：{ id, ok, fixed, bands, bitmap?, error? }
 *
 * 用 `transferToImageBitmap()` 把结果**转移**回去（零拷贝，所有权归还主线程）：
 * 这样 Worker 里不留任何画布，也就不存在"页面卸载了但 Worker 还攥着一张 8MB 位图"的泄漏
 * —— 内存边界完全由主线程的 DOM（窗口化后的那几页）决定。
 *
 * 注意：这里**不能** import core/scramble.ts（它带 isLowFx / bus 事件 / localStorage）。
 * 只依赖纯内核 core/seamPixels.ts。
 */
import { ctx2d, drawSlices, SEAM_VISIBLE_SCORE, smoothSeams } from "./seamPixels";
import type { SeamFixInfo } from "./seamPixels";
import { fetchBlobWithTimeout } from "./fetchTimeout";
import { BlobCache } from "./blobCache";

/** 去条纹的像素上限（32MP）：超大长条页（合法形态）整帧回读要数百 MB，超限只重排不修复 */
const REPAIR_MAX_PIXELS = 32_000_000;
/** 融合取字节的预算：必须小于主线程的 12s 总判负（fetch+blob 全程计入），留解码余量 */
const FUSED_FETCH_TIMEOUT_MS = 9000;
/**
 * 融合原始字节的内存缓存（16MB ≈ 130 页，实测一页 119,908 B）。
 *
 * 窗口化渲染会把滚出窗口的页卸载，回翻时重新挂载 → 旧实现重新 fetch 一次。
 * 图床给的是 `public, max-age=315360000`，HTTP 缓存多数时候能兜住，但 WebView 磁盘缓存
 * 会被系统清、切源后缓存键也全变；而「刚看过的那几页」是最不该再等一次网络的。
 * 命中的另一好处：去条纹第二遍（repair=true）也要重新取同一份字节 —— 现在零网络。
 */
const FUSED_BLOB_CACHE_BYTES = 16 * 1024 * 1024;
const fusedBlobs = new BlobCache(FUSED_BLOB_CACHE_BYTES);

export interface ScrambleJob {
  id: number;
  bitmap: ImageBitmap;
  w: number;
  h: number;
  parts: number;
  /** 是否在这一趟里连去条纹一起做（进视口后的第二遍会带它） */
  repair: boolean;
  threshold?: number;
}

/** 融合任务：Worker 直取字节→解码→重排（可选顺带修复）一趟完成，不经主线程的 <img> 解码 */
export interface FusedJob {
  id: number;
  url: string;
  parts: number;
  repair: boolean;
  threshold?: number;
}

export type ScrambleWorkerJob = ScrambleJob | FusedJob;

export interface ScrambleReply {
  id: number;
  ok: boolean;
  /** 融合任务失败分类：cors=拿不到跨域响应（主线程按 host 拉黑回落）；http=响应到了但状态不 OK（不拉黑） */
  errorKind?: "cors" | "http" | "other";
  /** 实际保留的修复遍数 */
  fixed: number;
  /** 每条边界的修复细节（主线程照原样打日志） */
  bands: SeamFixInfo[];
  bitmap?: ImageBitmap;
  error?: string;
}

/** 不引 WebWorker 的 lib（会和 DOM lib 的全局声明打架），只声明用到的那两个成员 */
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ScrambleJob>) => void) | null;
  postMessage: (msg: ScrambleReply, transfer?: Transferable[]) => void;
};

function isFusedJob(j: ScrambleWorkerJob): j is FusedJob {
  return "url" in j && !!(j as FusedJob).url;
}

scope.onmessage = (e: MessageEvent<ScrambleWorkerJob>) => {
  const job = e.data;
  // 融合任务全程异步（fetch 在途时本线程继续处理下一条消息），与同步的像素任务互不阻塞
  if (isFusedJob(job)) { void handleFused(job); return; }
  let bitmap = job.bitmap;
  try {
    const canvas = new OffscreenCanvas(job.w, job.h);
    const ctx = ctx2d(canvas);
    if (!ctx) throw new Error("OffscreenCanvas 没有 2d 上下文");
    drawSlices(ctx, bitmap, job.w, job.h, job.parts);
    // 原图位图用完即放（不 close 会等到 GC，一张 1200×1800 就是 8.6MB）
    try { bitmap.close(); } catch { /* ignore */ }
    bitmap = undefined as unknown as ImageBitmap;

    const bands: SeamFixInfo[] = [];
    let fixed = 0;
    if (job.repair && job.parts >= 2 && job.w * job.h <= REPAIR_MAX_PIXELS) {
      fixed = smoothSeams(canvas, job.parts, job.threshold ?? SEAM_VISIBLE_SCORE, (info) => { bands.push(info); });
    }
    const out = canvas.transferToImageBitmap();
    scope.postMessage({ id: job.id, ok: true, fixed, bands, bitmap: out }, [out]);
  } catch (err) {
    try { bitmap?.close?.(); } catch { /* ignore */ }
    scope.postMessage({ id: job.id, ok: false, fixed: 0, bands: [], error: String((err as { message?: string })?.message || err) });
  }
};

/**
 * 融合任务：本线程 fetch 直取字节 → createImageBitmap 解码 → drawSlices 重排
 *（repair 时顺带 smoothSeams）→ transferToImageBitmap 回传。
 * 主线程老路是「<img> 先解码一遍乱码图、再把位图送进来重排」——每页解码两次；
 * 融合后只有这一遍解码，首帧即成品图（借鉴 Hentai-Park 的原生重组管线，本项目在 WebView 内的等价形态）。
 */
async function handleFused(job: FusedJob): Promise<void> {
  const { id } = job;
  try {
    // 先查内存缓存：回翻 / 二遍修复同一页时不再走网络（字节只有 ~117KB，留着很便宜）
    let blob = fusedBlobs.get(job.url);
    if (!blob) {
      // 正文连同响应头一起计入预算（原先 res.blob() 无超时，涓流时 Worker 永不回音）
      const res = await fetchBlobWithTimeout(job.url, { credentials: "omit", mode: "cors" }, FUSED_FETCH_TIMEOUT_MS);
      if (!res.ok) {
        scope.postMessage({ id, ok: false, fixed: 0, bands: [], errorKind: "http", error: "http " + res.status });
        return;
      }
      blob = res.blob;
      fusedBlobs.set(job.url, blob);
    }
    const bmp = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = ctx2d(canvas);
    if (!ctx) {
      try { bmp.close(); } catch { /* ignore */ }
      throw new Error("OffscreenCanvas 没有 2d 上下文");
    }
    drawSlices(ctx, bmp, bmp.width, bmp.height, job.parts);
    const bmpPixels = bmp.width * bmp.height;
    try { bmp.close(); } catch { /* ignore */ }
    const bands: SeamFixInfo[] = [];
    let fixed = 0;
    if (job.repair && job.parts >= 2 && bmpPixels <= REPAIR_MAX_PIXELS) {
      fixed = smoothSeams(canvas, job.parts, job.threshold ?? SEAM_VISIBLE_SCORE, (info) => { bands.push(info); });
    }
    const out = canvas.transferToImageBitmap();
    scope.postMessage({ id, ok: true, fixed, bands, bitmap: out }, [out]);
  } catch (err) {
    // fetch 的 TypeError 同时涵盖 CORS 拒绝与网络层失败——对调用方都按「融合这条路走不通」回落处理。
    const kind = err instanceof TypeError ? "cors" : "other";
    scope.postMessage({ id, ok: false, fixed: 0, bands: [], errorKind: kind, error: String((err as { message?: string })?.message || err) });
  }
}
