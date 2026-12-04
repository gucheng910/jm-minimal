// 连载点阅读：话级回包一到就开读，**不等**书级补全那一次请求
//
// 真机现象：连载点「立即阅读」比单本明显慢半拍 —— 因为 `waitDetail` 等的是"完整详情"，
// 而连载的完整详情 = 话级 `/album` + 书级 `/album`（补作者/简介/目录），串行两次 RTT。
// 但付费判据（price / purchased）只在**话级**回包里，书级那次纯属装饰。
//
// 这里把书级请求拖 4s：修好后首图仍然秒出，修之前会被卡到 4s 开外。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (el) => (el ? (el.textContent || "").trim() : "");
  const waitUntil = async (fn, timeout = 15000, label = "condition") => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(30); }
    throw new Error("waitUntil timeout: " + label);
  };
  const waitFor = async (sel, timeout) => { await waitUntil(() => !!q(sel), timeout, sel); return q(sel); };

  (await waitFor(".age-confirm", 20000)).click();
  await waitFor(".list-item", 20000);
  await sleep(600);

  // 记录每一次 /album 的起止时间：用来证明"点阅读时书级请求确实还在途"，否则这条用例
  // 可能因为延迟键没命中而"假绿"（秒回的话怎么改都很快）。
  const albumCalls = [];
  const of = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.indexOf("/album?") >= 0) {
      const id = new URL(url, location.href).searchParams.get("id");
      const rec = { id, start: Date.now(), end: 0 };
      albumCalls.push(rec);
      return of(input, init).then((r) => { rec.end = Date.now(); return r; });
    }
    return of(input, init);
  };

  // 只拖慢书级补全（900002 这一话的 series_id = 900001）
  window.__delayMap = window.__delayMap || {};
  window.__delayMap["album?900001"] = 4000;

  window.dispatchEvent(new CustomEvent("jm:openAid", { detail: "900002" }));
  await waitFor(".page-push h2", 20000);
  // 话级回包秒回 → 阅读按钮应当已经就绪，此刻书级请求还在路上
  await waitUntil(() => qa(".page-push .actrow button").some((b) => /阅读/.test(txt(b))), 5000, "阅读按钮");
  const readBtn = qa(".page-push .actrow button").find((b) => /阅读/.test(txt(b)));

  // 预取也挂在"话级回包落地"这一刻：书级请求还差 3 秒，正文请求就该已经发出去了
  await sleep(1200);
  const readIdsEarly = (window.__reqs || []).filter((r) => r.path === "comic_read").map((r) => String(r.id));
  const earlyBookCall = albumCalls.find((r) => String(r.id) === "900001");
  const prefetchedBeforeBook = readIdsEarly.includes("900002") && Boolean(earlyBookCall && earlyBookCall.end === 0);

  const clickAt = Date.now();
  readBtn.click();
  await waitFor(".reader-cont", 8000);
  await waitUntil(() => qa(".reader-cont img.jm-page").length > 0, 8000, "首图");
  const msToFirst = Date.now() - clickAt;

  const bookCall = albumCalls.find((r) => String(r.id) === "900001");
  const bookPendingAtClick = Boolean(bookCall && bookCall.start <= clickAt && (bookCall.end === 0 || bookCall.end > clickAt));

  log.push({
    step: "chapter-ready",
    msToFirstPage: msToFirst,
    bookDelayMs: 4000,
    bookRequestStartedBeforeClick: Boolean(bookCall && bookCall.start < clickAt),
    bookPendingAtClick,
    prefetchedBeforeBook,
    reads: (window.__reqs || []).filter((r) => r.path === "comic_read").map((r) => String(r.id))
  });
  if (!prefetchedBeforeBook) {
    throw new Error("正文预取在等书级补全（书级还没回来时 comic_read 没发）—— 连载就永远慢一个 RTT");
  }
  if (!bookPendingAtClick) {
    throw new Error("点阅读时书级请求并不在途 —— 这条用例没测到目标（延迟键没命中？）：" +
      JSON.stringify({ clickAt, albumCalls, bookCall }));
  }
  if (msToFirst > 2500) {
    throw new Error("话级回包已到但首图用了 " + msToFirst + "ms（说明还在等书级补全那条 4s 的请求）");
  }
  return log;
})()
