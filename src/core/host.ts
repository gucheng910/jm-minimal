import { AUTO_SELECT_TTL_MS, FALLBACK_JM3_SERVER, HOST_KEY_SECRET, HOST_URLS, UI_KEYS } from "./constants";
import { aesEcbDecrypt, md5Hex } from "./crypto";
import { fetchTextWithTimeout, fetchWithTimeout } from "./fetchTimeout";
import type { HostConfig } from "./types";

const HOST_TTL_MS = 12 * 60 * 60 * 1000; // 线路表 12 小时本地缓存

/**
 * 线路表结构校验（2026-12-12 全量审查补）：原来 `as HostConfig` 直接强转，
 * 镜像返回「能解密但结构变了」的 JSON（或 LS 缓存被旧版本/损坏写坏）会一路放行，
 * 然后在 api.ts 的 `.map/.filter` 上抛 TypeError——坏缓存被写进 LS 后 12h 内
 * 冷启动反复命中同一崩溃。校验不合格直接当没拿到，走下一条镜像/内置快照。
 */
export function isValidHostConfig(v: unknown): v is HostConfig {
  if (!v || typeof v !== "object") return false;
  const lines = (v as HostConfig).jm3_Server;
  if (!Array.isArray(lines) || lines.length === 0) return false;
  return lines.every(
    (e) => Array.isArray(e) && e.length >= 2 && typeof e[0] === "string" && e[0].length > 0 && typeof e[1] === "string"
  );
}

function parseHostText(text: string): HostConfig {
  const keyHex = md5Hex(HOST_KEY_SECRET);
  const plain = aesEcbDecrypt(text.replace(/^\uFEFF/, "").trim(), keyHex);
  const parsed: unknown = JSON.parse(plain);
  if (!isValidHostConfig(parsed)) throw new Error("host config schema invalid");
  return parsed;
}

function readHostCache(): { ts: number; cfg: HostConfig } | null {
  try {
    const raw = localStorage.getItem(UI_KEYS.hostConfigCache);
    if (!raw) return null;
    const obj = JSON.parse(raw) as { ts: number; cfg: HostConfig };
    if (!obj || !isValidHostConfig(obj.cfg)) return null;
    return obj;
  } catch {
    return null;
  }
}

function writeHostCache(cfg: HostConfig) {
  try { localStorage.setItem(UI_KEYS.hostConfigCache, JSON.stringify({ ts: Date.now(), cfg })); } catch { /* ignore */ }
}

export async function loadHostConfig(): Promise<HostConfig> {
  const cached = readHostCache();
  // 新鲜缓存直接使用（冷启动无需等待 host 文件网络往返）
  if (cached && Date.now() - cached.ts < HOST_TTL_MS) return cached.cfg;
  // 三条镜像（香港 / 新加坡 / 北京）**并行竞速**，谁先拿到完整响应并解密成功用谁。
  // 原来是串行：第一条不可达就白等满 6s 超时、第二条同样慢时再等 6s，
  // 冷启动（无缓存）最坏要等 18s 才轮到第三条。文件只有 ~450B，
  // 同时发三条的流量代价可以忽略；落败的请求各自有 6s 超时自己收尾。
  const errors: string[] = [];
  const cfg = await new Promise<HostConfig | null>((resolve) => {
    let left = HOST_URLS.length;
    let settled = false;
    for (const url of HOST_URLS) {
      void (async () => {
        try {
          const resp = await fetchTextWithTimeout(url, { cache: "no-store" }, 6000);
          if (!resp.ok) throw new Error("http " + resp.status);
          const parsed = parseHostText(resp.text);
          if (settled) return;
          settled = true;
          writeHostCache(parsed);
          resolve(parsed);
        } catch (err) {
          if (settled) return;
          errors.push(String(err));
          left -= 1;
          if (left === 0) { settled = true; resolve(null); }
        }
      })();
    }
  });
  if (cfg) return cfg;
  // 全部网络失败时回退到本地缓存（即使过期也比不可用强）
  if (cached) return cached.cfg;
  // 全新安装 + 线路表镜像全部够不到：回落到内置的线路表快照（见 constants 的
  // FALLBACK_JM3_SERVER）。不写缓存——下次冷启动还会先试在线线路表，网络恢复后
  // 自动切回实时表。拿着可能过期的域名启动，也好过直接死在门口。
  void errors;
  return { Setting: [], Server: [], jm3_Server: FALLBACK_JM3_SERVER };
}

