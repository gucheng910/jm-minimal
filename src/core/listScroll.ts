/**
 * 列表滚动位置的短期记忆（**只存内存**，不落 localStorage）。
 *
 * 为什么不能只用组件里的 ref（2026-12-04 真机反馈"部分列表进详情再返回跑到顶部"）：
 * App 是**按 tab 条件渲染** ContentView 的（`tab === "home" && <ContentView key="home" />`），
 * 切 tab 就卸载重建 —— 挂在组件里的 `listScrollRef` 随卸载一起归零。于是只要中间发生过
 * 一次 tab 切换（底栏点一下、返回键从别的 tab 回首页、从收藏/足迹点作品时 App 强制切 home），
 * 那个列表的位置就永久丢失，回来永远在顶部。
 *
 * 位置属于"这一趟浏览的上下文"，不是长期数据：所以模块级 Map（进程内）足够，
 * 退出重进应用应当回到顶部 —— 与改造前的语义一致。
 */

/** 列表身份 → 纵向滚动位置（px） */
const store = new Map<string, number>();
/** 列表身份 → 已加载到的页数（深位置恢复要先补载到同一页高度，单独记页数而不是从像素反推） */
const pageStore = new Map<string, number>();

/** 记下某个列表的位置（px）。key 为空则忽略。 */
export function rememberListY(key: string, y: number): void {
  if (!key) return;
  if (!Number.isFinite(y)) return;
  store.set(key, Math.max(0, Math.round(y)));
}

/** 取回某个列表的位置；没记过 = 0（顶部） */
export function recallListY(key: string): number {
  if (!key) return 0;
  return store.get(key) ?? 0;
}

/** 忘掉某个列表的位置（列表内容被整体替换、或用户主动要求回顶时用） */
export function forgetListY(key: string): void {
  store.delete(key);
  pageStore.delete(key);
}

/** 记下某个列表已加载到的页数（恢复时按它补载；没记过 = 1） */
export function rememberListPage(key: string, page: number): void {
  if (!key || !Number.isFinite(page) || page < 1) return;
  pageStore.set(key, Math.floor(page));
}

/** 取回某个列表的页数；没记过 = 1（只有第一页） */
export function recallListPage(key: string): number {
  if (!key) return 1;
  return pageStore.get(key) ?? 1;
}

/** 测试用：清空全部记忆 */
export function clearListScrollMemory(): void {
  store.clear();
  pageStore.clear();
}
