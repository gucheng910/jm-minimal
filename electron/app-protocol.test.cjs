"use strict";
/**
 * app:// 协议解析的回归测试（node:test，不依赖 electron，也不启动应用）。
 *
 * 背景：原先用 http://127.0.0.1:<端口> 加载，17932 被占用就顺延 → origin 跟着端口变，
 * localStorage / IndexedDB / Cache API 全部换库（桌面端表现为「登录、设置、缓存全没了」）。
 * 现在固定 app://jm，解析逻辑在 static-resolve.cjs，这里覆盖任务要求的最小集合：
 *   正常 js/css、SPA 回退、目录穿越拒绝（../、%2e%2e、反斜杠）、缺失资源 404、Content-Type。
 *
 * 处理器只读 request.url / request.method，所以这里传普通对象而不是 new Request()：
 * Node 的 Request 不接受 app: 这类非 http(s) 方案，而 Electron 里由 Chromium 构造 Request，
 * 字段形状与这里等价。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { after } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveAppRequest, createAppProtocolHandler } = require("./static-resolve.cjs");

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/** 造一个和真实布局同构的夹具：<tmp>/dist 与共享前缀的兄弟目录 <tmp>/dist-legacy */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jm-app-"));
  tmpDirs.push(root);
  const dist = path.join(root, "dist");
  const distLegacy = path.join(root, "dist-legacy");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.mkdirSync(distLegacy);
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>modern</title>");
  fs.writeFileSync(path.join(dist, "app.js"), "console.log('app');");
  fs.writeFileSync(path.join(dist, "style.css"), "body{color:#100F0F}");
  fs.writeFileSync(path.join(dist, "assets", "logo.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
  fs.writeFileSync(path.join(dist, "assets", "blob.bin"), "BIN");
  fs.writeFileSync(path.join(distLegacy, "index.html"), "<!doctype html><title>LEGACY-SHOULD-NOT-LEAK</title>");
  fs.writeFileSync(path.join(root, "package.json"), '{"secret":"SHOULD-NOT-LEAK"}');
  return { root, dist };
}

/** 只有 dist 目录、没有 index.html，用来验证「连兜底页都没有」时也是 404 */
function makeBareFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jm-app-bare-"));
  tmpDirs.push(root);
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist);
  return { root, dist };
}

function req(url, method) {
  return { url, method: method || "GET" };
}

// ---------------- 纯解析：正常资源 / MIME ----------------

test("resolveAppRequest: 根路径映射到 index.html", () => {
  const { dist } = makeFixture();
  const r = resolveAppRequest(dist, "app://jm/");
  assert.equal(r.status, 200);
  assert.equal(r.file, path.join(dist, "index.html"));
  assert.equal(r.contentType, "text/html; charset=utf-8");
  assert.equal(r.spaFallback, true);
});

test("resolveAppRequest: 正常 js 文件带 text/javascript", () => {
  const { dist } = makeFixture();
  const r = resolveAppRequest(dist, "app://jm/app.js");
  assert.equal(r.status, 200);
  assert.equal(r.file, path.join(dist, "app.js"));
  assert.equal(r.contentType, "text/javascript");
  assert.equal(r.spaFallback, false);
});

test("resolveAppRequest: css / svg / 未知扩展名的 Content-Type", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/style.css").contentType, "text/css");
  assert.equal(resolveAppRequest(dist, "/assets/logo.svg").contentType, "image/svg+xml");
  assert.equal(resolveAppRequest(dist, "/assets/blob.bin").contentType, "application/octet-stream");
});

test("resolveAppRequest: query / hash 不影响解析", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/app.js?v=2#hash").file, path.join(dist, "app.js"));
});

// ---------------- 纯解析：SPA 回退 ----------------

test("resolveAppRequest: 无扩展名的深层路由回退 index.html", () => {
  const { dist } = makeFixture();
  const r = resolveAppRequest(dist, "app://jm/some/deep/route");
  assert.equal(r.status, 200);
  assert.equal(r.file, path.join(dist, "index.html"));
  assert.equal(r.spaFallback, true);
});

