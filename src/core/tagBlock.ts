// 标签屏蔽协议层：参照逆向笔记 07-标签屏蔽功能分析.md（本机旁库，不随仓库分发）
// GET /tag_block?action=form 拉取标签列表；POST /tag_block { tags: [] } 提交屏蔽设置
// 等级门槛 8 与冷却机制均由服务端返回字段驱动，客户端只做 UI 呈现与提交

import { client } from "./api";

export interface TagBlockItem {
  tag: string;
  tag_label: string;
  blocked: boolean;
}

export interface TagBlockState {
  tag_list: TagBlockItem[];
  saved_tags: string[];
  editable: number;          // 0=冷却中, 1=可编辑
  last_confirm_at: string;
  next_editable_at: string;
  unlocked: number;
  level: number;             // 门槛等级（服务端下发，通常 8）
  level_ok: number;          // 0=等级不足, 1=够
  lock_reason: string;
}

export const API_TAG_BLOCK = "tag_block";

export async function getTagBlockForm(): Promise<TagBlockState> {
  // GET /tag_block?action=form：对齐官方 memberReducer 的 tagBlockSetting 结构
  try {
    const resp = await client.request<TagBlockState>(API_TAG_BLOCK, { action: "form" }, {
      timeoutMs: 12000,
      retries: 2
    });
    return normalizeTagBlock(resp);
  } catch (err) {
    throw new Error("拉取标签屏蔽设置失败：" + String(err).replace(/^Error: /, ""));
  }
}

export async function submitTagBlock(tags: string[]): Promise<string> {
  // POST /tag_block  JSON body: { "tags": [...] }，官方 thunk 同参
  try {
    // Query 类型允许标量，但官方需要 JSON 数组 body；屏蔽 TS 类型（运行时 JSON.stringify 仍正确序列化数组）
    const resp = await client.request<{ msg?: string; status?: string }>(API_TAG_BLOCK, { tags: tags as unknown as string }, {
      method: "POST",
      json: true,
      timeoutMs: 15000,
      retries: 2
    });
    return String(resp?.msg || resp?.status || "成功设置");
  } catch (err) {
    throw new Error("提交屏蔽设置失败：" + String(err).replace(/^Error: /, ""));
  }
}

/** 归一化服务端可能缺失/变形的字段，保证 UI 层健壮 */
function normalizeTagBlock(s: TagBlockState): TagBlockState {
  return {
    tag_list: Array.isArray(s?.tag_list) ? s.tag_list : [],
    saved_tags: Array.isArray(s?.saved_tags) ? s.saved_tags : [],
    editable: Number(s?.editable) === 1 ? 1 : 0,
    last_confirm_at: s?.last_confirm_at || "",
    next_editable_at: s?.next_editable_at || "",
    unlocked: Number(s?.unlocked) === 1 ? 1 : 0,
    level: Number(s?.level) || 8,
    level_ok: Number(s?.level_ok) === 1 ? 1 : 0,
    lock_reason: String(s?.lock_reason || "")
  };
}

// —— 本地缓存：把服务端 saved_tags 存一份在本地，供列表封面处理即时判定（不等设置页打开） ——
const LS_BLOCKED_CACHE = "jmclient.tagBlocked.v1";
let cachedBlockedWords: string[] | null = null;

/** 服务端返回/提交后调用：同步本地缓存（设置页拉取与提交两处接线） */
export function cacheBlockedTags(tags: string[]): void {
  cachedBlockedWords = tags.slice(0, 500);
  try { localStorage.setItem(LS_BLOCKED_CACHE, JSON.stringify(cachedBlockedWords)); } catch { /* ignore */ }
}

/** 取本地缓存的屏蔽词（会话内只读一次盘，之后走内存；从未打开过设置页则为空） */
export function loadBlockedTags(): string[] {
  if (cachedBlockedWords) return cachedBlockedWords;
  try {
    const raw = localStorage.getItem(LS_BLOCKED_CACHE);
    const parsed = raw ? JSON.parse(raw) : [];
    cachedBlockedWords = Array.isArray(parsed) ? parsed.filter((w): w is string => typeof w === "string").slice(0, 500) : [];
  } catch {
    cachedBlockedWords = [];
  }
  return cachedBlockedWords;
}

/** 作品是否命中屏蔽词（标题 + 标签文本包含任一屏蔽词，大小写不敏感） */
export function albumMatchesBlocked(album: { name?: string; tags?: unknown }, words: string[]): boolean {
  if (!words.length) return false;
  const tagText = Array.isArray(album.tags) ? album.tags.join(" ") : "";
  const hay = ((album.name || "") + " " + tagText).toLowerCase();
  return words.some((w) => {
    const t = w.trim().toLowerCase();
    return t.length > 0 && hay.includes(t);
  });
}
