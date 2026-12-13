(() => {
  const HOST = "mock.jm.local";
  /** 驱动用 `?jmupd=desktop,upgrade` 这类参数开关桩的行为（逗号可叠加） */
  const JMUPD = (location.search.match(/jmupd=([a-z,]+)/g) || []).join(",");
  /**
   * `?jmstub=1`：网络故障注入环境（driver-net 专用；其它套件不带这个 query → 逐字不变）。
   * 开启后做三件事：
   *  ① 线路表多给一条线路（hedge 的"备份线路"必须真实存在于线路表里才有的挑）；
   *  ② 装 `window.__netStub` 控制面（setHostDelay / setHostFail / clear）；
   *  ③ 把每次业务请求的 host / 起止时间记进 `window.__netHits`，driver 用它量"首个回包"到底多快。
   */
  const JMSTUB = /[?&]jmstub=1/.test(location.search);
  const HOST2 = "mock2.jm.local";
  /**
   * 桌面更新桥的假实现（v3.16，只在 `?jmupd=desktop` 时注入）。
   *
   * 为什么需要它：`isDesktop` 是**模块加载期**读一次 `window.__jmDesktop` 的常量，
   * 驱动跑起来之后再改就晚了 —— 所以只能在桩这一层（页面脚本之前注入）开关。
   * 这个假桥读的是驱动设的 `window.__ghRelease`，于是两种模式共用同一套驱动断言；
   * 它多给的一段是 `act()`：能真的走完 downloading(60%) → downloaded，
   * 于是"进度条"与"立即安装"这两个只有桌面链路才有的状态在 e2e 里也能被钉住。
   */
  if (/desktop/.test(JMUPD)) {
    window.__jmDesktop = true;
    const rel = () => window.__ghRelease;
    const mk = (phase, extra) => Object.assign({
      mode: "nsis", phase, currentVersion: "2.2.7", latestVersion: "", latestNotes: "",
      assetUrl: "", percent: 0, transferred: 0, total: 0, error: ""
    }, extra || {});
    let push = () => {};
    window.jmUpdate = {
      onState(cb) { push = cb; return () => { push = () => {}; }; },
      async check() {
        const r = rel();
        push(mk("checking"));
        await new Promise((res) => setTimeout(res, 60));
        if (!r || r === "fail") { const s = mk("error", { error: "桩：网络失败" }); push(s); return s; }
        const v = String(r.tag_name || "").replace(/^v/i, "");
        const s = mk("available", { latestVersion: v, latestNotes: String(r.body || "") });
        push(s);
        return s;
      },
      async act() {
        await new Promise((res) => setTimeout(res, 60));
        push(mk("downloading", { percent: 60, transferred: 44000000, total: 73000000 }));
        await new Promise((res) => setTimeout(res, 60));
        const s = mk("downloaded", { percent: 100 });
        push(s);
        return s;
      }
    };
  }
  try {
    // ?jmstub=1 时多一条线路；默认仍只有「線路1」一条，选线/测速行为与改造前逐字一致。
    const jm3Server = JMSTUB ? [[HOST, "線路1"], [HOST2, "線路2"]] : [[HOST, "線路1"]];
    localStorage.setItem("jmclient.hostcfg.v1", JSON.stringify({ ts: Date.now(), cfg: { Setting: [HOST], Server: [HOST], jm3_Server: jm3Server } }));
    localStorage.setItem("jmclient.autoSelect.v1", JSON.stringify({ host: HOST, shunt: "1", ts: Date.now() }));
    localStorage.setItem("jmclient.tosAccepted.v1", "1");
    // 更新驱动的「升级场景」：把"看过的版本"写成一个更老的版本 → 应用判定为升级、弹更新日志。
    // ⚠️ 默认**什么都不写**：全新 profile 在应用侧就是"全新安装"（`changelogDecision` 的 seed 态），
    //    它自己就不会弹日志 —— 这正是 14 支老驱动不被遮罩打扰的原因，别在这里补一个"当前版本"。
    if (/upgrade/.test(JMUPD)) {
      localStorage.setItem("jmclient.version.seen", JSON.stringify({ version: "0.0.1", at: 1 }));
    }
    // 主题默认锁浅色：e2e 断言都基于浅色。
    // ?e2edark=<任意值> 时不写，让 App 走「首次启动跟随系统偏好」那条路径（配合 harness 的 E2E_DARK=1）。
    if (!/[?&]e2edark=/.test(location.search)) localStorage.setItem("jmclient.theme", "light");
    // ?e2epaid=1：种一个已登录会话，用于验证付费购买闭环（购买入口只在登录后出现）
    if (location.search.includes("e2epaid=1")) {
      localStorage.setItem("jwttoken", JSON.stringify("paid-token"));
      localStorage.setItem("memberInfo", JSON.stringify({ uid: 9, username: "tester", coin: 9999, level: 3, exp: 100 }));
      localStorage.setItem("authExpiry", String(Date.now() + 3600000));
    }
    // ?e2eauth=1：种一个「有 token 但本地有效期已过」的会话，用于验证登录态判据一致性
    if (location.search.includes("e2eauth=1")) {
      localStorage.setItem("jwttoken", JSON.stringify("stale-token"));
      localStorage.setItem("memberInfo", JSON.stringify({ uid: 7, username: "旧资料", coin: 1 }));
      localStorage.setItem("authExpiry", String(Date.now() - 60000));
      localStorage.setItem("memberAccount", JSON.stringify({ username: "tester", password: "pw" }));
    }
  } catch (e) {}
  window.__reqs = [];
  // 用 DOM Touch 事件模拟手指（React 的 onTouchStart/Move/End 能收到）
  window.__jmTouch = (type, x, y) => {
    const target = document.elementFromPoint(x, y) || document.body;
    const mk = (cx, cy) => new Touch({ identifier: 1, target, clientX: cx, clientY: cy, pageX: cx, pageY: cy });
    const list = type === "touchEnd" ? [] : [mk(x, y)];
    const ev = new TouchEvent(type, { bubbles: true, cancelable: true, touches: list, targetTouches: list, changedTouches: [mk(x, y)] });
    target.dispatchEvent(ev);
  };
  window.__errs = [];
  window.addEventListener("error", (e) => { try { window.__errs.push(String(e.message || e.error) + " @" + String(e.filename || "").split("/").pop() + ":" + e.lineno); } catch (x) {} });
  window.addEventListener("unhandledrejection", (e) => { try { window.__errs.push("rej: " + ((e.reason && (e.reason.message || String(e.reason))) || "?")); } catch (x) {} });
  const mk = (prefix, n, author) => Array.from({ length: n }, (_, i) => ({ id: prefix + i, name: prefix + "-作品" + i, author, update_at: "2026-01-01" }));
  // 连载桩：真实接口里「话级 payload 的 author/description 为空」，书级（id = series_id）才有
  const SERIES_BOOK = "900001";
  const SERIES_CHAPTERS = [{ id: "900001", name: "", sort: "1" }, { id: "900002", name: "第2话", sort: "2" }, { id: "900003", name: "第3话", sort: "3" }];
  const isSeriesId = (id) => /^90000[123]$/.test(String(id));
  const seriesDetail = (id) => {
    const isBook = String(id) === SERIES_BOOK;
    const ch = SERIES_CHAPTERS.find((c) => c.id === String(id));
    return {
      id, name: isBook ? "连载书A" : "连载书A-" + (ch ? ch.name : ""),
      author: isBook ? ["作者甲", "作者乙"] : [],
      tags: isBook ? ["韩漫", "完结", "巨乳"] : ["巨乳"],
      description: isBook ? "连载简介文本" : "",
      actors: [], related_list: [], total_photos: isBook ? 5905 : 47,
      series: SERIES_CHAPTERS, series_id: SERIES_BOOK, price: "", purchased: false
    };
  };
  // 简介故意给长文：窄屏下会被 -webkit-line-clamp:2 截断，用来验证「展开/收起」真的出现且能展开
  const LONG_DESC = "简介文本" + "这是一段足够长的简介，用来验证详情页在窄屏下会把简介折叠成两行，并且提供展开入口；如果按字符数猜阈值，四十到六十字之间的简介会被静默截断，所以这里用真实溢出检测。".repeat(2);
  // 付费专辑桩：详情页必须显示应付金额；购买成功后按钮要让位给「立即阅读」
  const PAID_AID = "70001";
  const PAID_PRICE = 30;
  const detail = (id) => ({ id, name: "详情" + id, author: ["作者甲", "作者乙"], tags: ["巨乳", "無修正", "中文"], actors: ["登场甲", "登场乙"], related_list: mk("REL", 3, "作者甲"), total_photos: 42, description: LONG_DESC, series: [], price: "", purchased: false });
  /**
   * 书级详情桩（aid=910001）：这本书的 **id 不是任何一话** —— 库里按书 id 打开的连载卡片
   * 就是这种形态（docs/28：封面/简介/目录只能从书 id 取）。用它守住"点立即阅读要落到一话"。
   */
  const BOOKISH = "910001";
  const BOOKISH_CHAPTERS = [{ id: "910011", name: "", sort: "1" }, { id: "910012", name: "第2话", sort: "2" }];
  const bookishDetail = (id) => {
    const isBook = String(id) === BOOKISH;
    const ch = BOOKISH_CHAPTERS.find((c) => c.id === String(id));
    return {
      id, name: isBook ? "书级连载B" : "书级连载B-" + (ch ? ch.name : ""),
      author: ["作者丙"], tags: ["韩漫"], actors: [], related_list: [], total_photos: 120,
      description: "书级详情的简介（id 不是任何一话）",
      series: BOOKISH_CHAPTERS, series_id: BOOKISH, price: "", purchased: false
    };
  };
  const json = (data) => new Response(JSON.stringify({ code: 200, data }), { status: 200, headers: { "content-type": "application/json" } });
  // 1x1 PNG：缓存中心/阅读器会真实 fetch 图片，桩必须给回可缓存响应（cachePage 要求 resp.ok）
  const PNG = (() => {
    const b = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==");
    const a = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
    return a;
  })();
  const img = () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });

  // ── 网络故障注入控制面（仅 ?jmstub=1 安装；默认不装 = 对既有套件零影响）──────────────
  // driver-net 的用法：把「当前线路」注入成 4s 延迟 + 永久断开（抛 TypeError 模拟网络层断开；
  // 不能用 HTTP 500 —— 应用把 5xx 当"服务端已答复"，走的是另一些分支），备份线路注入 20ms，
  // 然后打一次真实业务 GET，看首个回包是不是 ~300ms（hedge 抢在死线路超时前回来）。
  // 匹配规则：pattern 含 "://" 或 "/" → 按完整 URL 子串；否则按 host（精确或子域后缀）。
  // 只作用于**业务请求**：图片/脚本/样式/清单等静态资源后缀直接跳过（不同时拖慢桩自己的响应）。
  const NET_DELAY = [];
  const NET_FAIL = [];
  const netMatch = (pattern, url, host) => {
    const p = String(pattern || "");
    if (!p) return false;
    if (p.includes("://") || p.includes("/")) return url.includes(p);
    return host === p || host.endsWith("." + p);
  };
  let netStub = null;
  if (JMSTUB) {
    const drop = (list, pattern) => {
      for (let i = list.length - 1; i >= 0; i--) if (list[i].pattern === String(pattern || "")) list.splice(i, 1);
    };
    netStub = {
      /** 本环境线路表里的两条 host（driver 拿另一条当备份线路） */
      hosts: () => [HOST, HOST2],
      setHostDelay(pattern, ms) {
        drop(NET_DELAY, pattern);
        const n = Number(ms);
        if (pattern && n > 0) NET_DELAY.push({ pattern: String(pattern), ms: n });
        return netStub;
      },
      /** times = Infinity 永久失败；有限值 = 只失败接下来 N 次（"失败"在延迟之后才消耗） */
      setHostFail(pattern, times = Infinity) {
        drop(NET_FAIL, pattern);
        const n = times === Infinity ? Infinity : Math.max(1, Math.floor(Number(times) || 1));
        if (pattern) NET_FAIL.push({ pattern: String(pattern), times: n, used: 0 });
        return netStub;
      },
      clear() { NET_DELAY.length = 0; NET_FAIL.length = 0; return netStub; },
      /** 只读诊断：注入后某条 URL 到底会命中什么（driver 失败时把结果打进日志） */
      explain(target) {
        const u = new URL(target, location.href);
        const d = NET_DELAY.find((r) => netMatch(r.pattern, u.href, u.hostname));
        const f = NET_FAIL.find((r) => netMatch(r.pattern, u.href, u.hostname) && (r.times === Infinity || r.used < r.times));
        return { host: u.hostname, delayMs: d ? d.ms : 0, fail: Boolean(f) };
      }
    };
    // 业务请求观测：driver 用 end-start 以及"注入后的首个 ok"算首个回包时间。
    window.__netHits = [];
    window.__netStub = netStub;
  }

  // ?e2ecache=1：预置「已缓存 2 话的连载书」——localStorage 队列 + IndexedDB 元数据 + Cache API 图片
  // 必须在 App 模块初始化前写入（cacheTasks 在模块顶层读 localStorage）
  if (location.search.includes("e2ecache=1")) {
    const BOOK = SERIES_BOOK;
    const pages = (n) => Array.from({ length: n }, (_, i) => ({
      page: i + 1, image: "https://mock.jm.local/media/photos/" + BOOK + "/" + String(i + 1).padStart(3, "0") + ".webp?v=1",
      name: String(i + 1).padStart(3, "0")
    }));
    try {
      localStorage.setItem("jmclient.cacheTasks.v2", JSON.stringify([
        { id: "900001", bookId: BOOK, title: "连载书A", chapterName: "", sort: 1, author: "作者甲/作者乙", category: "韩漫", cover: "https://mock.jm.local/media/albums/900001_3x4.jpg?v=1", scrambleId: 0, total: 4, done: 4, status: "done", error: "", updatedAt: Date.now() },
        { id: "900002", bookId: BOOK, title: "连载书A", chapterName: "第2话", sort: 2, author: "作者甲/作者乙", category: "韩漫", cover: "", scrambleId: 0, total: 4, done: 4, status: "done", error: "", updatedAt: Date.now() - 1000 }
      ]));
      localStorage.setItem("jmclient.seriesMap.v1", JSON.stringify({ "900001": BOOK, "900002": BOOK, "900003": BOOK }));
    } catch (e) {}
    window.__seedDone = (async () => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open("jm-offline", 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains("books")) d.createObjectStore("books", { keyPath: "bookId" });
          if (!d.objectStoreNames.contains("chapters")) d.createObjectStore("chapters", { keyPath: "chapterId" }).createIndex("bookId", "bookId");
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const put = (store, val) => new Promise((res, rej) => {
        const t = db.transaction(store, "readwrite");
        t.objectStore(store).put(val);
        t.oncomplete = () => res(true);
        t.onerror = () => rej(t.error);
      });
      await put("books", {
        bookId: BOOK, name: "连载书A", author: ["作者甲", "作者乙"], tags: ["韩漫", "完结"],
        description: "连载简介文本", cover: "https://mock.jm.local/media/albums/900001_3x4.jpg?v=1",
        chapters: SERIES_CHAPTERS.map((c) => ({ id: c.id, name: c.name, sort: Number(c.sort) })), updatedAt: Date.now()
      });
      for (const id of ["900001", "900002"]) {
        const ch = SERIES_CHAPTERS.find((c) => c.id === id);
        await put("chapters", {
          chapterId: id, bookId: BOOK, name: ch.name, sort: Number(ch.sort), scrambleId: 0,
          total: 4, pages: pages(4), cachedAt: Date.now()
        });
        const c = await caches.open("jm-offline-" + id);
        for (const p of pages(4)) await c.put(p.image, img());
        await c.put("https://mock.jm.local/media/albums/900001_3x4.jpg?v=1_cover_", img());
      }
      // 第3话只留一个「空 cache」：模拟历史版本 caches.open 的副作用（没有页条目，不应算已缓存）
      await caches.open("jm-offline-900003");
      return true;
    })();
  }

  // 原始 fetch 实现；?jmstub=1 时在它外面再包一层观测/注入（默认原样挂到 window.fetch）。
  const rawFetch = async (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const u = new URL(url, location.href);
    const p = u.pathname.replace(/^\//, "");
    // 请求方法 / 表单字段（注册等 POST 用例要断言真实入参）
    const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    let fields = {};
    try {
      const body = init && init.body;
      if (body instanceof FormData) fields = Object.fromEntries([...body.entries()].map(([k, v]) => [k, String(v)]));
      else if (typeof body === "string") fields = Object.fromEntries(new URLSearchParams(body));
      else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) fields = Object.fromEntries(body);
    } catch { /* 忽略 */ }
    // 失败注入：window.__failMap[path] = n → 该路径接下来 n 次请求直接抛网络错误（刷新失败的回归用）
    const failMap = window.__failMap || (window.__failMap = {});
    if (failMap[p] > 0) { failMap[p] -= 1; throw new TypeError("Failed to fetch"); }
    // 延迟注入：window.__delayMap[path] = ms → 该路径的请求先等这么久再回。
    // 与上面那条"失败注入"是同一族手段。**为什么必须要有它**：桩是秒回的，而"正在加载"
    // 这一类回归（骨架屏/加载态）只有在加载窗口里才看得见 —— 秒回时骨架可能一帧都没画出来
    // 就已经被内容替换掉了，于是"骨架根本不画"的 bug 在测试里照样是绿的。
    const delayMap = window.__delayMap || (window.__delayMap = {});
    // 键既可以是路径（"album"），也可以是「路径?id」（"album?900001"）——后者用来只拖慢
    // **连载的书级补全**那次请求，验证"话级回包一到就开读、不等书级"。
    const delayKey = p + "?" + String(u.searchParams.get("id") || u.searchParams.get("aid") || "");
    const delayMs = Number(delayMap[delayKey] || delayMap[p] || 0);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    // ── GitHub Releases：更新提示的桩（v3.16）────────────────────────────
    // ⚠️ **默认必须返回失败**：这是个全局的 fetch 桩，42 支别的驱动都在用它 ——
    //    如果默认回一个"有新版"的 Release，那些驱动的首页会在 1.5s 后弹出更新提示
    //    （静默检查是应用自己的行为，拦不住），它们的断言会被这个浮层搅乱。
    //    所以只有显式设了 `window.__ghRelease` 的驱动才会看到"有新版本"。
    if (u.hostname === "api.github.com" && /\/releases\/latest$/.test(u.pathname)) {
      const rel = window.__ghRelease;
      // 诊断用：更新驱动要能证明"这次检查真的打到了 GitHub、拿到的是哪个 tag"
      window.__ghHits = (window.__ghHits || 0) + 1;
      window.__ghLastTag = rel && rel !== "fail" ? String(rel.tag_name || "") : "(fail)";
      if (!rel || rel === "fail") return new Response("stub: no release", { status: 404 });
      // ⚠️ 不能用上面那个 `json()`：它包的是**JM 接口的** `{code,data}` 封套，
      //    而 GitHub 的 `/releases/latest` 是**裸对象**（`rel.tag_name` 直接在顶层）。
      //    用错了的表现是"永远查不到新版本"（tag_name 为 undefined → 当成已是最新），
      //    而且不会报错 —— 正是那种"看起来绿、其实什么都没测"的坑。
      return new Response(JSON.stringify(rel), { status: 200, headers: { "content-type": "application/json" } });
    }
    // 图片：图源1 的图床刻意慢 300ms，用于验证「更快的源」自动选中更快的那一个
    if (/\.(jpg|jpeg|png|webp)$/i.test(u.pathname)) {
      if (u.hostname.startsWith("mock-img1")) await new Promise((r) => setTimeout(r, 300));
      return img();
    }
    if (p === "setting") {
      const shunt = u.searchParams.get("app_img_shunt") || "";
      // `?jmcover=1`：默认档位给一个非空 img_host（默认是空串 = 列表封面根本不发请求）。
      // 用来验证「封面 URL 拼得出来 / 预热与降采样有没有发生」（driver-prewarm.js、driver-cover.js）
      const fallback = location.search.includes("jmcover=1") ? "https://mock.jm.local" : "";
      const host = shunt === "1" ? "mock-img1.jm.local" : shunt === "2" ? "mock-img2.jm.local" : fallback;
      return json({ version: "1", test_version: "1", jm3_version: "2.1.7", ipcountry: "CN", ad_cache_version: 1, float_ad: false, is_cn: 1, cn_base_url: "", base_url: "", main_web_host: "", img_host: host, app_shunts: [{ key: "1", title: "图源1" }, { key: "2", title: "图源2" }] });
    }
    if (p === "random_recommend") { window.__reqs.push({ path: p }); return json(mk("A", 8, "作者甲")); }
    // /latest 返回 AlbumSummary[]（80 条/页），首页「最新」分段 + 无限滚动用
    if (p === "latest") { const pg = u.searchParams.get("page") || "1"; window.__reqs.push({ path: p, page: pg }); return json(mk("L" + pg + "-", 8, "作者甲")); }
    if (p === "hot_tags") return json(["热词1", "热词2"]);
    // 官方注册：入参 {username,email,password,password_confirm,gender}，响应 {status,msg,errors[]}
    // （真实响应形状来自 2026-09-11 对官方 register 的只读探针）
    if (p === "register") {
      window.__reqs.push({ path: p, method, fields });
      if (!fields.gender) return json({ type: "", status: "fail", msg: "请选择您的性别", errors: ["请选择您的性别"] });
      if (!fields.email) return json({ type: "", status: "fail", msg: "电子邮件字段不能为空!", errors: ["电子邮件字段不能为空!"] });
      return json({ type: "", status: "ok", msg: "注册成功" });
    }
    if (p === "login") { window.__reqs.push({ path: p }); return json({ jwttoken: "fresh-token", uid: 7, username: "tester", coin: 42, level: 3, exp: 100 }); }
    if (p === "tasks" || p === "daily") { window.__reqs.push({ path: p }); return json({ list: [] }); }
    if (p === "payment") return json({ plans: [{ key: "p1", name: "月卡", price: 1, days: 30 }], pay_methods: [], uid: 1, orders: [], web_host: "", checkout: "" });
    if (p === "ad_content_all") return json({});
    if (p === "categories") return json({
      categories: [{ id: 1, slug: "doujin", name: "同人", sub_categories: [{ id: 11, slug: "cg", name: "CG" }] }, { id: 2, slug: "hanman", name: "韩漫" }],
      // blocks 实测结构：{ title, content: string[] }（简中）
      blocks: [
        { title: "主题A漫", content: ["剧情向", "校园", "纯爱", "人妻"] },
        { title: "角色 / 扮演", content: ["御姐", "熟女", "巨乳"] },
        { title: "特殊PLAY", content: ["群交", "足交", "SM"] },
        { title: "其他", content: ["CG集", "重口"] }
      ]
    });
    if (p === "categories/filter") { window.__reqs.push({ path: p, c: u.searchParams.get("c"), o: u.searchParams.get("o"), page: u.searchParams.get("page") }); return json({ content: mk("CAT", 5, "作者甲"), total: 5 }); }
    if (p === "week") return json({ categories: [{ id: 11, time: "2026 W36" }, { id: 10, time: "2026 W35" }], type: [{ id: "", title: "全部" }, { id: 1, title: "同人" }] });
    if (p === "week/filter") { window.__reqs.push({ path: p, id: u.searchParams.get("id"), type: u.searchParams.get("type"), page: u.searchParams.get("page") }); return json({ list: mk("WK", 6, "作者甲"), total: 6 }); }
    // 收藏：官方 POST /favorite {aid} 是切换，服务端用 type=add|remove 回话（官方前端即如此）
    if (p === "favorite" && method === "POST") {
      const fav = (window.__fav = window.__fav || new Set());
      const aid = String(fields.aid || "");
      const had = fav.has(aid);
      if (had) fav.delete(aid); else fav.add(aid);
      window.__reqs.push({ path: p, method, aid, type: had ? "remove" : "add" });
      return json({ status: "ok", type: had ? "remove" : "add", msg: had ? "已取消收藏" : "收藏成功" });
    }
    if (p === "favorite") return json({ list: [], folder_list: [], total: 0, count: 0 });
    if (p === "album") {
      const id = u.searchParams.get("id");
      window.__reqs.push({ path: p, id });
      const d = isSeriesId(id) ? seriesDetail(id) : (String(id) === BOOKISH || BOOKISH_CHAPTERS.some((c) => c.id === String(id))) ? bookishDetail(id) : detail(id);
      // 收藏态由 /favorite 的开关驱动，便于 e2e 验证「收藏 → 取消收藏」往返
      d.is_favorite = Boolean(window.__fav && window.__fav.has(String(id)));
      // 付费桩（aid=70001）：购买前 purchased 为假值，购买后返回**非空字符串 "0"** ——
      // 这正是官方语义里"已购"的形态之一（官方 Detail.tsx:200 `purchased || purchased === ""`），
      // 用来守住「买完按钮要变成阅读、且重进详情依旧」这条回归。
      if (String(id) === PAID_AID) {
        d.price = String(PAID_PRICE);
        d.purchased = window.__paid ? "0" : false;
      }
      return json(d);
    }
    // 购买付费漫画：真实接口是 POST /coin_buy_comics {id}，成功回 {status:"ok", msg}
    if (p === "coin_buy_comics") {
      window.__reqs.push({ path: p, method, id: fields.id });
      if (String(fields.id) !== PAID_AID) return json({ status: "fail", msg: "商品不存在" });
      if (window.__paid) return json({ status: "fail", msg: "您已經購買過了" });
      window.__paid = true;
      return json({ status: "ok", msg: "購買成功" });
    }
    if (p === "comic_read") { window.__reqs.push({ path: p, id: u.searchParams.get("id") }); return json({ id: u.searchParams.get("id"), name: "读取测试", scramble_id: 0, images: [{ page: 1, image: "https://mock.jm.local/1.jpg", name: "001" }, { page: 2, image: "https://mock.jm.local/2.jpg", name: "002" }] }); }
    // 评论：按真实接口的形状分页 —— 每页 10 条，total 是总数（实测 aid=283429 为 478）。
    // 原来的桩永远返回 { list: [] }，等于评论区分页从来没被端到端测过。
    if (p === "forum") {
      const aid = u.searchParams.get("aid");
      const page = Number(u.searchParams.get("page") || 1);
      window.__reqs.push({ path: p, aid, page });
      const TOTAL = Number(window.__forumTotal ?? 478);
      const SIZE = 10;
      const start = (page - 1) * SIZE;
      const list = [];
      for (let i = 0; i < SIZE && start + i < TOTAL; i++) {
        const n = start + i + 1;
        list.push({
          CID: 100000 + n,
          AID: aid,
          nickname: "读者" + n,
          content: "<p>第 " + n + " 条评论</p>",
          update_at: "2026-09-13",
          spoiler: n % 7 === 0 ? 1 : 0
        });
      }
      // 如实模拟真实服务端的怪癖：请求超出范围的 page 时把**第一页原样返回**
      // （实测 aid=1472364 total=1，page=2/3 回来的还是同一条 CID）。
      // 客户端必须靠 CID 去重 + 收敛 total 才不会重复条目、不会无限点下去。
      if (list.length === 0 && TOTAL > 0) {
        for (let i = 0; i < SIZE && i < TOTAL; i++) {
          const n = i + 1;
          list.push({ CID: 100000 + n, AID: aid, nickname: "读者" + n, content: "<p>第 " + n + " 条评论</p>", update_at: "2026-09-13", spoiler: 0 });
        }
      }
      return json({ list, total: TOTAL });
    }
    if (p === "search") {
      const q = u.searchParams.get("search_query") || "";
      const type = u.searchParams.get("search_type") || "";
      const page = Number(u.searchParams.get("page") || 1);
      window.__reqs.push({ path: p, q, type, page, o: u.searchParams.get("o") });
      const prefix = (type === "author" ? "AU" : "TG") + q + "-p" + page + "-";
      return json({ total: 10000, content: mk(prefix, 6, q) });
    }
    window.__reqs.push({ path: p, url: u.href.slice(0, 80) });
    return json([]);
  };

  if (!netStub) {
    window.fetch = rawFetch;
  } else {
    // 静态资源（图片/脚本/样式/清单）不参与注入：driver-net 只针对业务接口拓扑。
    const STATIC_RE = /\.(?:js|mjs|css|map|json|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf)$/i;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const u = new URL(url, location.href);
      const hit = {
        host: u.hostname,
        path: u.pathname.replace(/^\//, ""),
        method: String((init && init.method) || "GET").toUpperCase(),
        url: u.href.slice(0, 120),
        start: Date.now(),
        end: 0,
        ok: false,
        err: "",
        delayMs: 0,
        failed: false
      };
      window.__netHits.push(hit);
      if (window.__netHits.length > 300) window.__netHits.splice(0, window.__netHits.length - 300);
      try {
        if (!STATIC_RE.test(u.pathname)) {
          // 先延迟、后失败：主线路必须"挂着不回"（不是立刻抛），hedge 才有机会在 hedgeDelay 后并发备份。
          const delayRule = NET_DELAY.find((r) => netMatch(r.pattern, u.href, u.hostname));
          if (delayRule) {
            hit.delayMs = delayRule.ms;
            await new Promise((r) => setTimeout(r, delayRule.ms));
          }
          const failRule = NET_FAIL.find((r) => netMatch(r.pattern, u.href, u.hostname) && (r.times === Infinity || r.used < r.times));
          if (failRule) {
            failRule.used += 1;
            hit.failed = true;
            hit.end = Date.now();
            throw new TypeError("netstub fail");
          }
        }
        const resp = await rawFetch(input, init);
        hit.ok = true;
        hit.end = Date.now();
        return resp;
      } catch (e) {
        if (!hit.end) hit.end = Date.now();
        if (!hit.err) hit.err = String((e && e.message) || e);
        throw e;
      }
    };
  }
})();
