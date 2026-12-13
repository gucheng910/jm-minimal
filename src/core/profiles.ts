/**
 * 配置档案：把七套外观类配置（主题束键 + 外观层）整套快照成命名档案，可保存/切换/导入导出。
 *
 * 与 themeScale 既有「备份导入导出」的关系：那是给单个文件搬家的匿名整包（无命名、无槽位）；
 * 本文件在其上提供命名槽位（抄 VS Code Profiles 的存储模型）：档案 = 一份带名字的束快照。
 * 应用档案 = 把束的原始值写回各键后整页刷新——各子系统都在启动时读自己的键，
 * 刷新是唯一能保证「全部模块都换到同一套」的简单路径（编辑器内的即时预览另走各面板自己的状态）。
 *
 * 安全边界：导入只接受白名单键（PROFILE_KEYS）与字符串值并限长，坏文件整体拒绝、绝不写坏现状。
 */
import { UI_KEYS } from "./constants";
import { THEME_BUNDLE_KEYS } from "./themeScale";

const PROFILE_KEYS: ReadonlyArray<string> = [...THEME_BUNDLE_KEYS, UI_KEYS.appearance];

export interface Profile {
  id: string;
  name: string;
  at: number;
  data: Record<string, string>;
}

const MAX_PROFILES = 20;
const MAX_IMPORT_PROFILES = 50;
const MAX_VALUE_CHARS = 200000;

interface ProfilesFile {
  version: number;
  list: Profile[];
}

function sanitizeProfile(raw: unknown, fallbackName: string): Profile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<Profile>;
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 24) : fallbackName;
  const at = typeof r.at === "number" && Number.isFinite(r.at) ? r.at : Date.now();
  const dataRaw = r.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : {};
  const data: Record<string, string> = {};
  for (const key of Object.keys(dataRaw)) {
    if (!PROFILE_KEYS.includes(key)) continue;
    const v = dataRaw[key];
    if (typeof v !== "string" || v.length > MAX_VALUE_CHARS) continue;
    data[key] = v;
  }
  return { id: typeof r.id === "string" && r.id ? r.id : "", name, at, data };
}

function readProfilesFile(): Profile[] {
  try {
    const raw = localStorage.getItem(UI_KEYS.profiles);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<ProfilesFile>;
    if (!Array.isArray(parsed.list)) return [];
    return parsed.list
      .map((p, i) => sanitizeProfile(p, "档案 " + (i + 1)))
      .filter((p): p is Profile => p !== null)
      .map((p, i) => ({ ...p, id: p.id || "p" + i + "-" + p.at.toString(36) }));
  } catch {
    return [];
  }
}

/** 返回是否真的写进去了：调用方据此向用户报错，不许假报成功（2026-12-12 审查） */
function writeProfilesFile(list: Profile[]): boolean {
  try {
    localStorage.setItem(UI_KEYS.profiles, JSON.stringify({ version: 1, list } satisfies ProfilesFile));
    return true;
  } catch { return false; }
}

export function listProfiles(): Profile[] {
  return readProfilesFile();
}

/** 把当前整套配置存为命名档案（同名后存的排最前；总数封顶，超了丢最旧）。写失败返回 null，调用方提示用户，不假报成功。 */
export function saveProfile(name: string): Profile | null {
  const data: Record<string, string> = {};
  for (const key of PROFILE_KEYS) {
    try {
      const v = localStorage.getItem(key);
      if (v !== null) data[key] = v;
    } catch { /* ignore */ }
  }
  const profile: Profile = {
    id: Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    name: (name.trim() || "未命名配置").slice(0, 24),
    at: Date.now(),
    data,
  };
  const next = [profile, ...readProfilesFile()].slice(0, MAX_PROFILES);
  if (!writeProfilesFile(next)) return null;
  return profile;
}

/** 应用档案：把快照写回各配置键（快照没有的键删除 = 回到默认），返回是否找到该档案。
 *  中途失败先回滚到应用前快照，不留混合档案（2026-12-12 审查）。 */
export function applyProfile(id: string): boolean {
  const hit = readProfilesFile().find((p) => p.id === id);
  if (!hit) return false;
  const backup: Array<[string, string | null]> = [];
  try { for (const key of PROFILE_KEYS) backup.push([key, localStorage.getItem(key)]); } catch { /* ignore */ }
  try {
    for (const key of PROFILE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(hit.data, key)) localStorage.setItem(key, hit.data[key]);
      else localStorage.removeItem(key);
    }
    return true;
  } catch {
    try {
      for (const [key, v] of backup) {
        if (v === null) localStorage.removeItem(key);
        else localStorage.setItem(key, v);
      }
    } catch { /* 回滚也失败：至少已如实返回 false */ }
    return false;
  }
}

export function deleteProfile(id: string): void {
  writeProfilesFile(readProfilesFile().filter((p) => p.id !== id));
}

export function renameProfile(id: string, name: string): void {
  const clean = name.trim().slice(0, 24);
  if (!clean) return;
  writeProfilesFile(readProfilesFile().map((p) => (p.id === id ? { ...p, name: clean } : p)));
}

/** 导出全部档案为一段 JSON（文件头带 kind/version 供导入校验） */
export function exportProfiles(): string {
  return JSON.stringify({
    app: "jmclient",
    kind: "jmclient-profiles",
    version: 1,
    exportedAt: new Date().toISOString(),
    profiles: readProfilesFile(),
  }, null, 2);
}

export interface ImportProfilesResult {
  ok: boolean;
  count?: number;
  error?: string;
}

/** 导入档案：校验文件头、白名单键与长度上限；全部通过才合并写入（坏文件不写坏现状） */
export function importProfiles(json: string): ImportProfilesResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: "不是合法的 JSON" };
  }
  const root = parsed as { app?: string; kind?: string; profiles?: unknown };
  if (root.app !== "jmclient" || root.kind !== "jmclient-profiles") {
    return { ok: false, error: "文件头不对（不是本应用导出的档案文件）" };
  }
  if (!Array.isArray(root.profiles) || root.profiles.length === 0) {
    return { ok: false, error: "文件里没有档案" };
  }
  if (root.profiles.length > MAX_IMPORT_PROFILES) {
    return { ok: false, error: "档案太多（单次上限 " + MAX_IMPORT_PROFILES + " 个）" };
  }
  const imported: Profile[] = [];
  for (let i = 0; i < root.profiles.length; i++) {
    const p = sanitizeProfile(root.profiles[i], "导入的配置 " + (i + 1));
    // 值为超长被丢空的档案不算可用内容（应用它等于把配置全删回默认）
    if (!p || Object.keys(p.data).length === 0) continue;
    imported.push({
      ...p,
      id: Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36) + "-" + i,
    });
  }
  if (imported.length === 0) return { ok: false, error: "文件里没有可用的档案内容" };
  // 合并上限与文件内自称的 MAX_PROFILES 对齐（原写 MAX+MAX_IMPORT 可突破封顶、
  // 下次 saveProfile 又静默切尾吞掉刚导入的）；导入件排最前，截断时先丢最旧的存量。
  const merged = [...imported, ...readProfilesFile()].slice(0, MAX_PROFILES);
  if (!writeProfilesFile(merged)) return { ok: false, error: "本地存储空间不足，档案未导入" };
  const retained = new Set(imported.map((p) => p.id));
  return { ok: true, count: merged.filter((p) => retained.has(p.id)).length };
}
