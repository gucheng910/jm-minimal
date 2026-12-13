"use strict";
/**
 * PC 壳的静态资源解析（纯 Node，不依赖 electron —— 这样才能被单元测试直接跑）。
 *
 * 解析逻辑由两条加载路径共用：
 *   1) static-server.cjs 的本地 HTTP 服务（降级路径，17932 起顺延找端口）；
 *   2) main.cjs 的 app:// 协议处理器（默认路径，origin 恒定 app://jm）。
 * 共用是为了让两边的 MIME、越界判定与 SPA 回退行为完全一致，降级时表现不漂移。
 *
 * 2026-09-13 代码审查发现的两个真实缺陷，都由这里的 resolveFile 挡住：
 *   1) `decodeURIComponent` 对畸形转义（如 `GET /%`）抛 URIError，而它发生在 request
 *      回调里 → 主进程未捕获异常。任何能访问 127.0.0.1:17932-17951 的本地进程、
 *      或用户访问的任意网页（一张 `<img src="http://127.0.0.1:17932/%">` 就够）都能触发。
 *   2) 越界守卫写的是 `file.startsWith(DIST)`，少了分隔符 → `dist-legacy` / `dist-compat`
 *      这类共享前缀的兄弟目录会被判定为"在根目录内"，实测能读到 `dist-legacy/index.html`。
 *
 * 回归用例见同目录 static-server.test.cjs 与 app-protocol.test.cjs。
 */
const fs = require("fs");
const path = require("path");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm"
};

/** decodeURIComponent 包一层：畸形百分号转义给 400，而不是让 URIError 冒出去 */
function decodePathname(rawUrl) {
  try {
    return { ok: true, pathname: decodeURIComponent(String(rawUrl || "/").split("?")[0]) };
  } catch {
    return { ok: false, status: 400 };
  }
}

/**
 * 把请求 URL 解析成磁盘路径（HTTP 服务用；保持 2026-09-13 审查后的行为不变）。
 * @returns {{status:200, file:string} | {status:400} | {status:403}}
 */
function resolveFile(root, rawUrl) {
  const decoded = decodePathname(rawUrl);
  if (!decoded.ok) return { status: 400 };
  const pathname = decoded.pathname;
  if (pathname.indexOf("\0") !== -1) return { status: 400 };
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.normalize(path.join(root, rel));
  // 必须带上分隔符：只比 root 时，"E:\...\dist-legacy" 因为共享 "dist" 前缀会被放行
  if (file !== root && file.slice(0, root.length + path.sep.length) !== root + path.sep) {
    return { status: 403 };
  }
  return { status: 200, file };
}

/** 只有"页面导航"才允许回退到 index.html */
function wantsHtml(req) {
  const accept = String((req.headers && req.headers.accept) || "");
  return accept === "" || accept.indexOf("text/html") !== -1;
}

function contentTypeFor(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * 把 app:// 请求解析成磁盘路径（纯函数，app-protocol.test.cjs 直接覆盖）。
 * 规则：
 *   - 畸形转义 / NUL → 400；
 *   - 目录穿越（".." 段、编码穿越、反斜杠、Windows 会吞掉的尾部点/空格）→ 403；
 *   - 有扩展名但文件不存在 → 404（绝不把 HTML 当脚本返回）；
 *   - 无扩展名的路径（SPA 路由）/ 目录 → 回退 index.html（index.html 也缺则 404）。
 * @param {string} root dist 目录
 * @param {string} rawUrl "app://jm/assets/x.js" 或 "/assets/x.js"
 * @returns {{status:200, file:string, contentType:string, spaFallback:boolean} | {status:400|403|404}}
 */
function resolveAppRequest(root, rawUrl) {
  let raw = String(rawUrl || "/");
  // 完整 URL 只取 path 部分。这里刻意不用 new URL()：它会把 ".." 段规范化掉，
  // 越界请求在解析前就被悄悄抹平，安全判定就看不到原始路径了。
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(raw);
  if (schemeMatch) raw = raw.slice(schemeMatch[0].length);
  raw = raw.split("#")[0].split("?")[0];
  if (raw === "") raw = "/";

  const decoded = decodePathname(raw);
  if (!decoded.ok) return { status: 400 };
  const pathname = decoded.pathname;
  if (pathname.indexOf("\0") !== -1) return { status: 400 };
  // URL 路径只该用 "/"；反斜杠（含 %5C 解码出来的）在 Windows 上就是路径分隔符，一律拒绝
  if (pathname.indexOf("\\") !== -1) return { status: 403 };
  const rel = pathname.replace(/^\/+/, "");
  // 两道闸：先按段拒绝 ".."，再靠归一化后的前缀兜底，任一失效另一道仍挡得住
  if (rel.split("/").indexOf("..") !== -1) return { status: 403 };
  // Windows 会把路径尾部的点和空格吞掉（".. " 等同 ".."），这类段同样拒绝
  if (/(^|\/)[^/]*[.\s](\/|$)/.test(rel)) return { status: 403 };

  const file = path.normalize(path.join(root, rel));
  if (file !== root && file.slice(0, root.length + path.sep.length) !== root + path.sep) {
    return { status: 403 };
  }
  if (isFile(file)) {
    return { status: 200, file, contentType: contentTypeFor(file), spaFallback: false };
  }
  // 缺失的 .js / .css 必须 404：浏览器会把 HTML 当脚本解析，报错信息完全指不到真正的原因
  if (path.extname(rel) !== "") return { status: 404 };
  const indexFile = path.join(root, "index.html");
  if (!isFile(indexFile)) return { status: 404 };
  return { status: 200, file: indexFile, contentType: MIME[".html"], spaFallback: true };
}

function textResponse(status, body) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/**
 * 构造 protocol.handle("app", handler) 用的处理器（纯 Node，可单测）。
 * 返回 (request) => Promise<Response>；只用到 request.url / request.method 两个字段。
 */
function createAppProtocolHandler(root) {
  return async function appProtocolHandler(request) {
    const rawUrl = request && request.url ? request.url : "/";
    let resolved;
    try {
      resolved = resolveAppRequest(root, rawUrl);
    } catch {
      // 解析失败也绝不能把异常抛进 Chromium 的协议栈（渲染进程会直接 ERR_FAILED 白屏）
      return textResponse(500, "internal error");
    }
    if (resolved.status !== 200) {
      return textResponse(resolved.status, resolved.status === 403 ? "forbidden" : "not found");
    }
    let data;
    try {
      data = await fs.promises.readFile(resolved.file);
    } catch {
      // 解析与读取之间文件被删（更新器替换 dist 的瞬间可能发生）
      return textResponse(404, "not found");
    }
    const headers = { "Content-Type": resolved.contentType };
    if (request && request.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(data, { status: 200, headers });
  };
}

module.exports = {
  MIME,
  resolveFile,
  wantsHtml,
  contentTypeFor,
  resolveAppRequest,
  createAppProtocolHandler
};
