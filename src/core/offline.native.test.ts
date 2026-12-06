// @vitest-environment jsdom
// 原生（Android / iOS）Filesystem 后端的运行时覆盖 —— 这是上一版最大的测试缺口。
//
// 为什么要单独一个文件：offline.ts 用**动态** import 加载 @capacitor/filesystem（顶层静态 import
// 会在 jsdom 下把 vitest 的 fork worker 卡死，见 offline.ts 的 FS() 注释）。所以这里必须
// `vi.mock` 把那个模块换成内存实现，并把 Capacitor.getPlatform() 伪装成 android，
// 让 offline.ts 真的走 NativeBackend —— 而不是只做类型检查。
//
// 同一套行为在 Cache 后端上也跑一遍（「对照」）：两个后端**对外的行为必须一致**，
// Android 用户与 Web 用户读同一本书不该有差别。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Capacitor } from "@capacitor/core";

// ---------------------------------------------------------------- 内存 Filesystem

type Blob_ = { data: string; enc?: "utf8" | "b64" };
const memFs = new Map<string, Blob_>();
const memDirs = new Set<string>();
/** 走原生下载（Filesystem.downloadFile）的 URL —— 用来断言"fetch 被 CORS 挡住时确实换了条路" */
const nativeDownloads: string[] = [];
/** 原生下载写进去的字节（默认是 `IMG:<url>` 文本；嗅探用例改成真实图片魔数） */
let nativeBytes: Uint8Array | null = null;

const norm = (p: string) => p.replace(/\/+/g, "/").replace(/\/$/, "");

/**
 * 真假卡里的 base64 校验。**这个 mock 必须复现 Capacitor Filesystem 的真实语义**，
 * 否则测试会替生产代码的错误圆谎 —— 2026-12 的「缓存从来成功不了」就是被宽松 mock 藏住的：
 *   真实语义（官方文档）：writeFile 不给 encoding = 写二进制，data 必须是 base64，否则 **抛错**；
 *                        readFile 不给 encoding = 按二进制读，**返回 base64**。
 *   旧 mock：无视 encoding，明文进明文出 → 生产代码把明文 JSON 传给二进制写入也"成功"了。
 */
const isBase64 = (s: string) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);

