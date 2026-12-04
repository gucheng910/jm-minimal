// 回归：列表位置记忆（docs/37）。
//
// 真机反馈「部分列表点进详情、退出后回到顶部」。两条独立成因都在这条用例里守着：
//   A. 位置只存在 ContentView 的 ref 里，而 App 按 tab 条件渲染 → 切一次 tab 就归零；
//   B. 恢复只在 rAF/120/400ms 补三次，真机列表慢一点就全部落空（scrollTo 被高度截断）。
//
// 覆盖：首页 / 分类 tab / 搜索 tab 的「详情往返」，以及跨 tab 往返（A 的直接判据）。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (el) => (el && el.textContent ? el.textContent.trim() : "");
  const waitFor = async (sel, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { const el = q(sel); if (el) return el; await sleep(50); }
    throw new Error("waitFor timeout: " + sel);
  };
  const waitUntil = async (fn, timeout = 15000, tag = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(50); }
    throw new Error("waitUntil timeout: " + tag);
  };
  const back = () => window.dispatchEvent(new CustomEvent("jm:back", { detail: { consumed: false } }));
  const de = document.documentElement;
  const maxScroll = () => Math.max(0, de.scrollHeight - de.clientHeight);
  const scrollTo = (y) => { window.scrollTo(0, Math.min(y, maxScroll())); return Math.round(window.scrollY); };
  const navBtn = (name) => qa(".bottom-nav .nav-item").find((b) => new RegExp(name).test(txt(b)));
  const onList = () => !!q(".list-item") && !q(".page-push");
  const visibleCard = () => qa(".list-item").find((el) => {
    const r = el.getBoundingClientRect();
    return r.top > 60 && r.bottom < window.innerHeight - 20;
  });
  const TOL = 8;
  const failures = [];

  const check = (tag, saved, after) => {
    log.push({ step: tag, saved, after });
    if (Math.abs(after - saved) > TOL) failures.push(tag + "：离开时 " + saved + "，回来 " + after);
  };

  /** 点一张视口内的卡片 → 详情 → 返回 → 校验位置 */
  const roundTrip = async (tag) => {
    const saved = Math.round(window.scrollY);
    const card = visibleCard();
    if (!card) { failures.push(tag + "：视口内没有卡片，用例无效"); return; }
    card.click();
    await waitFor(".page-push .card h2", 20000);
    await sleep(900);
    back();
    await sleep(1500);
    if (!onList()) { failures.push(tag + "：返回后没落在列表"); return; }
    check(tag, saved, Math.round(window.scrollY));
  };

  (await waitFor(".age-confirm")).click();
  await waitFor(".list-item");
  await sleep(1200);

  try {
    // ---- 首页：详情往返 ----
    scrollTo(500);
    await sleep(400);
    await roundTrip("home-detail-back");

    // ---- 分类 tab：详情往返 ----
    navBtn("分类").click();
    await sleep(2600);
    scrollTo(200);
    await sleep(400);
    const catY = Math.round(window.scrollY);
    await roundTrip("categories-detail-back");

    // ---- 搜索 tab：先搜一次（长列表），再详情往返 ----
    navBtn("搜索").click();
    await sleep(1500);
    const input = await waitFor(".searchbar input");
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setVal.call(input, "测试");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(120);
    q(".searchbar button").click();
    await waitUntil(() => qa(".list-item").length > 0, 20000, "搜索结果");
    await sleep(900);
    // 滚到底一次触发分页：长列表才覆盖得住"高度不够、恢复被截断"
    scrollTo(maxScroll());
    await sleep(1200);
    scrollTo(1200);
    await sleep(400);
    await roundTrip("search-detail-back");

    // ---- 跨 tab：首页 ↔ 分类 各记各的（A 的直接判据）----
    navBtn("首页").click();
    await sleep(2600);
    const homeBack = Math.round(window.scrollY);
    check("home-tab-back", 500, homeBack);

    navBtn("分类").click();
    await sleep(2600);
    const catBack = Math.round(window.scrollY);
    check("categories-tab-back", catY, catBack);
  } catch (e) {
    failures.push("DRIVER-ERROR：" + String((e && e.message) || e));
  }

  log.push({ errs: (window.__errs || []).slice(0, 5) });
  if (failures.length) throw new Error("列表位置没记住 => " + failures.join(" | "));
  return log;
})()
