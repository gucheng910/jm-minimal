import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import legacy from "@vitejs/plugin-legacy";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8"));

/**
 * 两种构建（产物差异见 BUILDING §4 与 README 下载表）：
 *   npm run build         → 现代包 dist/（es2022）：WebView / Chromium 80+ 使用
 *   npm run build:compat  → 兼容包 dist-compat/：额外产出 nomodule 的 ES5 legacy 包 + polyfills，
 *                           老内核由 @vitejs/plugin-legacy 的现代性探测脚本自动加载
 *
 * 2.1.0 起原来的 legacy（Android 6 / minSdk 23 / 关 ServiceWorker / 不含去条纹）**并入 compat**：
 * 同一个 --mode compat 产物，加上 JM_NO_SEAM=1 / JM_NO_SW=1 / minSdk 23 就是老安卓包，
 * 构建入口是 tools/build-compat-apk.ps1（原来那份 build-legacy-apk.ps1 已合并进来）。
 */
export default defineConfig(({ mode }) => {
  const compat = mode === "compat";
  /** 需要 ES5 legacy 产物的那一档（老内核 / 老安卓包） */
  const oldKernel = compat;
  const variant = compat ? "compat" : "modern";
  return {
    plugins: [
      react(),
      ...(oldKernel
        ? [legacy({
            // 老内核下限：Chromium 61（原生支持 <script type="module"> 的起点）
            targets: ["chrome >= 61", "android >= 7", "safari >= 12"],
            // 现代包不加 polyfill（体积优先）；legacy 包自带 core-js
            modernPolyfills: false
          })]
        : [])
    ],
    server: {
      host: "0.0.0.0",
      port: 5173,
      // 别去 watch 这些目录：_archive 里有浏览器 profile（锁文件会让 watcher 抛 EBUSY 把 dev server 打挂），
      // release/release-pc 是几百 MB 的打包产物，watch 它们纯属浪费 IO
      watch: { ignored: ["**/_archive/**", "**/release/**", "**/release-pc/**", "**/android/app/build/**", "**/dist/**", "**/dist-compat/**"] }
    },
    build: {
      /* 🚨 不能是 es2022：README / BUILDING 承诺 modern 包支持 WebView / Chromium 80+，
         而 es2022 目标会保留 ??= / &&=（Chromium 85 才有）。实测 dist 里有 9 处 ??=、22 处 &&=，
         80~84 的 WebView 直接语法错误白屏；更糟的是 index.html 的老内核探测只查
         Promise/fetch/Symbol（80~84 全部通过）→ 连"WebView 版本过低"的提示都不会出现，
         用户永久停在「加载中…」。降到 chrome80 由 esbuild 自动降级，体积增量可忽略。
         compat 变体同样受益（它的 modern chunk 也只会被"支持模块"的浏览器加载，
         而 Chrome 61~93 之间同样不完整支持 es2022）。 */
      target: ["chrome80", "safari13"],
      outDir: compat ? "dist-compat" : "dist",
      emptyOutDir: true
    },
    // 构建时从 package.json 读取版本，注入前端常量（构建产物中 LOCAL_VERSION 始终与 package.json 一致）
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      // 构建变体：更新器据此挑选对应的 APK 资产（两个包同名同版本，只能构建期区分）
      __BUILD_VARIANT__: JSON.stringify(variant),
      // 老安卓构建（build-compat-apk.ps1 里 JM_NO_SEAM=1）：整块去条纹（接缝修复）逻辑被摇掉，
      // 阅读器设置里也不再出现开关 —— 这不是"默认关闭"，是这个包根本不带这个功能。
      __NO_SEAM__: JSON.stringify(process.env.JM_NO_SEAM === "1"),
    }
  };
});
