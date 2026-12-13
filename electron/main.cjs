// JM极简版 PC 壳（Electron）：用自定义 app:// 协议加载 dist（origin 恒定，持久化不随端口漂移）
const { app, BrowserWindow, shell, session, ipcMain, nativeTheme, protocol } = require("electron");
const { createDnsCleaner } = require("./dns-clean.cjs");
const { createDesktopUpdater } = require("./updater.cjs");
const { createStaticServer } = require("./static-server.cjs");
const { createAppProtocolHandler } = require("./static-resolve.cjs");
const fs = require("fs");
const path = require("path");

const DIST = path.join(__dirname, "..", "dist");

// ---- 固定 origin：app://jm ----
// 旧实现用 http://127.0.0.1:<端口> 加载：17932 被占用就顺延到 17933…，origin 跟着端口变，
// localStorage / IndexedDB / Cache API 全部换库 —— 用户看到「登录、设置、离线缓存全没了」
//（数据还在旧 origin）。自定义标准协议 app://jm 的 origin 与端口无关，恒定不变。
const APP_SCHEME = "app";
const APP_HOST = "jm";
const APP_ORIGIN = APP_SCHEME + "://" + APP_HOST;
// 降级开关：protocol / registerSchemesAsPrivileged 不可用（老 Electron、异常环境）时，
// 回退到原来的本地 HTTP 服务，保证仍能启动（代价是 origin 又跟端口绑定，日志里会写明）。
let appProtocolReady = false;
try {
  // 必须在 app ready 之前注册：standard + secure 才有正常的 origin / localStorage / 安全上下文；
  // supportFetchAPI + corsEnabled 让渲染进程里的 fetch/XHR 能打到 app://。
  protocol.registerSchemesAsPrivileged([{
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }]);
  appProtocolReady = true;
} catch (err) {
  console.warn("[jmd-main] registerSchemesAsPrivileged 不可用，将回退本地 HTTP 服务：", (err && err.message) || err);
}

