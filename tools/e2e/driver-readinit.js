// 阅读器初始化速度：详情页停留 >0.6s 后应当已经**预取**了正文，
// 点「立即阅读」不再多发一次 /comic_read（阅读器直接出图）。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (el) => (el ? (el.textContent || "").trim() : "");
  const waitUntil = async (fn, timeout = 15000, label = "condition") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(50); }
    throw new Error("waitUntil timeout: " + label);
  };
  const waitFor = async (sel, timeout) => { await waitUntil(() => !!q(sel), timeout, sel); return q(sel); };

  window.__reqs = window.__reqs || [];
  const of = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    if (u.indexOf("comic_read") >= 0) {
      const id = new URL(u, location.href).searchParams.get("id");
      window.__reqs.push({ path: "comic_read", id, at: Date.now() });
      const images = [1, 2, 3, 4].map((n) => ({ page: n, image: "https://mock.jm.local/" + id + "/" + n + ".jpg", name: String(n).padStart(3, "0") }));
      const body = { code: 200, data: { id, name: "预取测试", scramble_id: 0, images } };
      // 700ms 模拟真实网络：有预取时这 700ms 发生在详情页，不在"点阅读之后"
      return sleep(700).then(() => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return of(input, init);
  };

  (await waitFor(".age-confirm", 20000)).click();
  await waitFor(".list-item", 20000);
  q(".list-item").click();
  await waitFor(".page-push .card h2", 20000);

  // 详情页停留 1.3s（真实用户远不止）：预取应当已经发出去并回来了
  await sleep(1300);
  const prefetched = window.__reqs.filter((r) => r.path === "comic_read").length;

  const readBtn = qa(".page-push button").find((b) => txt(b) === "立即阅读");
  if (!readBtn) throw new Error("详情页没有立即阅读");
  const t0 = Date.now();
  readBtn.click();
  await waitFor(".reader-toolbar", 8000);
  await waitUntil(() => qa(".reader-cont img.jm-page").length > 0, 8000, "阅读器出图");
  const msToFirst = Date.now() - t0;
  const after = window.__reqs.filter((r) => r.path === "comic_read").length;

  log.push({ step: "prefetch", prefetched, afterClick: after, extraRequests: after - prefetched, msToFirstPage: msToFirst });
  if (prefetched < 1) throw new Error("详情页停留 1.3s 后没有预取正文（comic_read = 0）");
  if (after - prefetched > 0) throw new Error("点立即阅读时又发了一次 comic_read（预取没被兑现）");
  if (msToFirst > 800) throw new Error("有预取但首图仍用了 " + msToFirst + "ms（>800ms）");

  // ---- 手快（比 600ms 的预取还快）：也只许一次 comic_read ----
  // 点阅读时应当撤销预取定时器；否则 600ms 后它会为同一话再发一次（白花一次完整页列表）。
  const back = () => window.dispatchEvent(new CustomEvent("jm:back", { detail: { consumed: false } }));
  back();                                   // 阅读器 → 详情
  await waitFor(".page-push h2", 8000);
  await sleep(200);
  back();                                   // 详情 → 首页
  await waitFor(".list-item", 8000);
  await sleep(400);

  const beforeFast = window.__reqs.filter((r) => r.path === "comic_read").length;
  q(".list-item").click();
  await waitFor(".page-push h2", 15000);     // 话级回包一到就有按钮（此刻预取还没到点）
  const fastBtn = qa(".page-push button").find((b) => /阅读/.test(txt(b)));
  if (!fastBtn) throw new Error("手快用例：详情页没有阅读按钮");
  fastBtn.click();
  await waitFor(".reader-toolbar", 8000);
  await sleep(1200);                         // 越过 600ms 预取时点
  const deltaFast = window.__reqs.filter((r) => r.path === "comic_read").length - beforeFast;
  log.push({ step: "fast-click", comicReadDelta: deltaFast });
  if (deltaFast > 1) {
    throw new Error("点阅读比预取快时，comic_read 发了 " + deltaFast + " 次（应只 1 次：预取定时器没撤销）");
  }
  return log;
})()
