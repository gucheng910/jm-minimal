import { fetchWithTimeout } from "./fetchTimeout";

export interface SpeedSample {
  label: string;
  url: string;
  ms: number;
  ok: boolean;
  /** 线路样本专用：该线路即官方 /setting 声明的大陆专属线路（is_cn=1 且 cn_base_url 指向它） */
  cn?: boolean;
  /** 调用方自定义标记（图源测速里放源 key），用于把样本精确映射回业务对象 */
  tag?: string;
}

export interface SpeedItem {
  label: string;
  url: string;
  noCors?: boolean;
  tag?: string;
}

export async function measureUrl(label: string, url: string, timeoutMs = 6000, noCors = false, tag?: string): Promise<SpeedSample> {
  const start = performance.now();
  try {
    const resp = await fetchWithTimeout(url, { cache: "no-store", mode: noCors ? "no-cors" : "cors" }, timeoutMs);
    const ms = Math.round(performance.now() - start);
    return { label, url, ms, ok: noCors ? true : resp.ok, tag };
  } catch {
    const ms = Math.round(performance.now() - start);
    return { label, url, ms, ok: false, tag };
  }
}


/**
 * 用 <img> 真实加载一张图来测速。
 * 为什么不复用 measureUrl(noCors: true)：no-cors 的响应是 opaque，**HTTP 403/404 也算 resolve**，
 * 于是"能连上但根本不给图"的图床会被误判为可用（2026-09-11 小米 4W 上封面全白就是这个原因：
 * 自动选优选中的图床对 logo 返回 403 被当成 ok，换到真实封面就全挂）。
 * <img> 的 onerror 在 HTTP 错误码时也会触发，能真正区分"能不能拿到图"。
 */
export function measureImage(label: string, url: string, timeoutMs = 6000, tag?: string): Promise<SpeedSample> {
  const start = performance.now();
  return new Promise<SpeedSample>((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      // 超时后顺手掐掉下载：只摘回调不算完，图片请求还在耗带宽。
      // ⚠️ 不能写 `img.src = ""` —— 空串会解析成文档地址，反而多发一次页面请求。
      img.removeAttribute("src");
      resolve({ label, url, ms: Math.round(performance.now() - start), ok, tag });
    };
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = url;
  });
}

/** 同 measureAll，但用 <img> 真实解码（用于图床测速） */
export async function measureImages(items: SpeedItem[], timeoutMs = 6000): Promise<SpeedSample[]> {
  const out = await Promise.all(items.map((x) => measureImage(x.label, x.url, timeoutMs, x.tag)));
  return out.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
}
export async function measureAll(items: SpeedItem[], concurrency = 4): Promise<SpeedSample[]> {
  const out: SpeedSample[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const samples = await Promise.all(batch.map((x) => measureUrl(x.label, x.url, 6000, x.noCors, x.tag)));
    out.push(...samples);
  }
  return out.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
}

/**
 * 挑"该切到哪个源"：**只按能不能真出图 + 快不快**，但官方图源优先于 express（tag = "0"）。
 *
 * 两条踩过的坑，都写进这个函数里，避免调用方各写一遍再走回去：
 *  1) 不能信数组顺序找"第一个 ok"：measureAll/measureImages 虽然排过序，但那是实现细节，
 *     一旦有人改了排序或传进来没排序的样本，就会静默切到错的源。
 *  2) 不能只挑最快：express（快速通道）对封面/logo 常返 200，正文 photos 却被 CDN 重置
 *     （2026-09-11 小米 4W 实测），按最快挑必然选它 → 封面正常、整本正文全黑。
 *     所以有任何一个官方源可用时就不用 express，express 只在官方源全挂时兜底。
 *
 * 另外：调用方不要把结果再按 host 反查回 key（host 可能带尾斜杠/彼此重复/互为子串），
 * 直接把 key 放进 SpeedItem.tag，这里返回的样本自带 tag。
 */
export function pickFastestSource(samples: SpeedSample[], expressTag = "0"): SpeedSample | null {
  const ok = samples.filter((s) => s.ok);
  if (ok.length === 0) return null;
  const official = ok.filter((s) => String(s.tag ?? "") !== String(expressTag));
  const pool = official.length > 0 ? official : ok;
  return pool.reduce((best, s) => (s.ms < best.ms ? s : best), pool[0]);
}

/**
 * 图源测速的**统一入口**：先 Range 验真图（几百字节出结论），
 * 只有判断不了（图床不给 CORS 头，拿不到状态/字节）才回落整图 `<img>` 解码。
 *
 * 为什么要统一：启动选优（`api.measureShuntHosts`）与阅读器内「更快的源」原来是两套口径 ——
 * 前者 Range（到首字节的耗时），后者整图解码（总耗时）。弱网下整图 6s 常常**全部超时**，
 * 于是同一个源"启动时测得出来、进了阅读器却全失败"，最后只能弹一句「所有图源均测速失败」。
 * `api.measureShuntHosts` 里那段 Range→img 的写法就是这里的策略，这里抽成公共函数给阅读器用。
 *
 * ⚠️ 口径提醒：Range 样本的 ms 是 TTFB，回落样本是整图总耗时，两者不可直接比大小
 * （见 `measureImageByRange` 的说明）。回落的源本来就多半有问题，把它算作劣势可以接受。
 */
