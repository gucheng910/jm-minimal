/**
 * 把原始错误串转成给用户看的提示（从 `App.tsx` 抽出来：它需要单测）。
 *
 * ── 两个真实踩过的坑（2026-10-22，用户"登录总显示网络连接失败"）──────────
 * 1. **正则写成了字符类**：原来是 `/[network]|[timeout]|…/i` ——
 *    方括号是**字符类**，`[network]` 匹配的是"n/e/t/w/o/r/k 里任意一个字母"。
 *    于是 `api error code=401` 里有个 `r`、`o`、`e` → 被判成"网络错误"，
 *    界面统一显示「网络连接失败 · 请配 DNS」。用户按这个提示去折腾 DNS，而真正的原因是密码错。
 *    正确写法是把客户端的标记当**字面量**：`\[network\]`。
 * 2. **业务错误该显示服务端文案**：服务端返回 `api error code=401：无效的用户名和/或密码!` 时，
 *    界面不该再顶着 `api error code=401：` 这个前缀 —— 用户只需要看到后半句。
 */
import { DNS_HINT } from "./platform";

/** 客户端给错误打的标记（见 core/api.ts 的 markError） */
const NET_MARKERS = /\[network\]|\[timeout\]/i;
/** 各浏览器/内核的网络层错误原文 */
const NET_PHRASES = /failed to fetch|load failed|networkerror|network error|net::err_|fetch failed|the internet connection appears to be offline/i;
/**
 * `api error code=401：无效的用户名和/或密码!` → 取出冒号后的服务端文案。
 * 允许 `Error: ` / `TypeError: ` 前缀：调用方常常直接 `String(err)` 传进来。
 */
const BUSINESS_WITH_TEXT = /^(?:[A-Za-z]*Error:\s*)?api error code=\d+\s*[：:]\s*(.+)$/s;

export function friendlyError(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const biz = s.match(BUSINESS_WITH_TEXT);
  if (biz) {
    const text = biz[1].trim();
    if (text) return text; // 有服务端文案：直接展示（"无效的用户名和/或密码!"）
  }
  if (NET_MARKERS.test(s) || NET_PHRASES.test(s)) {
    return "网络连接失败 · " + DNS_HINT;
  }
  return s;
}
