/**
 * 从 `jwttoken` 里读出过期时间（只在本地做判断，**不验签**）。
 *
 * 为什么需要：服务端会话过期后，App 之前的表现是「界面显示已登录、收藏/评论/购买全部 401」。
 * 有了 exp 才能提前知道会话已死：能自动续期的（记住账号）直接静默重登，
 * 不能续期的立刻把「请重新登录」摆到用户面前，而不是等第一次写操作失败。
 *
 * 防御：token 可能不是 JWT（服务端换实现）、也可能缺 exp —— 一律返回 null，
 * 调用方据此「未知」处理（不把它当成已过期，行为与没有这个模块时一致）。
 */

/** base64url → 原始字符串（atob 不存在或串坏掉时抛，由调用方兜住） */
function decodeBase64Url(input: string): string {
  if (typeof atob !== "function") throw new Error("atob unavailable");
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  return atob(b64 + pad);
}

/** JWT 的 exp（毫秒）；不是 JWT / 没有 exp / 解析失败 → null */
export function jwtExpiryMs(token: string): number | null {
  try {
    const parts = String(token || "").trim().split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const payload = JSON.parse(decodeBase64Url(parts[1])) as { exp?: unknown };
    const exp = Number(payload && payload.exp);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return Math.round(exp * 1000);
  } catch {
    return null;
  }
}

/**
 * token 是否已经过期。
 *
 * `skewMs` 默认提前 60 秒判定：网络/时钟抖动下，卡在边界上的请求会先 401 再重登，
 * 多一次无谓往返；提前一分钟把它当过期更顺。
 * **未知（拿不到 exp）一律返回 false** —— 宁可走 401 的兜底路径，也不要误判把用户踢下线。
 */
export function isTokenExpired(token: string, now = Date.now(), skewMs = 60_000): boolean {
  const exp = jwtExpiryMs(token);
  if (exp === null) return false;
  return now + Math.max(0, skewMs) >= exp;
}