export async function measureImagesSmart(items: SpeedItem[], rangeMs = 4000, imgMs = 6000): Promise<SpeedSample[]> {
  const out = await Promise.all(items.map(async (x) => {
    const ranged = await measureImageByRange(x.label, x.url, rangeMs, x.tag).catch(() => null);
    return ranged ?? measureImage(x.label, x.url, imgMs, x.tag);
  }));
  return out.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
}

/**
 * 挑线路（与挑图源的 pickFastestSource 分开）：官方 /setting 会声明大陆专属线路
 *（is_cn=1 时 cn_base_url 指向的那条；借鉴 Hentai-Park 选路排序里的大陆优先）。
 * 大陆网络下被官方点名的线路通常有专门回源，比探针快几十毫秒的海外线路在真实
 * 流量下更稳，所以 cn 池非空就优先于纯延迟；池为空时按延迟选（非大陆网络
 * is_cn 不是 1、样本 cn 全空，自然退化为纯延迟选，无副作用）。
 */
export function pickBestLine(samples: SpeedSample[]): SpeedSample | null {
  const ok = samples.filter((s) => s.ok);
  if (ok.length === 0) return null;
  const cn = ok.filter((s) => s.cn);
  const pool = cn.length > 0 ? cn : ok;
  return pool.reduce((best, s) => (s.ms < best.ms ? s : best), pool[0]);
}

/** 响应首字节是否像图片（JPEG/PNG/GIF/WEBP 魔数），Range 探针据此判定真能出图 */
function looksLikeImage(b: Uint8Array): boolean {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return true;
  return false;
}

/**
 * Range 探针：只拉一小段字节判定「图床真能出图 + 速度」，代替整图 <img> 解码测速。
 *（借鉴 Hentai-Park：对每个图源发 Range: bytes=0-1023 验真图，几百字节成结论，
 * 不必为测速把整张正文图下回来。）判定：状态 2xx 且首字节像图片；HTTP 错误状态
 *（403/404）是「判过了出不了图」返回 ok:false，不回落。
 * 返回 null = 判断不了（fetch 类型错误，多半图床不给 CORS 头，拿不到状态/字节）——
 * 调用方对 null 回落到 <img> 全量加载测速（measureImage），与改造前行为一致。
 * ms 是到首字节的耗时（TTFB），与全量下载耗时不是同一口径，所以同一批样本内
 * 只能互相比较（measureShuntHosts 整批都走这一路时才成立，混入回落样本时排序
 * 会把回落样本的整图耗时当成劣势——能接受：它本来就是被迫的备选）。
 */
export async function measureImageByRange(label: string, url: string, timeoutMs = 6000, tag?: string): Promise<SpeedSample | null> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (ctrl) timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fetching = fetch(url, {
      cache: "no-store", credentials: "omit", mode: "cors",
      headers: { Range: "bytes=0-2047" },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const resp = ctrl
      ? await fetching
      : await Promise.race([
          fetching,
          new Promise<Response>((_, reject) => { timer = setTimeout(() => reject(new Error("range-probe timeout")), timeoutMs); }),
        ]);
    if (!resp.ok) return { label, url, ms: elapsed(), ok: false, tag };
    let first: Uint8Array;
    const reader = resp.body && typeof resp.body.getReader === "function" ? resp.body.getReader() : null;
    if (reader) {
      // 首块可能被拆得 <12B（WEBP 魔数要 12 字节）：读满 12B 或 EOF 再判，
      // 只看第一块会把好图床误杀。最多读 5 次，避免异常流里空块导致死循环。
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let i = 0; i < 5 && total < 12; i++) {
        const { value, done } = await reader.read();
        if (done || !value || !value.byteLength) break;
        chunks.push(value);
        total += value.byteLength;
      }
      try { void reader.cancel(); } catch { /* 忽略取消失败 */ }
      if (total === 0) return { label, url, ms: elapsed(), ok: false, tag };
      first = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { first.set(c, off); off += c.byteLength; }
    } else {
      first = new Uint8Array(await resp.arrayBuffer()).slice(0, 2048);
    }
    return { label, url, ms: elapsed(), ok: looksLikeImage(first), tag };
  } catch (e) {
    // CORS/类型错误拿不到任何判定依据 → 交回调用方走 <img>；超时/中止是判过的失败
    if (e instanceof TypeError) return null;
    return { label, url, ms: elapsed(), ok: false, tag };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
