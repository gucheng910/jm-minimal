import { LOCAL_VERSION } from "./constants";

/**
 * 内置更新日志（v3.16）。
 *
 * ── 为什么**内置**而不是运行时拉 GitHub Release 正文（用户拍板：内置）────
 * 这个日志的用途是"升级到新版本后第一次进入首页弹出来给你看" —— 那个时刻
 * **最可能没有网**（刚装完包、国内直连 GitHub 不通是常态），拉正文等于"该弹的时候弹不出来"。
 * 内置还顺带解决两件事：文案可控（Release 正文里常混着构建说明、hash、文件名），
 * 以及**发布时能被脚本强制校验**（见 `tools/release.mjs` 的 CHANGELOG 断言 ——
 * 没有当前版本的条目就直接拒绝出包，日志因此不可能烂掉）。
 *
 * ── 维护约定 ────────────────────────────────────────────────────────
 *   · 数组**从新到旧**；`version` 必须与 `LOCAL_VERSION` 逐字相等（带 `v` 不行）；
 *   · 每条 `items` 写给**用户**看，不写内部术语（不写"轴冲突""负对照"这类词），
 *     形式统一为"哪儿 + 能做什么"；
 *   · 只保留最近若干个版本（更老的删掉即可，界面不会因此缺东西 ——
 *     `changelogFor()` 找不到条目就返回空数组，弹窗直接不出现）。
 */
export interface ChangelogEntry {
  /** 版本号，必须与 LOCAL_VERSION 相同 */
  version: string;
  /** 展示用日期（YYYY-MM-DD） */
  date: string;
  /** 这一版的一句话主题（弹窗标题下面那行） */
  title: string;
  /** 更新条目（每条一行，界面按原样换行展示） */
  items: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "2.3.6",
    date: "2026-12-06",
    title: "缓存漫画的页序修好了：不再缺页、不再跳页",
    items: [
      "以前缓存一话时后几页会互相覆盖：40 页可能只存下 10 页，打开还会乱序、跳页",
      "现在按原书页序一页一页存，中途失败也只影响那一页，不会连带覆盖别的页",
      "已经缓存过的旧漫画顺序不会自动变好，在缓存页点「重下」重存一次即可"
    ]
  },
  {
    version: "2.3.5",
    date: "2026-12-06",
    title: "缓存的漫画现在有封面了",
    items: [
      "缓存好的漫画在缓存中心里显示封面，不再是首字占位",
      "封面下载失败时会自动换一条下载通路（部分图床不允许网页直接取图）",
      "之前缓存过但没有封面的，打开缓存中心会自动补上"
    ]
  },
  {
    version: "2.3.4",
    date: "2026-12-06",
    title: "修好缓存漫画：现在能真正存进手机",
    items: [
      "缓存不再出现「有 N 页缓存失败」：图片和这一话的信息现在都能正常写入手机存储",
      "缓存失败时会说明原因（是图片没下下来，还是存不进手机），不再只有一句「缓存失败」",
      "以前失败留下的残缺缓存，进缓存中心点「重试」即可补齐"
    ]
  },
  {
    version: "2.3.3",
    date: "2026-12-04",
    title: "界面整体重做：暗色不再有看不清的地方",
    items: [
      "暗色模式修好了一批「字压字、黑盖黑」的地方：封面占位、价格、版本号、换话按钮、阅读器工具栏",
      "首页改成 3 列，书名统一两行高、副标题不再和书名一样大；加载中的骨架与真实卡片对齐",
      "详情页重排：封面、简介、按钮区的间距拉开，较长的标签不再被裁成半截",
      "设置里新增「外观」：圆角、字号、留白各三档，另有 5 套配色可一键套用",
      "外观设置可导出成一段文字发给别人，也能从别人的文字导入（只带外观，不带阅读记录和账号）"
    ]
  },
  {
    version: "2.3.2",
    date: "2026-10-22",
    title: "修复部分网络环境下登录失败",
    items: [
      "无"
    ]
  },
  {
    version: "2.3.1",
    date: "2026-10-22",
    title: "更顺一点：界面微调 + 加载更快",
    items: [
      "略微优化了界面",
      "优化了加载速度"
    ]
  },
  {
    version: "2.3.0",
    date: "2026-10-15",
    title: "自定义 UI 上线：各个页面都能自己调",
    items: [
      "新增自定义 UI：列表页 / 详情页 / 顶栏和底栏 / 阅读器都能自己调",
      "自定义入口放到了设置页最上方",
      "优化了部分界面观感",
      "优化了加载速度"
    ]
  }
];

/** 某个版本的更新日志（没有条目 → 空数组，调用方据此不弹） */
export function changelogFor(version: string, list: ChangelogEntry[] = CHANGELOG): ChangelogEntry | null {
  const v = String(version || "").trim();
  if (!v) return null;
  return list.find((e) => e.version === v) || null;
}

/** 当前版本的更新日志（弹窗用的就是它） */
export function currentChangelog(version = LOCAL_VERSION): ChangelogEntry | null {
  return changelogFor(version);
}

/**
 * 把条目拼成弹窗正文（一行一条，前面加 `·`）。
 * 单独抽出来是为了**单测能钉住格式**：`items` 为空时返回空串，
 * 弹窗那边据此不渲染空白内容块（"面板上看得见的 == 读出来生效的"）。
 */
export function changelogText(entry: ChangelogEntry | null): string {
  if (!entry || entry.items.length === 0) return "";
  return entry.items.map((s) => "· " + s).join("\n");
}
