// 网络层 hedge 回归（driver-net）：把「当前线路」注入 4s 延迟 + 永久断开、备份线路注入 20ms，
// 打一次真实业务 GET，断言首个回包显著变快（<1500ms），并且 window.__jmNet 里出现 via:'hedge' 样本。
//
// 只在 `?jmstub=1` 的专用环境跑：stub.js 在该 query 下才装 window.__netStub / 第二条线路 / __netHits。
// 业务 GET 走页面同一条 api.request 管道（动态 import('/src/core/api.ts') 拿 client 再 getAlbum），
// 和点卡片进详情是同一条路径 —— 但不依赖 UI 时序，才能把「首个回包」量准。
//
// 失败不伪造：net 层（endpoints/router/metrics）还没接进 api.ts 时 window.__jmNet 不存在，
// 这里会如实报「待接入后复跑」，不会打勾退出。
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const waitFor = async (sel, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { const el = q(sel); if (el) return el; await sleep(50); }
    throw new Error("waitFor timeout: " + sel);
  };

  const SLOW_MS = 4000;          // 注入给「当前线路」的延迟（它也要挂这么久才失败，hedge 才有窗口）
  const FAST_MS = 20;            // 备份线路的延迟
  const FIRST_PACKET_MAX = 1500; // hedge 生效判据：首个业务回包必须显著快于 4s 的死线路

  if (!/[?&]jmstub=1/.test(location.search)) {
    throw new Error("driver-net 必须带 ?jmstub=1 启动：stub 的 window.__netStub 与第二条线路只在这个专用 query 下开启（见 stub.js）");
  }
  const netStub = window.__netStub;
  if (!netStub) throw new Error("window.__netStub 不存在：桩没装上故障注入面（?jmstub=1 没生效 / stub.js 不同步）");

  const hits = () => (window.__netHits || []).slice();
  const albumHits = (since) => hits().filter((h) => h.path === "album" && h.start >= since);
  const collectSamples = (root, out = [], seen = new Set(), depth = 0) => {
    if (!root || typeof root !== "object" || depth > 8 || seen.has(root)) return out;
    seen.add(root);
    if (Object.prototype.hasOwnProperty.call(root, "via")) out.push(root);
    if (Array.isArray(root)) { for (const v of root) collectSamples(v, out, seen, depth + 1); }
    else { for (const k of Object.keys(root)) { try { collectSamples(root[k], out, seen, depth + 1); } catch (e) { /* 忽略 */ } } }
    return out;
  };
  const netSamples = () => {
    const net = window.__jmNet;
    if (!net) return { installed: false, snapshot: [], recent: [] };
    const snapshot = [];
    const recent = [];
    try { if (typeof net.snapshot === "function") collectSamples(net.snapshot(), snapshot); } catch (e) { log.push({ step: "snapshot-error", message: String(e) }); }
    try { if (typeof net.recent === "function") collectSamples(net.recent(200), recent); } catch (e) { /* 忽略 */ }
    return { installed: true, snapshot, recent };
  };
  const viaHedge = (list) => list.filter((s) => String(s.via || "").toLowerCase() === "hedge");
  const dedupe = (list) => {
    const seen = new Set();
    return list.filter((s) => { const k = JSON.stringify(s); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const isEpoch = (ts) => typeof ts === "number" && ts > 1e12;

  try {
    // ① 等 18+ 门 / 首页就绪（与其它驱动同一个入口）
    (await waitFor(".age-confirm")).click();
    await waitFor(".list-item");
    await sleep(800);

    // ② 拿页面里的 api 模块（dev server 下通常与 App 共享同一实例；独立实例也能 init() 自举）
    let client = null;
    try {
      const mod = await import("/src/core/api.ts");
      client = mod && mod.client;
    } catch (e) {
      throw new Error("无法 import /src/core/api.ts（driver-net 只支持 vite dev server；E2E_URL 指向构建产物时不可用）：" + String(e));
    }
    if (!client) throw new Error("api.ts 没有导出 client，无法触发业务 GET");
    if (!client.apiBase) {
      try { await client.init(); } catch (e) { throw new Error("client.init() 失败：" + String(e)); }
    }
    if (!client.apiBase) throw new Error("client.apiBase 仍为空：线路初始化失败");
    const baseHost = new URL(client.apiBase).hostname;

    // ③ 等 apiBase 稳定（冷启动测速可能在后台 selectLine），再打一次正常业务 GET。
    //    hedge 的主线路由 api.ts 强制指到 apiBase 的 host（见 requestInner 的 primary: baseHost），
    //    所以「当前线路」= client.apiBase 的 host，__jmNet 的样本只用来交叉验证。
    const stableBase = async () => {
      const t = Date.now();
      let prev = client.apiBase;
      while (Date.now() - t < 4000) {
        await sleep(250);
        if (client.apiBase === prev) return prev;
        prev = client.apiBase;
      }
      return client.apiBase;
    };
    await stableBase();
    const probeAt = Date.now();
    await client.getAlbum("A0");
    await stableBase();
    const probeOk = albumHits(probeAt).filter((h) => h.ok).sort((a, b) => a.end - b.end);
    const initial = netSamples();
    const primaries = dedupe(initial.snapshot.concat(initial.recent))
      .filter((s) => String(s.via || "").toLowerCase() === "primary" && s.host);
    const primaryHost = primaries.length ? String(primaries[primaries.length - 1].host) : "";
    const currentHost = new URL(client.apiBase).hostname;
    const hosts = netStub.hosts().filter(Boolean);
    const otherHost = hosts.find((h) => h !== currentHost) || hosts.find((h) => h !== baseHost) || "";
    log.push({
      step: "ready", apiBase: client.apiBase, baseHost, currentHost, otherHost, primaryHost,
      probe: probeOk.map((h) => ({ host: h.host, ms: h.end - h.start })),
      netLayer: initial.installed
    });
    if (!otherHost) throw new Error("拿不到第二条线路 host（线路表里只有 " + JSON.stringify(hosts) + "）：hedge 没有备份可打");

    // ④ 注入：当前线路 4s 延迟 + 永久断开；备份线路 20ms
    netStub.clear();
    netStub.setHostDelay(currentHost, SLOW_MS);
    netStub.setHostFail(currentHost, Infinity);
    netStub.setHostDelay(otherHost, FAST_MS);
    log.push({
      step: "inject",
      current: netStub.explain("https://" + currentHost + "/album?id=A1"),
      backup: netStub.explain("https://" + otherHost + "/album?id=A1")
    });

    // ⑤ 触发一次真实业务 GET（A1 没被缓存过，一定发网络）
    const t0 = Date.now();
    let reqError = "";
    const business = client.getAlbum("A1").then((d) => d, (e) => { reqError = String((e && e.message) || e); return null; });
    let firstOk = null;
    while (Date.now() - t0 < 18000) {
      firstOk = albumHits(t0).filter((h) => h.ok).sort((a, b) => a.end - b.end)[0] || null;
      if (firstOk) break;
      await sleep(25);
    }
    const firstMs = firstOk ? firstOk.end - t0 : Infinity;
    // 等主线路那一路落定（4s 延迟后才失败）：证明注入真的生效，而且 hedge 是抢在它前面回来的
    while (Date.now() - t0 < SLOW_MS + 2500) {
      if (albumHits(t0).some((h) => h.host === currentHost && h.end)) break;
      await sleep(50);
    }
    await Promise.race([business, sleep(8000)]);
    const runHits = albumHits(t0);
    const primaryHits = runHits.filter((h) => h.host === currentHost)
      .map((h) => ({ ok: h.ok, ms: h.end ? h.end - h.start : null, failed: h.failed, delayMs: h.delayMs, err: h.err }));
    const backupHits = runHits.filter((h) => h.host === otherHost)
      .map((h) => ({ ok: h.ok, ms: h.end ? h.end - h.start : null, failed: h.failed }));
    const after = netSamples();
    const hedgeAll = dedupe(viaHedge(after.snapshot).concat(viaHedge(after.recent)));
    const hedgeRecent = hedgeAll.filter((s) => !isEpoch(s.ts) || s.ts >= t0 - 2000);
    log.push({
      step: "hedge", firstMs, firstOk: firstOk && { host: firstOk.host, ms: firstOk.end - firstOk.start },
      primaryHits, backupHits, reqError,
      hedgeSamples: hedgeRecent.map((s) => ({ host: s.host, via: s.via, ok: s.ok, ms: s.ms })),
      hedgeInSnapshot: viaHedge(after.snapshot).length,
      hedgeInRecent: viaHedge(after.recent).length
    });

    // ⑦ single-flight：同一业务 GET 并发两次，网络层只该打一轮（hedge = 主/备各 1 次）
    await sleep(Math.max(0, SLOW_MS + 2500 - (Date.now() - t0)));
    const sfAt = Date.now();
    let sfError = "";
    const sf = Promise.all([client.getAlbum("A2"), client.getAlbum("A2")])
      .catch((e) => { sfError = String((e && e.message) || e); return null; });
    while (Date.now() - sfAt < 18000) {
      if (albumHits(sfAt).some((h) => h.ok)) break;
      await sleep(25);
    }
    await Promise.race([sf, sleep(12000)]);
    await sleep(300);
    const sfFinal = albumHits(sfAt);
    const sfPerHost = {};
    for (const h of sfFinal) sfPerHost[h.host] = (sfPerHost[h.host] || 0) + 1;
    const singleFlightOk = sfFinal.length <= 2 && Object.keys(sfPerHost).every((h) => sfPerHost[h] <= 1);
    log.push({
      step: "single-flight", totalHits: sfFinal.length, perHost: sfPerHost, ok: singleFlightOk, sfError,
      hits: sfFinal.map((h) => ({ host: h.host, ok: h.ok, start: h.start - sfAt, end: h.end ? h.end - sfAt : null }))
    });
    log.push({ step: "errs", errs: (window.__errs || []).slice(0, 5) });

    // ⑧ 断言：失败原因写成人话（net 层未接入时明确说「待接入后复跑」）
    const problems = [];
    if (!after.installed) problems.push("window.__jmNet 不存在：net 层（endpoints/router/metrics）还没接进 api.ts 的 request 管道，hedge 样本无法观测 —— 待接入后复跑（桩注入面与 driver 骨架已就绪）");
    if (!(firstMs < FIRST_PACKET_MAX)) {
      problems.push("首个业务回包 " + (firstMs === Infinity ? "在 18s 内没回来" : Math.round(firstMs) + "ms") + " ≥ " + FIRST_PACKET_MAX + "ms：hedge 没有把首包从 " + SLOW_MS + "ms 的死线路上抢回来");
    }
    if (!primaryHits.some((h) => h.failed)) problems.push("注入的当前线路 " + currentHost + " 上没有出现失败记录（注入没生效，或路由根本没把这条线路当主线路）");
    const hedgeInSnapshot = viaHedge(after.snapshot).length;
    const hedgeOnBackup = hedgeRecent.some((s) => !s.host || String(s.host) === otherHost);
    if (!hedgeRecent.length) problems.push("window.__jmNet 里没有 via:'hedge' 样本（注入后 " + Math.round(Date.now() - t0) + "ms 内）");
    else if (!hedgeOnBackup) problems.push("via:'hedge' 样本的 host 不是备份线路 " + otherHost + "：" + JSON.stringify(hedgeRecent.map((s) => s.host)));
    else if (!hedgeInSnapshot) problems.push("window.__jmNet.snapshot() 里没有 via:'hedge' 样本（只在 recent() 里看到，快照口径不对）");
    if (!singleFlightOk) problems.push("并发相同 GET 打了 " + sfFinal.length + " 次网络请求（" + JSON.stringify(sfPerHost) + "）：single-flight 未生效（预期至多 2 次 = 主 + 备份）");
    if (reqError) problems.push("业务 GET 本身报错：" + reqError);
    if (problems.length) {
      const evidence = {
        firstMs, currentHost, otherHost,
        primaryHits, backupHits,
        hedgeInSnapshot,
        hedgeInRecent: viaHedge(after.recent).length,
        singleFlight: { total: sfFinal.length, perHost: sfPerHost },
        netLayer: after.installed
      };
      throw new Error("网络 hedge 验证失败：\n- " + problems.join("\n- ") + "\n证据=" + JSON.stringify(evidence));
    }
    return log;
  } finally {
    // ⑨ 清理注入（失败也必须清理，别把后续观察/截图搅乱）
    try { netStub.clear(); } catch (e) { /* 忽略 */ }
  }
})()