function startServer(port) {
  return new Promise((resolve, reject) => {
    const srv = createStaticServer(DIST);
    srv.on("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

// 主进程兜底：任何未捕获异常都不该让整个应用消失（历史上本地服务的 URIError 就能做到）。
// 只记录，不退出；渲染进程仍有 ErrorBoundary 与 window.onerror 兜底。
process.on("uncaughtException", (err) => {
  console.error("[jmd-main] uncaughtException:", (err && err.stack) || err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[jmd-main] unhandledRejection:", reason);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let server = null;
  let localPort = null; // 仅 HTTP 回退路径有值，用于 will-navigate 的本地判定
  app.whenReady().then(async () => {
    // 默认走 app://（origin 恒定）；只有注册失败才回退本地 HTTP（固定端口，占用则顺延）
    if (appProtocolReady && typeof Response === "function") {
      try {
        protocol.handle(APP_SCHEME, createAppProtocolHandler(DIST));
      } catch (err) {
        appProtocolReady = false;
        console.error("[jmd-main] protocol.handle(\"app\") 注册失败，回退本地 HTTP 服务：", (err && err.stack) || err);
      }
    } else if (appProtocolReady) {
      appProtocolReady = false;
      console.warn("[jmd-main] 当前环境没有全局 Response，protocol.handle 无法使用，回退本地 HTTP 服务");
    }
    let entryUrl = APP_ORIGIN + "/";
    if (!appProtocolReady) {
      console.warn("[jmd-main] 回退路径：app:// 协议不可用，改用本地 HTTP 服务（origin 会随端口变化，持久化数据不与 app://jm 共享）");
      for (let p = 17932; p < 17952; p++) {
        try { server = await startServer(p); break; } catch { /* try next */ }
      }
      if (!server) { console.error("无法启动本地服务"); app.quit(); return; }
      localPort = server.address().port;
      entryUrl = "http://127.0.0.1:" + localPort + "/";
      console.warn("[jmd-main] 本地 HTTP 回退服务已启动：" + entryUrl);
    } else {
      console.info("[jmd-main] 使用自定义协议加载：" + entryUrl);
    }
    const win = new BrowserWindow({
      width: 1180,
      height: 860,
      minWidth: 420,
      minHeight: 680,
      title: "JM极简版",
      icon: path.join(__dirname, "..", "build", "icon.png"),
      // 窗口底色：**必须和 index.html 首帧那张纸一个颜色**，否则打开时会先闪一下再被网页盖住。
      // 原来是 #f4f5f7（冷蓝灰），而 app 的 --bg 是暖色 #F2F0E5 / 暗色 #100F0F —— 亮闪很显眼，
      // 尤其在系统用暗色主题时。这里按系统主题取对应值（窗口背景只能二选一，跟随系统是最合理的近似）。
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#100F0F" : "#F2F0E5",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        // 官方接口/图床为多域名且未按桌面环境放行 CORS；禁用同源限制以兼容（仅加载本地壳+官方数据）
        webSecurity: false
      }
    });
    win.setMenuBarVisibility(false);
    // 重复双击图标：单实例锁让第二个进程直接退出，这里把已有窗口捞回前台，
    // 否则用户看到的是「双击没反应」（2026-12-13 审计）。
    app.on("second-instance", () => {
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } catch { /* 窗口已销毁：忽略 */ }
    });
    // 外链（官方 checkout 等）交给系统浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
      // 只放行 http/https 外链；file:// 与自定义协议一律不借 ShellExecute 落地（2026-12-12 审查）
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (e, url) => {
      // 用 URL 解析，避免 `http://127.0.0.1:port@evil.example/` 的 userinfo 绕过字符串前缀
      //（2026-12-12 审查）：远程页顶替进主窗口后 preload 桥对它也可见。
      let u = null;
      try { u = new URL(url); } catch { u = null; }
      // 本地壳只认两种：默认的 app://jm，或降级时那条 127.0.0.1:<localPort> 的 HTTP 服务
      const isLocal = u !== null && (appProtocolReady
        ? u.protocol === APP_SCHEME + ":" && u.host === APP_HOST
        : u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port === String(localPort));
      if (isLocal) return; // 本地壳页面，放行
      e.preventDefault();
      // 外链只放行 http/https，其它协议一律丢弃（不借 ShellExecute 落地）
      if (u && (u.protocol === "http:" || u.protocol === "https:")) shell.openExternal(url);
    });

    // ---- 内置 DNS 清洗（PC 端免配置 DoT）----
    // 全量流量走本地透传代理：清洗域名池内走 DoH 解析，其余域名系统 DNS 直连透传（无 MITM）
    let cleaner = null;
    cleaner = await createDnsCleaner({
      applyProxy: () => session.defaultSession.setProxy({
        mode: "fixed_servers",
        proxyRules: "http=127.0.0.1:" + cleaner.getState().port + ";https=127.0.0.1:" + cleaner.getState().port,
        proxyBypassRules: "127.0.0.1,localhost,<local>"
      }),
      clearProxy: () => session.defaultSession.setProxy({ mode: "system" }),
      onStatus: (st) => {
        if (!win.isDestroyed()) { try { win.webContents.send("jm:dns-status", st); } catch { /* ignore */ } }
      }
    });
    ipcMain.handle("jm:dns:set", (_ev, enabled) => cleaner.setEnabled(Boolean(enabled)));
    ipcMain.handle("jm:dns:get", () => cleaner.getState());
    ipcMain.on("jm:dns:sync", (_ev, roots) => { void cleaner.syncDomains(Array.isArray(roots) ? roots : []); });
    global.__jmDnsCleaner = cleaner; // 生命周期与主进程一致

    // ---- 桌面端更新（NSIS 自动更新 / 便携版引导下载）----
    const desktopUpdater = createDesktopUpdater({
      feedUrl: process.env.JM_UPDATE_FEED || "",
      onState: (st) => {
        if (!win.isDestroyed()) { try { win.webContents.send("jm:update-state", st); } catch { /* ignore */ } }
      }
    });
    ipcMain.handle("jm:update:check", () => desktopUpdater.check());
    ipcMain.handle("jm:update:act", () => desktopUpdater.act());
    // 兜底：自动安装失败时（旧版残留导致 NSIS 卸载步骤退出码 2），让用户直接拿到已下载的安装包手动装
    ipcMain.handle("jm:update:reveal", () => {
      const dir = path.join(process.env.LOCALAPPDATA || app.getPath("userData"), "jm-client-updater", "pending");
      try {
        const files = fs.existsSync(dir)
          ? fs.readdirSync(dir).filter((f) => /\.exe$/i.test(f)).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
          : [];
        if (files.length === 0) return { ok: false };
        files.sort((a, b) => b.t - a.t);
        shell.showItemInFolder(path.join(dir, files[0].f));
        return { ok: true, file: path.join(dir, files[0].f) };
      } catch { return { ok: false }; }
    });
    global.__jmUpdater = desktopUpdater;

    await win.loadURL(entryUrl);
  });
  app.on("window-all-closed", () => { app.quit(); });
}