test("resolveAppRequest: 目录路径也回退 index.html", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/assets/").file, path.join(dist, "index.html"));
});

test("resolveAppRequest: index.html 不存在时回退也是 404（不返回空 200）", () => {
  const { dist } = makeBareFixture();
  assert.equal(resolveAppRequest(dist, "/some/route").status, 404);
  assert.equal(resolveAppRequest(dist, "/").status, 404);
});

// ---------------- 纯解析：越界 / 畸形 ----------------

test("resolveAppRequest: ../ 越界返回 403", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/../package.json").status, 403);
  assert.equal(resolveAppRequest(dist, "/../../package.json").status, 403);
  assert.equal(resolveAppRequest(dist, "app://jm/../../package.json").status, 403);
});

test("resolveAppRequest: 编码穿越 %2e%2e 返回 403", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/%2e%2e/package.json").status, 403);
  assert.equal(resolveAppRequest(dist, "/..%2Fdist-legacy/index.html").status, 403);
  assert.equal(resolveAppRequest(dist, "/%2e%2e%2f%2e%2e%2fpackage.json").status, 403);
});

test("resolveAppRequest: 反斜杠穿越（含 %5C 编码）返回 403", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/..\\..\\package.json").status, 403);
  assert.equal(resolveAppRequest(dist, "/..%5C..%5Cpackage.json").status, 403);
});

test("resolveAppRequest: 共享前缀的兄弟目录 dist-legacy 必须 403", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/../dist-legacy/index.html").status, 403);
  assert.equal(resolveAppRequest(dist, "/..%2Fdist-legacy/index.html").status, 403);
});

test("resolveAppRequest: 畸形百分号转义 / NUL 返回 400，不抛异常", () => {
  const { dist } = makeFixture();
  assert.equal(resolveAppRequest(dist, "/%").status, 400);
  assert.equal(resolveAppRequest(dist, "/%zz").status, 400);
  assert.equal(resolveAppRequest(dist, "/%00").status, 400);
});

// ---------------- 处理器：真实响应 ----------------

test("handler: 正常 js 资源 200 + 正确 Content-Type + 内容", async () => {
  const { dist } = makeFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/app.js"));
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get("content-type")), /javascript/);
  assert.equal(await res.text(), "console.log('app');");
});

test("handler: css 资源 Content-Type 是 text/css", async () => {
  const { dist } = makeFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/style.css"));
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get("content-type")), /^text\/css/);
});

test("handler: SPA 路由回退 index.html", async () => {
  const { dist } = makeFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/some/deep/route"));
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get("content-type")), /text\/html/);
  assert.match(await res.text(), /modern/);
});

test("handler: 缺失资源返回 404 而不是 HTML", async () => {
  const { dist } = makeFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/missing.js"));
  assert.equal(res.status, 404);
  assert.match(String(res.headers.get("content-type")), /text\/plain/);
  assert.equal(await res.text(), "not found");
});

test("handler: 穿越请求返回 403 且不泄漏父目录文件", async () => {
  const { dist } = makeFixture();
  const handler = createAppProtocolHandler(dist);
  const res = await handler(req("app://jm/../package.json"));
  assert.equal(res.status, 403);
  assert.equal(await res.text(), "forbidden");
  const res2 = await handler(req("app://jm/..%2Fdist-legacy/index.html"));
  assert.equal(res2.status, 403);
  assert.equal((await res2.text()).includes("LEGACY-SHOULD-NOT-LEAK"), false);
});

test("handler: HEAD 请求只回头不回体", async () => {
  const { dist } = makeFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/app.js", "HEAD"));
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get("content-type")), /javascript/);
  assert.equal(await res.text(), "");
});

test("handler: index.html 缺失时导航请求也是 404", async () => {
  const { dist } = makeBareFixture();
  const res = await createAppProtocolHandler(dist)(req("app://jm/some/route"));
  assert.equal(res.status, 404);
  assert.equal(await res.text(), "not found");
});
