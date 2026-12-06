// 缓存封面回归：整话缓存完成后，封面到底有没有真的落盘？
//
// 这个盲区此前没有任何覆盖：native 侧的 `cacheCover` 只在「整话全部成功」的那一次调用，
// 失败又是完全静默的（download 返回 null 直接 return），所以「有缓存没封面」可以完全不报错。
// 这里在 web 后端上把链路走一遍，判据是**存储里真有封面条目**，而不是"代码里调用了函数"。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (el) => (el ? (el.textContent || "").trim() : "");
  const waitUntil = async (fn, timeout = 12000, label = "condition") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(60); }
    throw new Error("waitUntil timeout: " + label);
  };
  const waitFor = async (sel, timeout) => { await waitUntil(() => !!q(sel), timeout, sel); return q(sel); };
  const waitGone = (sel, timeout) => waitUntil(() => !q(sel), timeout, "gone " + sel);
  const btn = (text) => {
    const b = qa("button").find((x) => txt(x) === text);
    if (!b) throw new Error("button not found: " + text + " / have: " + qa("button").map(txt).join(","));
    return b;
  };
  const btnStarts = (prefix) => {
    const b = qa("button").find((x) => txt(x).startsWith(prefix));
    if (!b) throw new Error("button not found (prefix): " + prefix);
    return b;
  };
  const tasks = () => { try { return JSON.parse(localStorage.getItem("jmclient.cacheTasks.v2") || "[]"); } catch (e) { return []; } };

  (await waitFor(".age-confirm")).click();
  await waitFor(".list-item");
  await sleep(600);

  // 从详情 → 阅读器（这条路径才会带 meta.cover）
  window.dispatchEvent(new CustomEvent("jm:openAid", { detail: "900002" }));
  await waitFor(".page-push h2");
  await sleep(1200);
  btn("立即阅读").click();
  await waitFor(".reader-wrap");
  await sleep(700);

  // 入队前先看任务里 cover 是空还是有值（有值才说明上游把封面传下来了）
  log.push({ step: "before-enqueue", tasks: tasks().map((t) => ({ id: t.id, cover: t.cover })) });

  btn("缓存").click();
  await waitFor(".reader-sheet");
  btn("全选").click();
  await sleep(200);
  btnStarts("确认开始缓存").click();
  await waitGone(".reader-sheet", 20000);
  await waitUntil(() => !qa(".reader-toolbar button").some((b) => /缓存中/.test(txt(b))), 25000, "cache task done");
  await sleep(800);

  const done = tasks();
  log.push({
    step: "after-done",
    tasks: done.map((t) => ({ id: t.id, status: t.status, done: t.done, total: t.total, cover: t.cover, error: t.error }))
  });

  // 存储侧实证：Cache API 里有没有 `_cover_` 条目，以及它是不是落在对应话的 cache 名里
  const inspected = [];
  try {
    const names = await caches.keys();
    for (const n of names) {
      if (!/jm-offline-/.test(n)) continue;
      const c = await caches.open(n);
      const keys = (await c.keys()).map((k) => k.url);
      inspected.push({
        cache: n,
        pages: keys.filter((u) => !u.includes("_cover_")).length,
        covers: keys.filter((u) => u.includes("_cover_"))
      });
    }
  } catch (e) {
    inspected.push({ error: String(e) });
  }
  log.push({ step: "storage", caches: inspected });

  // 端到端：关掉阅读器 → 回详情 → 回首页 → 打开缓存中心 → 看封面 img 的 src
  const back = () => window.dispatchEvent(new CustomEvent("jm:back", { detail: { consumed: false } }));
  back();
  await sleep(700);
  back();
  await sleep(700);
  back();
  await sleep(900);

  const cacheBtn = qa("button").find((b) => /离线缓存|缓存中心/.test(txt(b)));
  let coverDiag = null;
  if (cacheBtn) {
    cacheBtn.click();
    await waitFor(".cache-page, .cache-center, .cm-page", 8000).catch(() => null);
    await sleep(1800);
    const imgs = qa(".thumb").filter((el) => el.tagName === "IMG");
    coverDiag = {
      imgCount: imgs.length,
      srcs: imgs.slice(0, 4).map((im) => (im.getAttribute("src") || "").slice(0, 48)),
      opacity: imgs.slice(0, 4).map((im) => getComputedStyle(im).opacity),
      fallbacks: qa(".thumb-fallback").slice(0, 4).map((el) => txt(el))
    };
  } else {
    coverDiag = { error: "找不到「离线缓存」入口", buttons: qa("button").map(txt).slice(0, 20) };
  }
  log.push({ step: "cache-center", ...coverDiag });

  log.push({ step: "final", errs: (window.__errs || []).slice(0, 5) });
  return log;
})()
