/**
 * 封面图「取字节（带持久缓存）+ 解码 + 降采样」的 Worker 入口。
 *
 * 为什么要它：列表卡片的封面是 `<img>` 直接解码的 —— 一张 600×800 的 3:4 封面，
 * 在列表里只占 56×72（网格里 183×244 上下），**解码出来 48 万像素只用了 4 千个**。
 * 十几个卡片的解码全压在主线程上，就是首页/搜索结果首屏"图一张张蹦出来时滚不动"的原因。
 * 这里把三件事搬出主线程：`fetch` 字节 → `createImageBitmap(blob, { resizeWidth })` 边解码边缩放
 * → 直接把缩小后的 ImageBitmap 转移回主线程。
 *
 * **持久缓存**（core/coverCache）：首屏下载过的封面字节落在 IndexedDB 里，
 * 下次进列表（甚至下次启动）直接读盘 + 解码，**0 次网络请求** —— 这是"封面秒出"的关键；
 * 缓存读写都发生在这个 Worker 里，主线程不碰字节。缓存键就是完整 URL（封面地址带 `?t=<update_at>`，
 * 参数一变 URL 就变，天然失效）。
 *
 * 协议：
 *   主线程 → Worker：{ id, url, width, height, warm? }
 *     · `width` / `height` 是**目标显示盒**（CSS px × dpr，已由主线程算好并封顶）；
 *     · 只给宽度就按比例缩放（保真长宽比），`height` 仅用于日志/兜底；
 *     · `warm: true` = 只把字节取回来落盘（滚动预取用），**不解码、不回传位图**。
 *   Worker → 主线程：{ id, ok, bitmap?, w?, h?, cached?, error? }
 *     · `cached: true` 表示这一张来自本地缓存（0 网络）。
 *
 * ⚠️ 只有 **CORS 可用**的图床才走这条路（`fetch` 需要 ACAO；`<img>` 不需要）。
 * 调用方拿到 `ok:false` 就把该图床拉黑并退回 `<img>`，见 core/imageOffload.ts。
 */
import { coverDelete, coverGet, coverPut } from "./coverCache";
import { fetchBlobWithTimeout } from "./fetchTimeout";

export interface CoverJob {
  id: number;
  url: string;
  /** 目标宽度（设备像素） */
  width: number;
  /** 目标高度（设备像素，仅兜底：宽度已经决定了缩放比） */
  height: number;
  /** 只预热（取字节落盘），不返回位图 */
  warm?: boolean;
}

export interface CoverReply {
  id: number;
  ok: boolean;
  bitmap?: ImageBitmap;
  /** 解码后的实际尺寸（主线程算 cover 裁切用；也可以直接用 bitmap.width/height） */
  w?: number;
  h?: number;
  /** 是否命中了本地缓存（诊断/测试用：证明这次没走网络） */
  cached?: boolean;
  /** 失败分类：只有 cors 才该让主线程累计拉黑该图床（http/超时/解码多半只是网络状态） */
  failKind?: "cors" | "http" | "decode" | "timeout" | "other";
  error?: string;
}

/** 不引 WebWorker 的 lib（会和 DOM lib 的全局声明打架），只声明用到的那两个成员 */
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<CoverJob>) => void) | null;
  postMessage: (msg: CoverReply, transfer?: Transferable[]) => void;
};

/** 单张封面允许解出来的最大边（防止传进来一个离谱的目标尺寸把内存吃穿） */
const MAX_SIDE = 1600;

function targetWidth(w: number): number {
  return Math.max(1, Math.min(MAX_SIDE, Math.round(w || 1)));
}

/** 单张封面取字节的超时：主线程侧 10s 判负后这里还在跑的任务靠它收尾，不让它无限占着在途名额；
 * 比主线程略短，好让失败回音赶在判负前到达（解码时间另算） */
const FETCH_TIMEOUT_MS = 9000;

/** 魔数嗅探：图床回 200 但正文是 HTML 错误页/截断体时，靠它在落盘前拦下坏体 */
async function sniffImage(blob: Blob): Promise<boolean> {
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
    if (head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return true;
    if (head.length >= 4 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return true;
    if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return true;
    return false;
  } catch { return false; }
}

/**
 * 取字节：先本地缓存，miss 再网络。**网络字节不在这里落盘**（2026-12-12 审查）：
 * 原来先 coverPut 再解码，200 坏体会被钉死在缓存里无限循环失败；
 * 现在调用方在嗅探/解码成功后再 put，缓存命中解码失败则删键自愈（见 onmessage）。
 */
async function bytesOf(url: string): Promise<{ blob: Blob; cached: boolean }> {
  const hit = await coverGet(url);
  if (hit && hit.size > 0) return { blob: hit, cached: true };
  // 预算覆盖响应头 + 正文读取（fetchBlobWithTimeout），涓流不再无限占在途名额
  const res = await fetchBlobWithTimeout(url, { credentials: "omit", mode: "cors" }, FETCH_TIMEOUT_MS);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return { blob: res.blob, cached: false };
}

scope.onmessage = (e: MessageEvent<CoverJob>) => {
  const job = e.data;
  void (async () => {
    let stage: "fetch" | "decode" = "fetch";
    try {
      const { blob, cached } = await bytesOf(job.url);
      stage = "decode";
      if (job.warm) {
        /**
         * 预热只有"落盘"这一步，没有解码兜底 —— 所以必须先用魔数确认是真图，
         * 否则图床回的 200 HTML 错误页会被当成封面永久缓存。
         * （解码路径不嗅探：以 createImageBitmap 的成败为准，避免把 AVIF/BMP 之类
         *  未列进魔数表的合法格式误判成坏体。）
         */
        if (!(await sniffImage(blob))) throw new Error("not an image body");
        // 只缓存 http(s)：blob:/data: 的键（URL）在下次启动就失效了，存进去只是垃圾
        if (!cached && /^https?:/i.test(job.url)) void coverPut(job.url, blob);
        scope.postMessage({ id: job.id, ok: true, cached });
        return;
      }
      // 只给 resizeWidth：高度按原比例自动算，主线程再做 object-fit: cover 的裁切，
      // 这样既不会拉变形，也和 `<img>` 的观感完全一致
      const bitmap = await createImageBitmap(blob, { resizeWidth: targetWidth(job.width), resizeQuality: "medium" });
      // 解码成功才落盘（坏体不进缓存）；缓存命中解码失败走 catch 删键自愈
      if (!cached && /^https?:/i.test(job.url)) void coverPut(job.url, blob);
      scope.postMessage({ id: job.id, ok: true, bitmap, cached, w: bitmap.width, h: bitmap.height }, [bitmap]);
    } catch (err) {
      // 缓存里的坏体：删掉它，下次重新下载，不再无限循环同一张坏图
      if (stage === "decode" && /^https?:/i.test(job.url)) void coverDelete(job.url);
      const ex = err as { name?: string; message?: string };
      const msg = String(ex?.message || err);
      // 分类给主线程的拉黑决策用：fetch 的 TypeError 同时覆盖 CORS 拒绝与网络失败，只能当"疑似 CORS"靠连击计数兜底；HTTP 状态码/超时中止/解码失败各归各的类。
      let failKind: NonNullable<CoverReply["failKind"]> = "other";
      if (msg.startsWith("HTTP ")) failKind = "http";
      else if (ex?.name === "AbortError") failKind = "timeout";
      else if (stage === "decode") failKind = "decode";
      else if (err instanceof TypeError) failKind = "cors";
      scope.postMessage({ id: job.id, ok: false, failKind, error: msg.slice(0, 120) });
    }
  })();
};
