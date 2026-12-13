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
  // jm 拒绝失效凭据时会回 403 空体，客户端只能抛技术串；给用户一句人话
  if (/api parse failed:.*\bstatus=403\b/i.test(s)) {
    return "服务端拒绝了这次请求（403）：可能是登录状态失效或线路被风控，换条线路或重新登录后再试。";
  }
  if (NET_MARKERS.test(s) || NET_PHRASES.test(s)) {
    return "网络连接失败 · " + DNS_HINT;
  }
  return s;
}

/**
 * 登录被服务端明确拒绝时，给用户的**补充说明**（不替换服务端原文）。
 *
 * 背景（2026-12-13 真机）：用户以为「登不上 = 接口/网络变了」，实际上服务端回的是
 * 401「无效的用户名和/或密码!」，接口本身完好（换版本号 / 换线路 / 空字段的探针都能区分）。
 * 这里把「不是网络问题、下一步核对什么」讲清楚，避免再去折腾 DNS / 换线。
 * 只有确实指向凭据的文案才给提示；限流 / 维护 / 网络错误一律返回空串。
 */
export function loginFailureHint(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const hit = LOGIN_STATE_HINTS.find((x) => x.re.test(s));
  return hit ? hit.hint : "";
}

/**
 * 服务端登录拒绝的几类状态 → 给用户的下一步。**顺序有意义**：
 * 先匹配具体状态（未验证/限流/封禁/维护），最后才是泛化的凭据错。
 * 为什么要分类：服务端对「账号还要验证」「请求太频繁」「被封禁」都会回 401，
 * 如果一律显示「密码错」，用户会一直改密码（2026-12-13 用户提问：该账号需要进行验证时能看懂吗）。
 */
const LOGIN_STATE_HINTS: { re: RegExp; hint: string }[] = [
  {
    // 必须带「邮箱/信箱/邮件」语境：不能把「人机验证」「验证码错误」也导到补邮箱验证码；
    // 「未验证 / 尚未完成」单独成立（常见文案就是「账号未验证」）；
    re: /(信箱|邮箱|郵箱|邮件|郵件|email).{0,12}(驗證|验证)|(驗證|验证).{0,12}(信箱|邮箱|郵箱|邮件|郵件|email)|未验证|未驗證|激活|開通|开通|尚未完成/i,
    hint: "这个账号还需要完成邮箱验证才能登录：点下面「去填邮箱验证码」补验证就能开通（也可以先用浏览器登录 18comic.vip 试试）。"
  },
  {
    re: /维护|維護|升级|升級|maintenance|maintain/i,
    hint: "服务端正在维护/升级：过一会儿再试。"
  },
  {
    re: /频繁|頻繁|太快|稍后|稍候|too many|rate.?limit/i,
    hint: "请求太频繁了：等几分钟再试，别连续点登录。"
  },
  {
    re: /封禁|封号|封號|暂停|暫停|停用|禁用|banned|suspend/i,
    hint: "账号可能被限制或封禁：请到官网确认账号状态。"
  },
  {
    re: /api error code=401|无效的用户名|密码|invalid (?:password|username|credential)/i,
    hint: "服务端已明确拒绝这次登录（不是网络问题）：请核对用户名与密码；若确认无误，可先用浏览器登录 18comic.vip 验证账号，或用「去填邮箱验证码」补验证，或等 10 分钟后再试。"
  }
];
