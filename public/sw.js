// JM极简版 PWA 离线壳：文档走网络优先（更新即时生效），静态资源缓存优先，API/图片不劫持
// 版本号随每次发布递增：旧版本名对应的 cache 在 activate 时被清理，避免旧哈希资产无限累积。
// （构建脚本暂未自动注入，发版时手动 bump 这里；见 docs/audit-2026-12-12-full-review.md P2）
const CACHE = "jmmin-v2.4.3";
// ⚠ 离线漫画缓存的键名是 jm-offline-<话id>（见 src/core/offline.ts），
// 绝不能在这里被当成旧版本清掉——否则一次 SW 激活就抹掉用户整个离线库。
const keepCache = (name) => name === CACHE || name.startsWith("jm-offline-");
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["./", "./index.html", "./manifest.webmanifest", "./loading.svg"])).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => !keepCache(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return; // 官方 API / 图床走网络，不缓存
  if (req.mode === "navigate") {
    // 页面文档：优先网络（拿到最新 index.html 即引用新版本资源），断网回退缓存
    e.respondWith(fetch(req).catch(() => caches.match("./index.html")));
    return;
  }
  e.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        // 只缓存成功响应：瞬时 404/500 被钉死在 cache 里是历史 bug（2026-12-12 审查）
        if (res && res.ok && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      });
    })
  );
});
