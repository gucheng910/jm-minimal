// 书级详情 → 立即阅读：必须落到「具体一话」，且预取的正是那一话
//
// 守住的缺陷（真机反馈）：库里按**书 id** 打开的连载卡片（书 id 不是任何一话）点「立即阅读」，
// `/comic_read?id=<书 id>` 服务端回空 images，旧实现报"正文暂时没取到"，看起来就是"这本书读不了"。
//
// 桩 aid=910001：series=[910011(第1话), 910012(第2话)]，书 id 不在目录里。
// 断言链：
//   ① 进详情 → 预取的是 910011，**不许**拿 910001 去发 comic_read；
//   ② 点立即阅读 → 进阅读器，且不重复请求 910011（预取兑现）；
//   ③ 退出后目录标「在读」在 910011 上（详情快照确实落到了那一话）；
//   ④ 再进这本书 → 按钮变「继续阅读」（足迹按书合并，判据是"点下去真的读的那一话"）。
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
  const back = () => window.dispatchEvent(new CustomEvent("jm:back", { detail: { consumed: false } }));
  const readIds = () => (window.__reqs || []).filter((r) => r.path === "comic_read").map((r) => String(r.id));
  const actBtns = () => qa(".page-push .actrow button");
  const actLabels = () => actBtns().map(txt);
  const readBtn = () => actBtns().find((b) => /阅读/.test(txt(b)));

  (await waitFor(".age-confirm")).click();
  await waitFor(".list-item");
  await sleep(700);

  // ---- ① 书级详情（aid=910001） ----
  window.dispatchEvent(new CustomEvent("jm:openAid", { detail: "910001" }));
  await waitFor(".page-push h2");
  await sleep(1500); // 预取在详情落地 600ms 后发

  const first = { step: "book-detail", actions: actLabels(), reads: readIds(), title: txt(q(".page-push h2")) };
  log.push(first);
  if (first.reads.includes("910001")) {
    throw new Error("书 id 被拿去发 comic_read 了（那条请求永远拿不到正文）：" + JSON.stringify(first.reads));
  }
  if (!first.reads.includes("910011")) {
    throw new Error("详情页没有预取第 1 话 910011：" + JSON.stringify(first.reads));
  }
  if (!readBtn()) throw new Error("书级详情没有阅读入口：" + JSON.stringify(first));

  // ---- ② 点立即阅读：进阅读器，且不重复请求 ----
  readBtn().click();
  await waitFor(".reader-wrap");
  await sleep(1000);
  const afterClick = {
    step: "read-opened",
    inReader: !!q(".reader-wrap"),
    reads: readIds(),
    readsOfTarget: readIds().filter((x) => x === "910011").length,
    pages: qa(".reader-wrap .jm-figure").length
  };
  log.push(afterClick);
  if (!afterClick.inReader) throw new Error("点立即阅读没有进阅读器：" + JSON.stringify(afterClick));
  if (afterClick.readsOfTarget !== 1) {
    throw new Error("预取没有兑现（910011 请求了 " + afterClick.readsOfTarget + " 次）：" + JSON.stringify(afterClick.reads));
  }
  if (afterClick.reads.includes("910001")) throw new Error("阅读器又拿书 id 请求了一次正文");
  if (afterClick.pages < 2) throw new Error("阅读器没有渲染页面：" + JSON.stringify(afterClick));

  // ---- ③ 退出：详情快照已落到第 1 话（目录的「在读」在 910011 上）----
  back();
  await waitFor(".page-push h2");
  await sleep(500);
  const nowRow = qa(".page-push .chap-row").find((r) => r.querySelector(".chap-tag.now"));
  const afterBack = {
    step: "back-to-detail",
    actions: actLabels(),
    inChapter: nowRow ? txt(nowRow) : "",
    title: txt(q(".page-push h2"))
  };
  log.push(afterBack);
  if (!/第1话/.test(afterBack.inChapter)) {
    throw new Error("退出后目录没有把第 1 话标成在读：" + JSON.stringify(afterBack));
  }

  // ---- ④ 重进这本书：按钮变「继续阅读」（足迹按书合并）----
  back();
  await waitFor(".list-item");
  await sleep(500);
  window.dispatchEvent(new CustomEvent("jm:openAid", { detail: "910001" }));
  await waitFor(".page-push h2");
  await sleep(1500);
  const reopened = { step: "reopen-book", actions: actLabels(), reads: readIds() };
  log.push(reopened);
  if (!reopened.actions.some((t) => t === "继续阅读")) {
    throw new Error("读过第 1 话后，书级详情的按钮应是「继续阅读」：" + JSON.stringify(reopened.actions));
  }

  return log;
})()
