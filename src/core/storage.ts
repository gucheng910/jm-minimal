import { SESSION_TTL_MS, STORAGE_KEYS } from "./constants";
import { emit } from "./bus";
import { clearMemCache } from "./requestCache";
import type { MemberInfo } from "./types";

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/**
 * localStorage 的**唯一入口**：全部读写都从这里走。
 *
 * 为什么必须包一层：这些访问器是在**渲染期**被读的（`App.tsx` 的
 * `useState(() => sessionStore.apiUrl)` / `useState(() => sessionStore.memberInfo)`），
 * 而 `localStorage.getItem` 本身**会抛** —— 隐私模式、存储被企业策略禁用、
 * 配额超限、跨源隔离被收紧，任一条都会让一次读取变成"首次渲染抛异常"→
 * 整页落到 ErrorBoundary，用户看到的是白屏兜底而不是应用。
 *
 * 注意 `safeParse` 只包了 `JSON.parse`，**包不住 getItem 自己抛**（以前的漏洞就在这里）。
 * 包起来之后语义是"存储不可用 = 读到默认值 / 写入被丢弃"，界面照常显示。
 */
/**
 * LS 不可用时的**内存回落层**（2026-12-12 审查改）：原来写入失败直接丢弃，
 * 于是配额满/隐私模式下 saveAuth 照常报登录成功、token 却读不回来，UI 反复弹登录。
 * 现在写失败落到本模块内存表（本会话内有效，刷新即失效），getters 照常读得到值，
 * 登录流程在隐私模式下也能完整跑完一轮；同时保持「本层永不抛」的老契约
 * （渲染期读取路径依赖它，见 storage.test 的降级用例）。
 */
const memFallback = new Map<string, string>();
function readLS(key: string): string | null {
  /**
   * ⚠️ 内存层**优先**，不是"LS 优先、读不到再看内存"（2026-12-12 复审）。
   *
   * 写失败（配额满 / 隐私模式）时新值只落在 memFallback，而 LS 里**往往还留着上一次的旧值**
   * （jwttoken / account / memberInfo 都是常见键）。LS 优先的写法会让 getter 永远返回旧值：
   * UI 报"登录成功"、后续请求全带过期 token（401 → 重登 → 再写失败），本次会话内无法自愈，
   * 重启后又读到同一个旧值 —— 用户只会看到"登录了但一直失败"。
   * 内存层优先后语义变成"本会话内最后一次写入的值最高"：写成功时会 delete（见 writeLS），
   * 所以正常路径的行为与原来逐字一致，只有"写失败"那一步改由内存层兜住。
   */
  const mem = memFallback.get(key);
  if (mem !== undefined) return mem;
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLS(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); memFallback.delete(key); return true; }
  catch { memFallback.set(key, value); return false; }
}
function removeLS(key: string): void {
  memFallback.delete(key);
  try { localStorage.removeItem(key); } catch { /* 同上 */ }
}

export interface StoredAccount {
  username: string;
  password: string;
}