vi.mock("@capacitor/filesystem", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@capacitor/filesystem")>();
  const dirOf = (p: string) => {
    const n = norm(p);
    const i = n.lastIndexOf("/");
    return i > 0 ? n.slice(0, i) : "";
  };
  return {
    ...orig,
    Filesystem: {
      async readdir({ path }: { path: string }) {
        const n = norm(path);
        const prefix = n ? n + "/" : "";
        const entries = new Map<string, "file" | "directory">();
        // ⚠ 必须结合 memDirs 判断类型：目录里可能只有子目录、还没有任何文件（比如空话题目录
        // 或 pruneEmptyCaches 要清的那种"空壳"）。只按"下面有没有文件"判断的话，
        // 这些条目会被误报成 file，allIds() 的 type==="directory" 过滤会把它们全丢掉。
        for (const d of memDirs) {
          if (!d.startsWith(prefix)) continue;
          const seg = d.slice(prefix.length).split("/")[0];
          if (seg && !seg.includes("/")) entries.set(seg, "directory");
        }
        for (const [p] of memFs) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const seg = rest.split("/")[0];
          if (!seg) continue;
          if (rest.includes("/")) entries.set(seg, "directory");
          else if (!entries.has(seg)) entries.set(seg, "file");
        }
        const files = [...entries].map(([name, type]) => ({ name, type }));
        if (files.length === 0) throw new Error("Directory does not exist: " + n);
        return { files };
      },
      async readFile({ path, encoding }: { path: string; encoding?: string }) {
        const v = memFs.get(norm(path));
        if (!v) throw new Error("File does not exist: " + norm(path));
        // 声明 utf8 读 → 得到文本（对二进制文件，真实实现给的是乱码，这里原样返回 base64 即可，
        // 效果一样：调用方按文本解析会失败）；未声明 → 按二进制读，返回 base64。
        if (encoding === "utf8") return { data: v.data };
        return { data: v.enc === "utf8" ? btoa(v.data) : v.data };
      },
      async writeFile({ path, data, encoding }: { path: string; data: string; encoding?: string }) {
        const n = norm(path);
        const d = dirOf(n);
        if (d && !memDirs.has(d)) {
          // 模拟 recursive:true 的目录创建
          const parts = d.split("/");
          for (let i = 1; i <= parts.length; i++) memDirs.add(parts.slice(0, i).join("/"));
        }
        const text = String(data);
        if (encoding === "utf8") {
          memFs.set(n, { data: text, enc: "utf8" });
        } else {
          // 真实行为：不声明编码时必须给 base64，否则抛错（"an error will be thrown"）
          if (!isBase64(text)) throw new Error("Invalid base64 data to write (missing encoding)");
          memFs.set(n, { data: text, enc: "b64" });
        }
        return { uri: "file:///data/" + n };
      },
      async getUri({ path }: { path: string }) {
        const n = norm(path);
        if (!memFs.has(n)) throw new Error("File does not exist: " + n);
        return { uri: "file:///data/" + n };
      },
      async mkdir({ path }: { path: string; recursive?: boolean }) {
        const n = norm(path);
        const parts = n.split("/");
        for (let i = 1; i <= parts.length; i++) memDirs.add(parts.slice(0, i).join("/"));
        return {};
      },
      /**
       * 原生下载：**不走 fetch**（不受 CORS 约束），这是它存在的全部意义。
       * mock 里把 URL 记进 nativeDownloads，让测试能断言"确实走了这条退路"。
       */
      async downloadFile({ url, path }: { url: string; path: string; directory?: unknown }) {
        nativeDownloads.push(String(url));
        const n = norm(path);
        const d = dirOf(n);
        if (d && !memDirs.has(d)) throw new Error("Directory does not exist: " + d); // downloadFile 不会建目录
        const raw = nativeBytes ? String.fromCharCode(...Array.from(nativeBytes)) : imgBody(String(url));
        memFs.set(n, { data: btoa(raw), enc: "b64" });
        return { path: n };
      },
      async deleteFile({ path }: { path: string }) {
        const n = norm(path);
        if (!memFs.has(n)) throw new Error("File does not exist: " + n);
        memFs.delete(n);
      },
      async rename({ from, to }: { from: string; to: string }) {
        const a = norm(from);
        const b = norm(to);
        const v = memFs.get(a);
        if (!v) throw new Error("File does not exist: " + a);
        memFs.delete(a);
        memFs.set(b, v);
      },
      async rmdir({ path }: { path: string }) {
        const n = norm(path);
        if (!memDirs.has(n)) throw new Error("Directory does not exist: " + n);
        for (const p of [...memFs.keys()]) if (p === n || p.startsWith(n + "/")) memFs.delete(p);
        for (const d of [...memDirs]) if (d === n || d.startsWith(n + "/")) memDirs.delete(d);
      }
    }
  };
});

// ---------------------------------------------------------------- 假 Cache API（对照用）

function makeFakeCaches() {
  // ⚠ 存的是「响应工厂」而不是 Response 本身：Response 的 body 只能读一次，而应用真的会读它
  // （toOfflinePageUrls 把命中项读成 blob）。浏览器里 cache.match() 每次都给你一个**新的**
  // Response，所以这里也必须每次现造一个 —— 否则断言阶段读到的是已被消费的 body。
  const store = new Map<string, Map<string, () => Response>>();
  return {
    store,
    api: {
      open: async (name: string) => {
        if (!store.has(name)) store.set(name, new Map());
        const m = store.get(name)!;
        return {
          match: async (url: string) => m.get(url)?.(),
          put: async (url: string, r: Response) => {
            const bytes = new Uint8Array(await r.arrayBuffer()); // 落盘一次，之后随时重建
            m.set(url, () => new Response(bytes.slice(), { status: 200 }));
          },
          keys: async () => [...m.keys()].map((u) => ({ url: u }))
        };
      },
      has: async (name: string) => store.has(name),
      delete: async (name: string) => store.delete(name),
      keys: async () => [...store.keys()]
    },
    seed(name: string, urls: string[]) {
      const m = new Map<string, () => Response>();
      for (const u of urls) m.set(u, () => new Response("x", { status: 200 }));
      store.set(name, m);
    }
  };
}