export function chooseLine(host: HostConfig, excludeName = "線路5"): string {
  const all = Array.isArray(host.jm3_Server) ? host.jm3_Server : [];
  const lines = all.filter(([, name]) => name !== excludeName);
  const pick = lines[Math.floor(Math.random() * lines.length)];
  if (pick) return pick[0];
  const first = all[0];
  return first ? first[0] : "";
}

/**
 * 并行"探活"挑线路：**第一个应答的赢**。
 *
 * 为什么需要它（2026-10-22 实测，见 docs/26 §11）：
 * 官方线路表有 5 条（`chooseLine` 默认排除「線路5」），它们是各自独立的 Cloudflare 前置域名，
 * **可达性随网络/时间各不相同**。实测那一轮：4 条通、1 条（`www.cdngwc.net`）连 TCP 都建不起来。
 * 而 `chooseLine` 是**随机**取的 —— 于是约 1/4 的冷启动会挑到死线路，之后每个请求（含登录）
 * 都只能超时，用户看到的就是"网络连接失败，请配 DNS"。
 *
 * 判据只看"能不能拿到 HTTP 响应"：jm 各线路对 `GET /` 返回 403，**那也是活的证据**；
 * 只有网络层失败（DNS/连接/TLS/超时）才当死 —— 所以这里不能看 `resp.ok`。
 *
 * 不用 `Promise.all`：死线路会一直等到超时（4s），把首屏拖住。这里是**谁先应答谁赢**，
 * 正常网络下耗时 = 最快那条线路的一个往返（0.2~0.5s）。
 */
export async function pickLiveLine(candidates: string[], timeoutMs = 4000): Promise<string> {
  const list = [...new Set(candidates.filter(Boolean))];
  if (list.length === 0) return "";
  return new Promise<string>((resolve) => {
    let left = list.length;
    let settled = false;
    const win = (h: string) => {
      if (settled) return;
      settled = true;
      resolve(h);
    };
    for (const h of list) {
      fetchWithTimeout("https://" + h + "/", { method: "GET", cache: "no-store", credentials: "omit" }, timeoutMs)
        .then(() => win(h)) // 拿到响应（哪怕 403）就是活的
        .catch(() => {
          left -= 1;
          // 全部不通：返回空串，交回调用方（它会退回原来的随机选择，行为与改造前一致）
          if (left === 0) win("");
        });
    }
  });
}

/**
 * 网络出口指纹：向当前线路的 Cloudflare /cdn-cgi/trace 取出口 IP 再哈希
 *（借鉴 Hentai-Park：最优线路/图源按「网络指纹」缓存——同一出口就一直复用，
 * 换网（WiFi/流量切换）指纹一变立刻重测，不依赖固定时长 TTL 的反复试错）。
 * 只在本机做哈希后比较，不上传、不外存明文 IP；取不到（线路不是 CF 前置 /
 * trace 不可达）返回空串，调用方回落到 TTL 判据，行为与没有指纹时一致。
 */
export async function fetchNetworkFingerprint(hostOrBase: string): Promise<string> {
  const host = String(hostOrBase || "").replace(/^https?:\/\//, "").split("/")[0];
  if (!host) return "";
  try {
    const resp = await fetchTextWithTimeout("https://" + host + "/cdn-cgi/trace", { cache: "no-store", credentials: "omit" }, 2500);
    if (!resp.ok) return "";
    const m = resp.text.match(/^ip=([0-9a-fA-F:.]+)$/m);
    return m ? md5Hex(m[1]) : "";
  } catch { return ""; }
}

/**
 * 选优记忆是否还能直接复用：优先看网络指纹——存量记忆带指纹时同一出口即成立、
 * 换出口立刻失效（不看年龄）；存量没有指纹（旧版本缓存）时回落到 TTL。
 * sessionFp 为空（本会话没能测出指纹）且存量带指纹时判不新鲜，宁可重测一遍。
 */
export function selectionFresh(savedFp: string, savedTs: number, sessionFp: string, now: number): boolean {
  if (savedFp) return !!sessionFp && sessionFp === savedFp;
  return !!savedTs && now - savedTs <= AUTO_SELECT_TTL_MS;
}