export const sessionStore = {
  get apiUrl(): string { return readLS(STORAGE_KEYS.apiUrl) || ""; },
  set apiUrl(v: string) { writeLS(STORAGE_KEYS.apiUrl, v); },

  get token(): string {
    const v = safeParse<string>(readLS(STORAGE_KEYS.token), "");
    return typeof v === "string" ? v : "";
  },
  set token(v: string) { writeLS(STORAGE_KEYS.token, JSON.stringify(v)); },

  get memberInfo(): MemberInfo | null {
    return safeParse<MemberInfo | null>(readLS(STORAGE_KEYS.memberInfo), null);
  },
  set memberInfo(v: MemberInfo | null) {
    writeLS(STORAGE_KEYS.memberInfo, JSON.stringify(v));
  },

  get authExpiry(): number {
    return Number(readLS(STORAGE_KEYS.authExpiry) || 0);
  },
  set authExpiry(v: number) { writeLS(STORAGE_KEYS.authExpiry, String(v)); },

  get account(): StoredAccount | null {
    return safeParse<StoredAccount | null>(readLS(STORAGE_KEYS.account), null);
  },
  set account(v: StoredAccount | null) {
    if (v) writeLS(STORAGE_KEYS.account, JSON.stringify(v));
    else removeLS(STORAGE_KEYS.account);
  },

  get lang(): string { return readLS(STORAGE_KEYS.lang) || "CN"; },
  set lang(v: string) { writeLS(STORAGE_KEYS.lang, v); },

  /**
   * 登录态的唯一判据：本地有 token 即视为已登录。
   * 不要用 memberInfo/authExpiry 参与判断——它们只是「本地缓存的会员资料及其新鲜度」，
   * 服务端会话通常比本地 1 小时 TTL 活得久。此前设置页按资料判、详情页按 token 判，
   * 于是出现「设置页显示未登录、详情页却能点收藏」的分裂。
   */
  isLoggedIn(): boolean {
    return Boolean(this.token);
  },

  /**
   * 会话是否已被服务端判定失效（业务请求 401 且没有可用的续期路径时置位）。
   *
   * 为什么与 token 分开：token 还在时 `isLoggedIn()` 仍为 true（会员资料还能显示），
   * 但**所有鉴权请求都会失败** —— UI 必须据此提示「请重新登录」，而不是假装在线。
   * 置位后由 `saveAuth`（重新登录/续期成功）或 `clearAuth`（登出）清除。
   */
  get authStale(): boolean {
    return Number(readLS(STORAGE_KEYS.authStale) || 0) > 0;
  },
  markAuthStale(): void {
    if (this.authStale) return;
    writeLS(STORAGE_KEYS.authStale, String(Date.now()));
  },
  clearAuthStale(): void {
    removeLS(STORAGE_KEYS.authStale);
  },

  /** 会员资料是否需要刷新（有 token 但资料缺失或本地有效期已过） */
  needsMemberRefresh(): boolean {
    return Boolean(this.token) && (!this.memberInfo || Date.now() >= this.authExpiry);
  },

  /** 「会话是否新鲜」——仅用于需要资料新鲜度的场景，不再作为 UI 登录态判据 */
  hasValidSession(): boolean {
    return Boolean(this.token && this.memberInfo && Date.now() < this.authExpiry);
  },

  saveAuth(token: string, member: MemberInfo) {
    this.token = token;
    /**
     * 兜底校验必须**回读比较**。原写法 `if (!this.token)` 检查的是上一行刚赋进去的值，
     * 恒为真 —— 等于没有校验（2026-12-12 复审）。改成比较回读值，才真的能发现
     * "写进去了但读不回来"（存储被完全禁用时的极端情形）。
     */
    if (this.token !== token) throw new Error("本地存储不可用，无法保存登录状态（存储空间已满或处于隐私模式）");
    this.memberInfo = member;
    this.authExpiry = Date.now() + SESSION_TTL_MS;
    // 拿到了新会话：之前那次「已过期」判定作废（否则设置页会一直让用户重新登录）
    removeLS(STORAGE_KEYS.authStale);
    // 换了身份：上个账号的只读缓存（专辑 purchased 态等）一律作废，防跨账号串数据
    clearMemCache();
    emit("jm:authChanged");
  },

  clearAuth() {
    removeLS(STORAGE_KEYS.token);
    removeLS(STORAGE_KEYS.memberInfo);
    removeLS(STORAGE_KEYS.authExpiry);
    removeLS(STORAGE_KEYS.account);
    removeLS(STORAGE_KEYS.authStale);
    clearMemCache();
    emit("jm:authChanged");
  },

  /**
   * 只清会话（token/会员资料/失效标记），**保留「记住的账号」**。
   *
   * 用于服务端拒绝本地凭据后的自愈（api.dropInvalidSession）：换张票重试失败时，
   * 账号本身可能还是好的（比如还没完成邮箱验证）—— 顺手清掉记住账号会让用户
   * 永远失去自动续期能力，还得重新输一遍账号密码（2026-12-13 用户提问顺带审出来的）。
   * 真正登出仍走 clearAuth()（那里连账号一起清）。
   */
  clearSessionKeepAccount() {
    removeLS(STORAGE_KEYS.token);
    removeLS(STORAGE_KEYS.memberInfo);
    removeLS(STORAGE_KEYS.authExpiry);
    removeLS(STORAGE_KEYS.authStale);
    clearMemCache();
    emit("jm:authChanged");
  }
} as const;
