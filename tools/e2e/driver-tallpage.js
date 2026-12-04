// 实验：一话里混入"超长页"（高/宽 > 400%），看连续模式往下滚会不会被弹回。
// 只用于定位问题，不进 npm run e2e 的默认序列。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (el) => (el ? (el.textContent || "").trim() : "");
  const waitUntil = async (fn, timeout = 15000, label = "condition") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(60); }
    throw new Error("waitUntil timeout: " + label);
  };
  const waitFor = async (sel, timeout) => { await waitUntil(() => !!q(sel), timeout, sel); return q(sel); };

  const TOTAL = 14;
  const TALL_AT = 5;
  const makeBlob = (h) => new Promise((res) => {
    const c = document.createElement("canvas");
    c.width = 300; c.height = h;
    const g = c.getContext("2d");
    g.fillStyle = "#333"; g.fillRect(0, 0, 300, h);
    g.fillStyle = "#888"; g.fillRect(0, 0, 300, 24);
    c.toBlob((b) => res(URL.createObjectURL(b)), "image/png");
  });
  const urls = [];
  for (let i = 0; i < TOTAL; i++) urls.push(await makeBlob(i + 1 === TALL_AT ? 2400 : 420));
  const images = urls.map((u, i) => ({ page: i + 1, image: u, name: String(i + 1).padStart(3, "0") }));

  const of = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    if (u.indexOf("comic_read") >= 0) {
      const body = { code: 200, data: { id: "900001", name: "超长页测试", scramble_id: 0, images } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return of(input, init);
  };

  (await waitFor(".age-confirm", 20000)).click();
  await waitFor(".list-item", 20000);
  q(".list-item").click();
  await waitFor(".page-push .card h2", 20000);
  await sleep(1000);
  const readBtn = qa(".page-push button").find((b) => txt(b) === "立即阅读");
  if (!readBtn) throw new Error("没有立即阅读");
  readBtn.click();
  await waitFor(".reader-toolbar", 15000);
  await waitUntil(() => !!q("#jm-pg-1 img.jm-page"), 15000, "第1页挂出");

  const label = () => Number((txt(q(".reader-toolbar .rt-page")).split("/")[0] || "0").trim());
  const hOf = (n) => { const el = document.getElementById("jm-pg-" + n); return el ? Math.round(el.getBoundingClientRect().height) : -1; };
  const docH = () => document.documentElement.scrollHeight;

  await sleep(1200);
  log.push({ step: "enter", label: label(), y: Math.round(window.scrollY), docH: docH(), h5: hOf(TALL_AT), mounted: qa(".reader-cont img.jm-page").map((i) => i.dataset.page) });

  // 像用户一样一屏一屏往下滚（不是一次性 scrollTo），每步记录 y / 页码 / 高度
  const trace = [];
  for (let i = 0; i < 40; i++) {
    const before = Math.round(window.scrollY);
    window.scrollBy(0, 700);
    await sleep(160);
    const y = Math.round(window.scrollY);
    trace.push({ i, before, y, label: label(), h5: hOf(TALL_AT), ready5: !!q("#jm-pg-" + TALL_AT + "[data-ready]") });
    if (label() >= TOTAL) break;
  }
  log.push({ step: "scroll", trace });

  // 关键判据：有没有"滚下去又被弹回来"（y 明显回退）
  const regress = [];
  for (let i = 1; i < trace.length; i++) {
    if (trace[i].y < trace[i - 1].before - 50) regress.push({ at: trace[i].i, from: trace[i - 1].before, to: trace[i].y, label: trace[i].label });
  }
  log.push({ step: "summary", regress, finalLabel: label(), finalY: Math.round(window.scrollY), docH: docH() });
  return log;
})()
