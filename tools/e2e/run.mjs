// E2E 入口：起 dev server → 跑导航回归 → 跑下拉刷新专项 → 关 server
//   npm run e2e                        # 默认自己起 dev server（端口 5199）
//   E2E_URL=http://127.0.0.1:5199/ npm run e2e   # 复用已在跑的 server
//   E2E_SKIP_PTR=1 npm run e2e         # 只跑导航回归
//   E2E_PORT=9333 可改 CDP 调试端口
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PORT = process.env.E2E_PORT || "9333";
const APP_PORT = process.env.E2E_APP_PORT || "5199";
const URL_ = process.env.E2E_URL || "http://127.0.0.1:" + APP_PORT + "/";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runNode(file, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, file)], {
      cwd: ROOT,
      env: { ...process.env, TEST_URL: URL_, E2E_PORT: PORT, ...extraEnv },
      stdio: "inherit"
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function waitForServer(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(URL_, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(500);
  }
  return false;
}

async function main() {
  let server = null;
  if (!process.env.E2E_URL) {
    console.log("启动 dev server: vite --port " + APP_PORT);
    // 直接起 vite：杀 npm.cmd 包装进程不会杀掉它的子进程，会留下占着端口的僵尸 vite
    server = spawn(process.execPath,
      [path.join(ROOT, "node_modules/vite/bin/vite.js"), "--port", APP_PORT, "--strictPort"],
      { cwd: ROOT, stdio: "ignore" });
  }
  try {
    if (!(await waitForServer())) throw new Error("dev server 没起来：" + URL_);
    console.log("\n==== 导航 / 页面栈回归 ====");
    const nav = await runNode("harness.mjs");

    console.log("\n==== 搜索层列表：反复进出不许变大/横向溢出 ====");
    const srloop = await runNode("harness.mjs", {
      DRIVER: "driver-srloop.js",
      E2E_PORT: String(Number(PORT) + 6)
    });

    console.log("\n==== 进入详情页的转场（快照一致性与连点）====");
    const entry = await runNode("harness.mjs", {
      DRIVER: "driver-entry.js",
      E2E_PORT: String(Number(PORT) + 7)
    });

    console.log("\n==== 手快/连点：转场不许硬跳 ====");
    const rapid = await runNode("harness.mjs", {
      DRIVER: "driver-rapid.js",
      E2E_PORT: String(Number(PORT) + 8)
    });

    console.log("\n==== 列表位置记忆：进详情返回不许被污染 ====");
    const scrollleak = await runNode("harness.mjs", {
      DRIVER: "driver-scrollleak.js",
      E2E_PORT: String(Number(PORT) + 9)
    });

    console.log("\n==== 列表位置记忆：三个列表 + 跨 tab 往返（docs/37）====");
    const listPos = await runNode("harness.mjs", {
      DRIVER: "driver-listpos.js",
      E2E_PORT: String(Number(PORT) + 29)
    });

    console.log("\n==== 底栏首页：有层时只退出、在列表时才刷新（docs/37）====");
    const homeExit = await runNode("harness.mjs", {
      DRIVER: "driver-homeexit.js",
      E2E_PORT: String(Number(PORT) + 30)
    });

    console.log("\n==== 登录态一致性（设置页 vs 详情页）====");
    const auth = await runNode("harness.mjs", {
      DRIVER: "driver-auth.js",
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "e2eauth=1"
    });

    console.log("\n==== 缓存中心 / 离线详情页 ====");
    const cache = await runNode("harness.mjs", {
      DRIVER: "driver-cache.js",
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "e2ecache=1",
      E2E_PORT: String(Number(PORT) + 2)
    });

    console.log("\n==== 连载详情 + 足迹合并 ====");
    const hist = await runNode("harness.mjs", {
      DRIVER: "driver-history.js",
      E2E_PORT: String(Number(PORT) + 3)
    });

    console.log("\n==== 阅读器内弹窗（图源/换话/选话缓存）====");
    const reader = await runNode("harness.mjs", {
      DRIVER: "driver-reader.js",
      E2E_PORT: String(Number(PORT) + 4)
    });

    console.log("\n==== 阅读器窗口化（整章 40 页只挂视口附近；离屏 img/canvas 必须回收、占位盒等高）====");
    const win = await runNode("harness.mjs", {
      DRIVER: "driver-window.js",
      E2E_PORT: String(Number(PORT) + 16)
    });

    console.log("\n==== 阅读器窗口化·降级（抹掉 Worker：重排必须落回主线程且照样画出来）====");
    const winNoWorker = await runNode("harness.mjs", {
      DRIVER: "driver-window.js",
      // `?jmnoworker=1`：驱动把 window.Worker 抹掉，逼 core/scrambleOffload 走同步降级路径
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmnoworker=1",
      E2E_PORT: String(Number(PORT) + 17)
    });

    console.log("\n==== 18+ 门上的静默预取（偷跑：门还挡着就拉首屏 + 预热封面，且不重复请求）====");
    const prewarm = await runNode("harness.mjs", {
      DRIVER: "driver-prewarm.js",
      // `?jmcover=1`：桩给一个非空 img_host（默认为空 = 封面根本不发请求），否则预热无地址可拼
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmcover=1",
      E2E_PORT: String(Number(PORT) + 20)
    });

    console.log("\n==== 封面图 Worker 解码（解到显示盒尺寸；画布必须有像素）====");
    const cover = await runNode("harness.mjs", {
      DRIVER: "driver-cover.js",
      E2E_PORT: String(Number(PORT) + 18)
    });

    console.log("\n==== 封面图·降级（抹掉 Worker：必须退回 <img>，且一条任务都不发）====");
    const coverNoWorker = await runNode("harness.mjs", {
      DRIVER: "driver-cover.js",
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmnoworker=1",
      E2E_PORT: String(Number(PORT) + 19)
    });

    console.log("\n==== 付费漫画购买闭环 ====");
    const paid = await runNode("harness.mjs", {
      DRIVER: "driver-paid.js",
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "e2epaid=1",
      E2E_PORT: String(Number(PORT) + 5)
    });

    console.log("\n==== 加载态：首页骨架（过 18+ 门 / 切 tab）+ 骨架列数跟配置 ====");
    const loading = await runNode("harness.mjs", {
      DRIVER: "driver-loading.js",
      // 这条用例的前提是"过门之后才开始拉首屏"（用 delay 桩逼出骨架屏）。
      // 门上的静默预取会把这个等待抹平，所以这里显式关掉它（`?jmprewarm=0`）——
      // 预取本身由 `门上预取` 那一段单独验。
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmprewarm=0",
      E2E_PORT: String(Number(PORT) + 11)
    });

    console.log("\n==== 壳层单元解耦 + 「顶栏和底栏 / 阅读器」两个编辑页 ====");
    const chromeDrv = await runNode("harness.mjs", {
      DRIVER: "driver-chrome.js",
      E2E_PORT: String(Number(PORT) + 12)
    });

    console.log("\n==== 详情形态（目录排法 / 封面排布）+ 列表形态 ====");
    const forms = await runNode("harness.mjs", {
      DRIVER: "driver-forms.js",
      E2E_PORT: String(Number(PORT) + 13)
    });

    console.log("\n==== 更新提示 / 更新日志（安卓·GitHub 链路）====");
    const upd = await runNode("harness.mjs", {
      DRIVER: "driver-update.js",
      // `?jmupd=upgrade`：让桩把"看过的版本"写成旧版本 → 应用当成升级、弹更新日志（见 stub.js）
      TEST_URL: URL_ + "?jmupd=upgrade",
      E2E_PORT: String(Number(PORT) + 14)
    });

    console.log("\n==== 更新提示（桌面 IPC 链路：下载进度 → 立即安装）====");
    const updDesk = await runNode("harness.mjs", {
      DRIVER: "driver-update.js",
      // 桌面/便携版是**另一条链路**（假 jmUpdate 桥由 stub 按这个参数注入；见 stub.js）
      TEST_URL: URL_ + "?jmupd=desktop,upgrade",
      E2E_PORT: String(Number(PORT) + 15)
    });

    console.log("\n==== 快速进详情→立刻点阅读：付费未购不许发 comic_read（docs/35 §1）====");
    const paidFast = await runNode("harness.mjs", {
      DRIVER: "driver-paidfast.js",
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "e2epaid=1",
      E2E_PORT: String(Number(PORT) + 21)
    });

    console.log("\n==== 空正文不许谎报付费（第一次空、重试后正常）（docs/35 §1）====");
    const emptyRead = await runNode("harness.mjs", {
      DRIVER: "driver-emptyread.js",
      E2E_PORT: String(Number(PORT) + 22)
    });

    console.log("\n==== 超长页（条漫 800%）向下滚：占位盒不许塌、页码不许跳（docs/35 §2）====");
    const tallPage = await runNode("harness.mjs", {
      DRIVER: "driver-tallpage.js",
      E2E_PORT: String(Number(PORT) + 23)
    });

    console.log("\n==== 详情页预取正文：点阅读不再多发请求（docs/35 §3）====");
    const readInit = await runNode("harness.mjs", {
      DRIVER: "driver-readinit.js",
      E2E_PORT: String(Number(PORT) + 24)
    });

    console.log("\n==== 书级详情点阅读：落到具体一话（不许拿书 id 取正文）（docs/36）====");
    const bookRead = await runNode("harness.mjs", {
      DRIVER: "driver-bookread.js",
      E2E_PORT: String(Number(PORT) + 25)
    });

    console.log("\n==== 连载点阅读不等书级补全（话级回包一到就开读）（docs/36）====");
    const chapterReady = await runNode("harness.mjs", {
      DRIVER: "driver-chapterready.js",
      E2E_PORT: String(Number(PORT) + 26)
    });

    console.log("\n==== 网络层 hedge：当前线路 4s 延迟+永久失败，首个回包仍须显著变快 ====");
    const net = await runNode("harness.mjs", {
      DRIVER: "driver-net.js",
      // `?jmstub=1`：stub 装 window.__netStub 注入面 + 第二条线路（hedge 需要备份线路）。
      // 只在专用 query 下开启，默认环境对其它套件逐字不变。net 层没接进 api.ts 时这条会如实报红。
      TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmstub=1",
      E2E_PORT: String(Number(PORT) + 31)
    });

    let ptrCode = 0;
    if (!process.env.E2E_SKIP_PTR) {
      console.log("\n==== 下拉刷新（CDP 原生触摸）====");
      // 同上：这条断言"下拉会重新请求首屏"，需要冷启动那串顺序请求作为前提 → 关掉门上的预取
      ptrCode = await runNode("ptr.mjs", {
        E2E_PORT: String(Number(PORT) + 1),
        TEST_URL: URL_ + (URL_.includes("?") ? "&" : "?") + "jmprewarm=0"
      });
    }
    if (nav || srloop || entry || rapid || scrollleak || auth || cache || hist || reader || win || winNoWorker || prewarm || cover || coverNoWorker || paid || loading || chromeDrv || forms || upd || updDesk || ptrCode || paidFast || emptyRead || tallPage || readInit || bookRead || chapterReady || listPos || homeExit || net) process.exitCode = 1;
    console.log("\n结果: 导航回归 " + (nav ? "✗" : "✓") + "，搜索层列表不溢出 " + (srloop ? "✗" : "✓") + "，详情转场一致性/连点 " + (entry ? "✗" : "✓") + "，手快不硬跳 " + (rapid ? "✗" : "✓") + "，列表位置记忆 " + (scrollleak ? "✗" : "✓") + "，登录态一致性 " + (auth ? "✗" : "✓") + "，缓存/离线详情 " + (cache ? "✗" : "✓") + "，连载/足迹 " + (hist ? "✗" : "✓") + "，阅读器弹窗 " + (reader ? "✗" : "✓") + "，阅读器窗口化 " + (win ? "✗" : "✓") + "，窗口化降级 " + (winNoWorker ? "✗" : "✓") + "，门上预取 " + (prewarm ? "✗" : "✓") + "，封面降采样 " + (cover ? "✗" : "✓") + "，封面降级 " + (coverNoWorker ? "✗" : "✓") + "，付费购买 " + (paid ? "✗" : "✓") + "，加载态骨架 " + (loading ? "✗" : "✓") + "，壳层单元/编辑页 " + (chromeDrv ? "✗" : "✓") + "，详情+列表形态 " + (forms ? "✗" : "✓") + "，更新提示/日志 " + (upd ? "✗" : "✓") + "，更新提示·桌面 " + (updDesk ? "✗" : "✓") + "，付费快速进入 " + (paidFast ? "✗" : "✓") + "，空正文重试 " + (emptyRead ? "✗" : "✓") + "，超长页不卡页 " + (tallPage ? "✗" : "✓") + "，正文预取 " + (readInit ? "✗" : "✓") + "，书级详情续读 " + (bookRead ? "✗" : "✓") + "，话级一到即开读 " + (chapterReady ? "✗" : "✓") + "，三列表位置/跨 tab " + (listPos ? "✗" : "✓") + "，底栏首页退出 " + (homeExit ? "✗" : "✓") + "，网络 hedge " + (net ? "✗" : "✓") + "，下拉刷新 " + (ptrCode ? "✗" : "✓"));
  } finally {
    if (server) { try { server.kill(); } catch (e) { /* 忽略 */ } }
  }
}

main().catch((e) => { console.log("FAIL:", e.message); process.exitCode = 1; });
