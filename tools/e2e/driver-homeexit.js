// 回归：底栏「首页」的两副面孔（docs/37 §3）。
//
//   H1 详情页点底栏首页 → 只退出，回到列表**原位置**（不许刷新内容、不许回顶）
//   H2 列表页点底栏首页 → 仍按老行为：回顶 + 换一批随机推荐
//
// 修前 H1 会无条件 scrollTo(0,0) + loadRandom()，用户看到的就是"列表回到顶部"。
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
  const de = document.documentElement;
  const maxScroll = () => Math.max(0, de.scrollHeight - de.clientHeight);
  const homeBtn = () => qa(".bottom-nav .nav-item").find((b) => /首页/.test(txt(b)));
  const randCalls = () => (window.__reqs || []).filter((r) => r.path === "random_recommend").length;
  const failures = [];

  (await waitFor(".age-confirm")).click();
  await waitFor(".list-item");
  await sleep(1200);

  try {
    // ---- H1：列表滚一段 → 详情 → 点底栏首页 ----
    window.scrollTo(0, Math.min(500, maxScroll()));
    await sleep(400);
    const saved = Math.round(window.scrollY);
    const firstBefore = txt(q(".list-item"));
    const randBefore = randCalls();

    q(".list-item").click();
    await waitFor(".page-push .card h2", 20000);
    await sleep(900);
    homeBtn().click();
    await sleep(1600);

    const after = Math.round(window.scrollY);
    const backOnList = !!q(".list-item") && !q(".page-push");
    log.push({
      step: "H1-detail-home",
      saved, after, backOnList,
      randDelta: randCalls() - randBefore,
      sameFirst: txt(q(".list-item")) === firstBefore
    });
    if (!backOnList) failures.push("H1：点底栏首页后没回到列表");
    if (Math.abs(after - saved) > 8) failures.push("H1：位置没保留（" + saved + " → " + after + "）");
    if (randCalls() - randBefore > 0) failures.push("H1：只是为了退出详情，却重新拉了推荐内容");

    // ---- H2：列表页点底栏首页 → 回顶 + 刷新（老行为不许被改坏）----
    window.scrollTo(0, Math.min(400, maxScroll()));
    await sleep(400);
    const randBefore2 = randCalls();
    homeBtn().click();
    await sleep(1800);
    const after2 = Math.round(window.scrollY);
    log.push({ step: "H2-list-home", after: after2, randDelta: randCalls() - randBefore2 });
    if (after2 > 8) failures.push("H2：列表页点首页应回顶，实际 " + after2);
    if (randCalls() - randBefore2 < 1) failures.push("H2：列表页点首页应刷新推荐（没有新请求）");
  } catch (e) {
    failures.push("DRIVER-ERROR：" + String((e && e.message) || e));
  }

  log.push({ errs: (window.__errs || []).slice(0, 5) });
  if (failures.length) throw new Error(failures.join(" | "));
  return log;
})()
