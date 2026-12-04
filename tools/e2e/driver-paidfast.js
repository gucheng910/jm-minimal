// 「快速进详情 → 立刻点阅读」不能把付费作品误判成可读：
//   · 详情页先用列表快照渲染（快照没有 price/purchased）→ 动作区先画出「立即阅读」；
//   · 读者手快，在 /album 回来之前点了它 → 旧实现直接发 /comic_read（付费未购时服务端回 200+空 images），
//     然后弹「该内容需先购买后才能阅读」并把阅读器关掉。
// 期望（修完之后）：不许发 comic_read；提示就是付费未购；人退回详情页，按钮变「购买」。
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
  const toasts = () => qa(".toast").map((t) => txt(t)).join(" | ");
  const readBtn = () => qa(".page-push .actrow button").find((b) => /立即阅读/.test(txt(b)));
  const buyBtn = () => qa(".page-push .actrow button").find((b) => /JCoin/.test(txt(b)));

  // 让 /album 慢 1.2s：把"详情还没回来"这个窗口拉长，稳定复现手快的场景
  const of = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    if (u.indexOf("/album") >= 0) return sleep(1200).then(() => of(input, init));
    return of(input, init);
  };

  (await waitFor(".age-confirm", 20000)).click();
  await waitFor(".list-item", 20000);
  await sleep(600);

  window.dispatchEvent(new CustomEvent("jm:openAid", { detail: "70001" }));
  await waitFor(".page-push .card h2", 20000);

  // 快照渲染出来的这一刻：应当先看到「立即阅读」（这就是那个窗口）
  await waitUntil(() => !!readBtn() || !!buyBtn(), 4000, "动作区出现");
  const sawReadFirst = !!readBtn();
  if (sawReadFirst) readBtn().click();
  else throw new Error("快照阶段动作区直接就是购买按钮（窗口没复现出来，测试无效）");

  // 等详情回来（1.2s）+ 判定落地
  await sleep(2200);
  const reads = (window.__reqs || []).filter((r) => r.path === "comic_read");
  const out = {
    step: "paid-fast-click",
    sawReadFirst,
    comicReadCalls: reads.length,
    toast: toasts(),
    inReader: !!q(".reader-cont"),
    hasBuy: !!buyBtn(),
    hasRead: !!readBtn(),
    reqs: (window.__reqs || []).map((r) => r.path + ":" + (r.id || "")),
    detailActions: qa(".page-push .actrow button").map(txt)
  };
  log.push(out);

  if (reads.length > 0) throw new Error("付费未购还发了 comic_read：" + JSON.stringify(out));
  if (!/需先购买/.test(out.toast)) throw new Error("没有给出付费提示：" + out.toast);
  if (out.inReader) throw new Error("付费未购却进了阅读器");
  if (!out.hasBuy) throw new Error("退回详情后按钮不是购买：" + JSON.stringify(qa(".page-push .actrow button").map(txt)));
  return log;
})()
