/**
 * 带超时的 fetch。
 *
 * 优先用 AbortController（能真正取消请求）；老内核没有这个 API（WebView / Chromium < 66，
 * 例如小米 4W 的 Android 6 + WebView 57）时退化成 Promise.race——请求不会被取消，但流程不会卡死。
 *
 * 为什么必须兜底（2026-09-11 实测）：没有它时老设备整机起不来，
 * 界面上只留一句「无法取得线路表: ReferenceError: AbortController is not defined」。
 * 注意：AbortController 属于 Web API，@vitejs/plugin-legacy 的 core-js polyfill 不覆盖它。
 *
 * ⏱ 超时必须覆盖到**正文读完**为止（2026-12-12 全量审查修正）：原实现在 fetch()
 * resolve（拿到响应头）时就清掉定时器，随后 `resp.text()`/`resp.blob()` 在涓流
 * 图床上可以无限挂死——头都到了、身子永远下不完，整个请求既不重试也不换线。
 * 所以读正文的调用方应改用 fetchTextWithTimeout / fetchBlobWithTimeout；
 * fetchWithTimeout 只留给不需要正文的调用（HEAD 判活、只看状态码的探针）。
 */

/** 老内核 race 超时用的错误：带 jmKind="timeout" 标记，与 api.ts 的 kindOf 对接 */
export function timeoutError(timeoutMs: number): Error & { jmKind?: string } {
  const err = new Error("timeout " + timeoutMs + "ms") as Error & { jmKind?: string };
  err.jmKind = "timeout";
  return err;
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<Response> {
  if (typeof AbortController !== "undefined") {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(input, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(input, init),
      new Promise<Response>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * fetch + 读完正文（text），同一份预算覆盖响应头与正文两段；超时抛 AbortError（AbortController 路径）或带 jmKind 的 timeout Error（race 路径）。
 *
 * `headers` 是给上层做 **ETag / If-None-Match（304）** 用的（core/net 的缓存层）：
 * 可选字段 —— 老内核 / 测试里 mock 的 fetch 返回对象没有 headers 也不会抛。
 */
export async function fetchTextWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<{ status: number; ok: boolean; text: string; headers?: Headers }> {
  if (typeof AbortController !== "undefined") {
    const ctrl = new AbortController();
    /**
     * 双保险：AbortSignal + 独立的 deadline Promise。
     * 原生 HTTP 通道（CapacitorHttp 会改写 fetch）未必实现 AbortSignal —— 只靠 abort 的话
     * 请求永远不落定，界面就是"一直转圈"。这里同时跑一个 deadline，保证到点一定抛超时。
     */
    let rejectDeadline: ((e: Error) => void) | null = null;
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const timer = setTimeout(() => {
      ctrl.abort();
      if (rejectDeadline) rejectDeadline(timeoutError(timeoutMs));
    }, timeoutMs);
    try {
      const out = await Promise.race([
        (async () => {
          const resp = await fetch(input, { ...init, signal: ctrl.signal });
          const text = await resp.text();
          return { resp, text };
        })(),
        deadline
      ]);
      return { status: out.resp.status, ok: out.resp.ok, text: out.text, headers: out.resp.headers };
    } finally {
      clearTimeout(timer);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const resp = await fetch(input, init);
        const text = await resp.text();
        return { status: resp.status, ok: resp.ok, text, headers: resp.headers };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** fetch + 读完正文（blob），语义同 fetchTextWithTimeout。Worker 里的图片字节读取走这里。 */
export async function fetchBlobWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<{ status: number; ok: boolean; blob: Blob }> {
  if (typeof AbortController !== "undefined") {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(input, { ...init, signal: ctrl.signal });
      const blob = await resp.blob();
      return { status: resp.status, ok: resp.ok, blob };
    } finally {
      clearTimeout(timer);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const resp = await fetch(input, init);
        const blob = await resp.blob();
        return { status: resp.status, ok: resp.ok, blob };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
