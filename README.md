# JM极简版（jm-minimal）

[![Stars](https://img.shields.io/github/stars/gucheng910/jm-minimal?style=flat-square&label=Stars&color=181717)](https://github.com/gucheng910/jm-minimal/stargazers)
[![Release](https://img.shields.io/github/v/release/gucheng910/jm-minimal?style=flat-square&label=Release&color=00b578)](https://github.com/gucheng910/jm-minimal/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/gucheng910/jm-minimal/total?style=flat-square&label=Downloads&color=orange)](https://github.com/gucheng910/jm-minimal/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Android%20%7C%20Windows-1677ff?style=flat-square)]()

> 轻量、简洁的 JM 客户端 · 仅保留最基本的浏览与阅读能力

在学习 ai 的过程中，尝试构建了本项目，通过仅保留核心功能和线路及源的自动测速以获得了清爽的 jm 使用体验，如果觉得本项目有用的话请给我打个 star 吧(๑╹ヮ╹๑)ﾉ

## 下载（Download）

最新发行版：[Releases](https://github.com/gucheng910/jm-minimal/releases/latest)（无需自行构建）

| 文件 | 适用 | 下载 |
|---|---|---|
| `jm-minimal-modern-2.4.0.apk` | Android 7.0+，系统 WebView 80+（绝大多数机型） | [下载](https://github.com/gucheng910/jm-minimal/releases/download/v2.4.0/jm-minimal-modern-2.4.0.apk) |
| `jm-minimal-compat-2.4.0.apk` | Android 6.0+，系统 WebView 57+（老机型 / 无法更新 WebView） | [下载](https://github.com/gucheng910/jm-minimal/releases/download/v2.4.0/jm-minimal-compat-2.4.0.apk) |
| `jm-minimal-portable-2.4.0.exe` | Windows 10+ x64（免安装便携版） | [下载](https://github.com/gucheng910/jm-minimal/releases/download/v2.4.0/jm-minimal-portable-2.4.0.exe) |
| `jm-minimal-setup-2.4.0.exe` | Windows 10+ x64（NSIS 安装包） | [下载](https://github.com/gucheng910/jm-minimal/releases/download/v2.4.0/jm-minimal-setup-2.4.0.exe) |
| `jm-minimal-ios-2.4.0.ipa` | iOS 16+（**未签名**，需 SideStore / 自签工具安装） | [下载](https://github.com/gucheng910/jm-minimal/releases/download/v2.4.0/jm-minimal-ios-2.4.0.ipa) |

> **两个安卓包怎么选**：能正常更新 WebView 就用 **modern**；老机器或 WebView 停在 57~79 用 **compat**（ES5 产物、关闭动效、不含去条纹，优先保证流畅）。WebView 低于 57 请先更新「Android System WebView」。HarmonyOS 2~4 两个包都能装，HarmonyOS NEXT 不再兼容 APK。打不开或白屏：先更新 WebView，仍不行换 compat 包。

App 内「左侧菜单 → 版本 → 检查更新」同样读取本仓库最新 Release，可一键下载更新（直连 GitHub 不畅时会自动改用镜像通道；若全部通道都不通，请到本页面手动下载）。

## 使用须知

感谢使用本应用。请在使用前阅读以下说明：

1. 本应用为 AI 辅助开发的开源作品，仅供学习与技术交流，不构成任何实际用途承诺。代码完全开源：[gucheng910/jm-minimal](https://github.com/gucheng910/jm-minimal)；应用本身不收费，如您是在其他平台付费获取的，请立即退款并前往上述仓库获取最新版本。
2. 本应用仅作为 JM 官方服务的客户端，站内所有内容均通过官方接口获取，版权归原平台及作者所有。
3. 应用内的赞助入口与广告位均指向 JM 官方渠道，收益归官方所有，与本应用开发者无关。JM 属于每一位热爱它的用户，如条件允许，欢迎点一下应用内的官方广告或在经济上支持 JM，共同支持平台长久发展。西门！🙏🙏🙏
4. 出于轻量化考虑，本应用砍掉了注册、信箱等大部分功能，仅保留基础功能，适合 JM 轻量使用者在特殊情况下作临时替代。需要更多功能请移步 [JM 官方发布页](https://18comic.vip/stray/) 下载官方版本。
5. **图源选择与测速已合并为「更快的源」**：阅读器里点一下就会自动测速并切到该漫画最快的图源，测速完成后弹窗不会自动关闭，可以手动改选；关闭弹窗即停止测速，不会在后台偷偷换源。
6. 阅读器支持「去条纹」：用简单算法尝试去除部分漫画的条纹（本地图像处理，不消耗额外流量，默认开启）。按钮亮 = 修复后效果，灭 = 原图，点击即可对照；处理在进入视口后由后台空闲时逐页进行，不影响翻页与首屏可读。
7. 详情页的作者与标签是**可点击的蓝字**：点一下直接按作者 / 标签搜索，进入独立的结果页（搜索词不可修改，只能返回）。「相关漫画」「登场人物」同样可点；返回依次回到详情页 → 列表页。
8. 页面切换使用推拉动效：列表进详情、详情返回、进搜索结果页都有转场（系统开启「减少动态效果」时自动关闭）。
9. **连载多话合并**：足迹和缓存里的连载作品不再按「话」重复收录，同一本书只占一条。足迹显示「读到 第 N 话」，点一下回到最后阅读的那一话；缓存管理按「书」分组，可单独暂停 / 重下 / 删除某一话。阅读器工具栏会显示当前话数，点开可直接切换；点「缓存」会先询问要缓存哪些话（默认只选当前话，支持全选 / 反选，已缓存的话显示 ✓ 且不可重复选择）。
10. **离线元数据与离线详情页**：缓存漫画时会把简介、标签、作者、目录一起存到本地，断网也能看。在缓存管理里点已缓存漫画，先进的是离线详情页 —— 目录标出哪些话已缓存，已缓存的话直接离线阅读，未缓存的话走网络；从一话退回来目录和滚动位置都还在。

感谢您的理解与支持。

## 构建

> 普通用户请直接从上方「下载」获取安装包，以下内容面向开发者。

```bash
npm install
npm run check        # 门禁：lint + 对比度 + 挂起扫描 + flex gap 扫描 + 单测
npm run build        # 产出 dist/
npm run cap:sync     # 同步 Android 工程
npm run pc:pack      # 打包 Windows（NSIS 安装包 + 便携版）
```

Android 正式包：`android/app/build/outputs/apk/release/app-release.apk`
发版一条龙（版本同步 → 双 APK → PC 包）：`node tools/release.mjs <version>`

## 许可

代码仅供学习交流。请遵守所在地法律与目标平台的服务条款；请勿将本仓库用于任何商业或违规用途。