let fake: ReturnType<typeof makeFakeCaches>;

function resetFs() {
  memFs.clear();
  memDirs.clear();
  nativeDownloads.length = 0;
  nativeBytes = null;
}

/** 一个"图"的内容：把 URL 编进去，便于断言"写进去的确实是这一页的字节" */
function imgBody(url: string): string {
  return "IMG:" + url;
}

function stubImgFetch() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(String(url));
    if (String(url).includes("/broken/")) return new Response("no", { status: 500 });
    // ⚠ 刻意用**字符串**而不是 Blob：jsdom 里 `new Response(new Blob(["x"])).text()`
    // 会得到 "[object Blob]"（Blob 是 jsdom 的实现，undici 的 Response 不认）。
    // 生产代码的 base64 编码路径正好依赖 `blob.arrayBuffer()`，用字符串能避开这个
    // 环境差异，让异步路径跑在真实语义上而不是被 jsdom 的假 Blob 骗过去。
    return new Response(imgBody(String(url)), { status: 200 });
  }));
  return calls;
}

const PAGE_URLS = ["https://img.test/00001.webp", "https://img.test/00002.webp", "https://img.test/00003.webp"];

/** 对每个后端跑同一套断言 —— 这就是"逻辑与 Android/Web 一致"的可执行定义 */
describe.each(["native", "cache"] as const)("离线后端行为一致性（%s）", (backend) => {  beforeEach(() => {
    vi.resetModules();
    fake = makeFakeCaches();
    resetFs();
    Object.defineProperty(window, "caches", { value: fake.api, configurable: true, writable: true });
    (URL as unknown as { createObjectURL: (b: unknown) => string }).createObjectURL = () => "blob:fake";
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => { /* noop */ };
    if (backend === "native") {
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    } else {
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("web");
    }
  });

  afterEach(() => { vi.restoreAllMocks(); });

  async function mod() {
    const m = await import("./offline");
    m.invalidateCacheScan();
    return m;
  }

  it("后端选择正确", async () => {
    const m = await mod();
    expect(m.offlineBackendKind()).toBe(backend);
  });

  it("iOS 与 Android 选到**同一个**后端（原生壳共用 Filesystem，不是各写一套）", async () => {
    // 这是"不要在两端搞出不同逻辑"的可执行约束：只有 web 与原生不同，iOS/Android 必须一致
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
    const ios = await (async () => { vi.resetModules(); return await import("./offline"); })();
    const iosKind = ios.offlineBackendKind();
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    const and = await (async () => { vi.resetModules(); return await import("./offline"); })();
    expect(iosKind).toBe(and.offlineBackendKind());
  });

  it("大图不乱码（base64 分块编码在 256KB 以上不出错）", async () => {
    // 真实漫画页常见 100–500 KB，base64 要分块；旧式 String.fromCharCode.apply 大数组会爆栈
    const big = new Uint8Array(300 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i % 251); // 含 0x00 与 >0x7F 的字节，专门坑 utf8 路径
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      return new Response(big, { status: 200 });
    }));
    const m = await mod();
    expect(await m.cachePage("900020", "https://img.test/big.webp")).toBe(true);
    const pages = await m.pagesFromCache("900020");
    expect(pages).toHaveLength(1);
    if (backend === "native") {
      const f = [...memFs.entries()].find(([k]) => k.includes("p0001"));
      expect(f).toBeTruthy();
      const decoded = atob(f![1].data);
      expect(decoded.length).toBe(big.length);
      // 抽样比对几个字节（含首尾）——逐字节比也行但没必要
      for (const i of [0, 1, 127, 128, 255, 65535, big.length - 1]) {
        expect(decoded.charCodeAt(i) & 0xff).toBe(big[i]);
      }
    }
    expect(calls).toHaveLength(1);
  });

  it("缓存一话：页按顺序落盘、可扫描到、页数正确", async () => {
    stubImgFetch();
    const m = await mod();
    for (const u of PAGE_URLS) {
      expect(await m.cachePage("900001", u)).toBe(true);
    }
    const scan = await m.scanCachedChapters();
    expect(scan.get("900001")?.pages).toBe(3);
    // 反推的页列表必须与原始顺序一致（Cache 靠 URL 字典序，native 靠 manifest 的 page 字段）
    const pages = await m.pagesFromCache("900001");
    expect(pages.map((p) => p.image)).toEqual(PAGE_URLS);
    expect(pages.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(pages.map((p) => p.name)).toEqual(["00001", "00002", "00003"]);
  });

  /**
   * 生产路径不是"一页一页串行"，而是 `cacheTasks.runLoop` 的**批次并发**（BATCH=4）：
   *   `await Promise.all(batch.map((p, k) => cachePage(sid, p.image, i + k + 1)))`
   * 上面所有用例都用 for-await 串行跑，恰好绕开了并发下的页号分配问题。
   *
   * 这条用例按生产的真实调用方式压一遍，并且**故意让下载完成顺序与原始页序相反**
   * （第 1 页最慢、第 8 页最快）—— 真实网络下完成顺序本来就是随机的，
   * 页号若跟着"谁先下完"走，打开缓存漫画就是乱的。
   */
  it("批次并发缓存（BATCH=4，完成顺序倒序）：页序与原始一致、不丢页", async () => {
    const urls = Array.from({ length: 8 }, (_, i) => "https://img.test/batch/" + (i + 1) + ".webp");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const n = Number((String(url).match(/(\d+)\.webp$/) || [])[1]);
      // 第 1 页等最久、第 8 页几乎立即完成 → 完成顺序 = 8,7,6,5… 与页序完全相反
      await new Promise((r) => setTimeout(r, (9 - n) * 4));
      return new Response(imgBody(String(url)), { status: 200 });
    }));
    const m = await mod();
    for (let i = 0; i < urls.length; i += 4) {
      await Promise.all(urls.slice(i, i + 4).map((u, k) => m.cachePage("900010", u, i + k + 1)));
    }
    const pages = await m.pagesFromCache("900010");
    expect(pages.map((p) => p.image)).toEqual(urls);
    expect(pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await m.scanCachedChapters()).get("900010")?.pages).toBe(8);
  });

  it("并发下 manifest 不丢条目（页序索引必须是读-改-写串行的）", async () => {
    const urls = Array.from({ length: 8 }, (_, i) => "https://img.test/lock/" + (i + 1) + ".webp");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(imgBody(String(url)), { status: 200 })));
    const m = await mod();
    // 一次全并发（不传页码，走"数目录"分支）—— 只有写锁能保证 8 条都进 manifest
    await Promise.all(urls.map((u) => m.cachePage("900011", u)));
    const pages = await m.pagesFromCache("900011");
    expect(pages).toHaveLength(8);
    expect(new Set(pages.map((p) => p.page)).size).toBe(8); // 没有两个页抢同一个号
  });

  it("页号有洞时按真实页号取图（不按数组下标找）", async () => {
    stubImgFetch();
    const m = await mod();
    // 第 2 页永远失败 → 落盘页号是 1、3（有洞）。读的时候若用下标找，第 3 页会落到 p0002
    expect(await m.cachePage("900012", "https://img.test/hole/1.webp", 1)).toBe(true);
    expect(await m.cachePage("900012", "https://img.test/hole/3.webp", 3)).toBe(true);
    const pages = await m.pagesFromCache("900012");
    expect(pages.map((p) => p.page)).toEqual([1, 3]);
    const urls = await m.toOfflinePageUrls("900012", pages);
    expect(urls).toHaveLength(2);
    // 两页都换成了本地地址；若按下标找，第二个会落空并回落到原网络地址
    for (const u of urls) expect(u.image).not.toMatch(/^https?:/);
  });

  it("相同的页列表重复缓存：幂等，不重复下载", async () => {
    const calls = stubImgFetch();
    const m = await mod();
    for (const u of PAGE_URLS) await m.cachePage("900002", u);
    const after1 = calls.length;
    for (const u of PAGE_URLS) expect(await m.cachePage("900002", u)).toBe(true);
    expect(calls.length).toBe(after1); // 没有多发一次请求
    expect((await m.pagesFromCache("900002")).map((p) => p.image)).toEqual(PAGE_URLS);
  });

  it("下载失败：整话不算已缓存，且下次重试能补上（失败页不占页号）", async () => {
    const calls = stubImgFetch();
    const m = await mod();
    expect(await m.cachePage("900003", PAGE_URLS[0])).toBe(true);
    expect(await m.cachePage("900003", "https://img.test/broken/9.webp")).toBe(false);
    expect(await m.cachePage("900003", PAGE_URLS[1])).toBe(true);
    const pages = await m.pagesFromCache("900003");
    expect(pages).toHaveLength(2);
    expect(pages.map((p) => p.image)).toEqual([PAGE_URLS[0], PAGE_URLS[1]]); // 失败页没占号
    expect(calls.filter((u) => u.includes("broken")).length).toBeGreaterThanOrEqual(1);
  });

  it("写进去的确实是这一页的字节（不是张冠李戴）", async () => {
    stubImgFetch();
    const m = await mod();
    for (const u of PAGE_URLS) await m.cachePage("900004", u);
    const pages = await m.toOfflinePageUrls("900004", PAGE_URLS.map((u, i) => ({ page: i + 1, image: u })));
    expect(pages).toHaveLength(3);
    for (const p of pages) {
      expect(p.image).not.toBe(PAGE_URLS[0]); // 已经换成后端地址
      expect(p.name).toMatch(/^0000[123]$/);
    }
    if (backend === "native") {
      // native：manifest 里存的原始 URL 必须与页文件一一对应
      const n = await m.pagesFromCache("900004");
      expect(n.map((p) => p.image)).toEqual(PAGE_URLS);
      // ★ 字节级验证：第 1 页的**文件内容**必须真的属于第 1 页的 URL
      // （base64 解码后逐字节比对 —— 这条能抓住"页号错位/张冠李戴"这类最危险的 bug）
      const firstFile = [...memFs.entries()].find(([k]) => k.includes("p0001"));
      expect(firstFile).toBeTruthy();
      expect(atob(firstFile![1].data)).toBe(imgBody(PAGE_URLS[0]));
    } else {
      // cache：只验"存下来了且可用"。
      // ⚠ 不在 jsdom 里断言字节：jsdom 的 Blob 与 undici 的 Response 在这个组合下不可靠
      // （`new Response(jsdomBlob).blob()/text()` 拿到的是 "[object Blob]"），
      // 字节保真的验证放在 native 分支做（那条走 base64，能真正逐字节比对）。
      const hit = fake.store.get("jm-offline-900004")?.get("https://img.test/00002.webp");
      expect(hit).toBeTruthy();
      expect(hit!().ok).toBe(true);
    }
  });

  it("封面：写入后能读回，且不与正文页混淆", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900005", PAGE_URLS[0]);
    await m.cacheCover("900005", "https://img.test/cover.jpg");
    const cover = await m.cachedCoverUrl("900005", "https://img.test/cover.jpg");
    expect(cover).not.toBe("");
    const scan = await m.scanCachedChapters();
    expect(scan.get("900005")).toEqual({ pages: 1, cover: true }); // 封面不算页
  });

  it("封面：fetch 被跨域挡住时，native 改走原生下载（不受 CORS 约束）", async () => {
    if (backend !== "native") return; // web 没有这条退路（Cache API 不能自己发请求）
    // 页图能下（正文 CDN 给了跨域头），封面所在的图床不给 → 浏览器里 fetch 直接 reject
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/media/albums/")) throw new TypeError("Failed to fetch");
      return new Response(imgBody(String(url)), { status: 200 });
    }));
    const m = await mod();
    await m.cachePage("900020", PAGE_URLS[0]);
    const cover = "https://img.test/media/albums/900020_3x4.jpg?v=1";
    expect(await m.cacheCover("900020", cover)).toBe(true);
    // 关键判据：确实换了条路，而不是"恰好成功了"
    expect(nativeDownloads).toEqual([cover]);
    expect(await m.cachedCoverUrl("900020", cover)).not.toBe("");
    expect((await m.scanCachedChapters()).get("900020")).toEqual({ pages: 1, cover: true });
  });

  it("ensureCovers：给「有页无封面」的历史缓存补上，且不重复下载", async () => {
    stubImgFetch();
    const m = await mod();
    // 模拟老版本留下的半成品：页图写进去了（它在 manifest 之前写），封面从没写过
    await m.cachePage("900021", PAGE_URLS[0]);
    expect((await m.scanCachedChapters()).get("900021")).toEqual({ pages: 1, cover: false });
    const cover = "https://img.test/cover-a.jpg";
    expect(await m.ensureCovers([{ id: "900021", cover }])).toBe(1);
    expect((await m.scanCachedChapters()).get("900021")).toEqual({ pages: 1, cover: true });
    // 已经有封面 = 不再重复下载（缓存中心每次打开都会调一遍）
    expect(await m.ensureCovers([{ id: "900021", cover }])).toBe(0);
  });

  it("封面：地址没有后缀时按字节命名，不会落成 cover.bin", async () => {
    if (backend !== "native") return;
    // 图床的封面地址常常是 `.../media/albums/xxx`（不带扩展名）。旧代码按 URL 猜后缀，
    // 落成 cover.bin → WebView 按扩展名发 octet-stream → <img> 表现成"不显示"。
    nativeBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const m = await mod();
    await m.cachePage("900040", PAGE_URLS[0]);
    expect(await m.cacheCover("900040", "https://img.test/covers/900040")).toBe(true);
    const covers = [...memFs.keys()].filter((k) => k.includes("900040") && /\/cover\b/.test(k));
    expect(covers.map((k) => k.split("/").pop())).toEqual(["cover.jpg"]);
    // 调用方手里没有地址（老任务）也要能读到 —— 这是缓存中心最常见的调用形态
    expect(await m.cachedCoverUrl("900040", "")).not.toBe("");
  });

  it("封面：URL 后缀与真实格式不符时以字节为准，且不留旧文件", async () => {
    if (backend !== "native") return;
    // 后缀写着 .jpg，字节其实是 PNG：文件名跟着字节走，不能跟着后缀走
    nativeBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // 页图能下，封面域名不给跨域头 → 走原生下载，字节由 nativeBytes 给
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/cover")) throw new TypeError("Failed to fetch");
      return new Response(imgBody(String(url)), { status: 200 });
    }));
    const m = await mod();
    await m.cachePage("900041", PAGE_URLS[0]);
    expect(await m.cacheCover("900041", "https://img.test/cover.jpg")).toBe(true);
    const covers = [...memFs.keys()].filter((k) => k.includes("900041") && /\/cover\./.test(k));
    // 只剩一张：留着 cover.jpg + cover.png 两份时，readdir 取到哪张全看顺序
    expect(covers.map((k) => k.split("/").pop())).toEqual(["cover.png"]);
    expect(await m.cachedCoverUrl("900041", "https://img.test/cover.jpg")).not.toBe("");
  });

  it("封面：manifest 里没有封面信息时，只要图还在就仍能显示", async () => {
    if (backend !== "native") return;
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900042", PAGE_URLS[0]);
    await m.cacheCover("900042", "https://img.test/cover.jpg");
    // 模拟「manifest 被并发写覆盖 / 老版本根本没写进去」——磁盘上的图还在
    memFs.delete("jm-offline/chapters/900042/meta.json");
    m.invalidateCacheScan();
    expect(await m.cachedCoverUrl("900042", "")).not.toBe("");
    expect((await m.scanCachedChapters()).get("900042")).toEqual({ pages: 1, cover: true });
  });

  it("封面：老版本遗留的 cover.bin 会被替换掉，不与新图并存", async () => {
    if (backend !== "native") return;
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900043", PAGE_URLS[0]);
    memFs.set("jm-offline/chapters/900043/cover.bin", { data: btoa("LEGACY"), enc: "b64" });
    expect(await m.cacheCover("900043", "https://img.test/cover.jpg")).toBe(true);
    const covers = [...memFs.keys()].filter((k) => k.includes("900043") && /\/cover\b/.test(k));
    expect(covers.map((k) => k.split("/").pop())).toEqual(["cover.jpg"]);
    // 读回来的必须是新图，不是那张 LEGACY
    const f = memFs.get("jm-offline/chapters/900043/cover.jpg");
    expect(atob(f!.data)).toBe(imgBody("https://img.test/cover.jpg"));
  });

  it("封面：没有地址去查封面时，既不会抛错也不会凭空建容器", async () => {
    const m = await mod();
    expect(await m.cachedCoverUrl("900050", "")).toBe("");
    if (backend === "native") expect(memFs.size).toBe(0);
    else expect(fake.store.size).toBe(0);
  });

  it("只读路径不创建容器：不存在的话查了也不会凭空出现", async () => {
    const m = await mod();
    expect(await m.cachedCoverUrl("900006", "https://img.test/cover.jpg")).toBe("");
    expect(await m.pagesFromCache("900006")).toEqual([]);
    const untouched = [{ page: 1, image: PAGE_URLS[0] }];
    expect(await m.toOfflinePageUrls("900006", untouched)).toEqual(untouched);
    expect((await m.scanCachedChapters()).has("900006")).toBe(false);
    expect(memFs.size).toBe(0);
  });

  it("删除一话：页与封面一起消失", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900007", PAGE_URLS[0]);
    await m.cacheCover("900007", "https://img.test/cover.jpg");
    expect((await m.scanCachedChapters()).has("900007")).toBe(true);
    await m.deleteAlbumCache("900007");
    expect((await m.scanCachedChapters()).has("900007")).toBe(false);
    expect(await m.pagesFromCache("900007")).toEqual([]);
    expect(await m.cachedCoverUrl("900007", "https://img.test/cover.jpg")).toBe("");
  });

  it("清空全部：返回清理的话数", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900008", PAGE_URLS[0]);
    await m.cachePage("900009", PAGE_URLS[1]);
    expect((await m.scanCachedChapters()).size).toBe(2);
    const n = await m.clearAllAlbumCaches();
    expect(n).toBe(2);
    expect((await m.scanCachedChapters()).size).toBe(0);
  });

  it("pruneEmptyCaches：清空壳、保留有页的、跳过正在下载的", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900010", PAGE_URLS[0]);
    if (backend === "native") {
      // 造一个真正的空目录（写一个文件再删掉，目录会留下）
      memDirs.add("jm-offline/chapters/900011");
      memFs.set("jm-offline/chapters/900011/tmp", { data: "" });
      memFs.delete("jm-offline/chapters/900011/tmp");
      memDirs.add("jm-offline/chapters/900012");
    } else {
      await fake.api.open("jm-offline-900011");
      await fake.api.open("jm-offline-900012");
    }
    const n = await m.pruneEmptyCaches(new Set(["900012"]));
    expect(n).toBe(1);
    expect((await m.scanCachedChapters()).has("900010")).toBe(true);
    if (backend === "native") {
      expect(memDirs.has("jm-offline/chapters/900011")).toBe(false);
      expect(memDirs.has("jm-offline/chapters/900012")).toBe(true); // 跳过
    } else {
      expect(fake.store.has("jm-offline-900011")).toBe(false);
      expect(fake.store.has("jm-offline-900012")).toBe(true);
    }
  });

  it("scanCachedChapters(ids) 只查指定几话，且不创建东西", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900013", PAGE_URLS[0]);
    const map = await m.scanCachedChapters(["900013", "900014"]);
    expect([...map.keys()]).toEqual(["900013"]);
    expect(memDirs.has("jm-offline/chapters/900014")).toBe(false);
    expect(fake.store.has("jm-offline-900014")).toBe(false);
  });

  it("换图源重下：先清空再下，页序从 1 重新开始（对齐 cacheTasks.reDownloadCache 的真实路径）", async () => {
    stubImgFetch();
    const m = await mod();
    for (const u of PAGE_URLS) await m.cachePage("900016", u);
    expect((await m.pagesFromCache("900016")).map((p) => p.page)).toEqual([1, 2, 3]);

    // 生产代码的换源/重下是「先删旧缓存，再重新入队」，不是往旧缓存上追加
    await m.deleteAlbumCache("900016");
    expect(await m.pagesFromCache("900016")).toEqual([]);

    const ALT = ["https://img2.test/00001.webp", "https://img2.test/00002.webp", "https://img2.test/00003.webp"];
    for (const u of ALT) expect(await m.cachePage("900016", u)).toBe(true);

    const pages = await m.pagesFromCache("900016");
    expect(pages.map((p) => p.page)).toEqual([1, 2, 3]); // 页序从头开始，没有错位/翻倍
    expect(pages.map((p) => p.name)).toEqual(["00001", "00002", "00003"]);
    expect(pages.map((p) => p.image)).toEqual(ALT); // 旧图床的地址已经不在了
    expect((await m.scanCachedChapters()).get("900016")?.pages).toBe(3);
  });

  it("未清空就换源：新地址按 4/5/6 追加（与原 Cache 实现一致，不丢也不覆盖）", async () => {
    stubImgFetch();
    const m = await mod();
    for (const u of PAGE_URLS) await m.cachePage("900017", u);
    const ALT = ["https://img2.test/00001.webp", "https://img2.test/00002.webp", "https://img2.test/00003.webp"];
    for (const u of ALT) await m.cachePage("900017", u);
    // 注意：真实的换源路径会先 deleteAlbumCache（见上一条），这里固定的是"没清空"时两个后端
    // 都不丢数据的既有语义 —— 原 Cache 实现同样是两条 URL 并存（cache 里按 URL 建键）
    const pages = await m.pagesFromCache("900017");
    expect(pages).toHaveLength(6);
    expect([...new Set(pages.map((p) => p.image))].sort()).toEqual([...PAGE_URLS, ...ALT].sort());
  });

  it("blob 游标的释放语义（native 下也不能把已用的地址放掉）", async () => {
    stubImgFetch();
    const m = await mod();
    await m.cachePage("900015", PAGE_URLS[0]);
    const cursor = m.blobCheckpoint();
    await m.toOfflinePageUrls("900015", [{ page: 1, image: PAGE_URLS[0] }]);
    // 释放游标之前的（本次新增的保留）—— 不该抛错
    expect(() => m.releaseOfflinePageUrlsBefore(cursor)).not.toThrow();
    expect(() => m.releaseOfflinePageUrls()).not.toThrow();
  });
});
