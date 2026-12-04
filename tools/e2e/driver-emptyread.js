// 空正文不许谎报"需要付费"：第一次 /comic_read 回 200 + images:[]（瞬时故障），
// 第二次正常。旧实现直接把空当成"付费未购"，弹错提示并把阅读器关掉。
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

  let calls = 0;
  const of = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    if (u.indexOf("comic_read") >= 0) {
      calls += 1;
      const id = new URL(u, location.href).searchParams.get("id");
      // 第 1 次：服务端 200 但正文为空（实测会发生在刚登录/图源抽风/请求过早）
      const images = calls === 1 ? [] : [1, 2, 3].map((n) => ({ page: n, image: "https://mock.jm.local/" + id + "/" + n + ".jpg", name: String(n).padStart(3, "0") }));
      const body = { code: 200, data: { id, name: "空正文测试", scramble_id: 0, images } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return of(input, init);
  };

  (await waitFor(".age-confirm", 20000)).click();
  await waitFor(".list-item", 20000);
  q(".list-item").click();
  await waitFor(".page-push .card h2", 20000);
  await sleep(1000); // 让预取先撞上那次空响应
  const readBtn = qa(".page-push button").find((b) => txt(b) === "立即阅读");
  if (!readBtn) throw new Error("详情页没有立即阅读");
  readBtn.click();

  await waitUntil(() => qa(".reader-cont img.jm-page").length > 0, 12000, "重试后阅读器出图");
  const pages = qa(".reader-cont .jm-figure").length;
  const toastText = toasts();
  log.push({ step: "empty-then-ok", calls, pages, toast: toastText, readerOpen: !!q(".reader-toolbar"), inReaderMode: !!q(".reader-cont") });

  if (/需先购买|需要付费/.test(toastText)) throw new Error("空正文被谎报成付费：" + toastText);
  if (pages !== 3) throw new Error("重试后页数不对：" + pages);
  if (calls < 2) throw new Error("没有重试（comic_read 只发了 " + calls + " 次）");
  return log;
})()
