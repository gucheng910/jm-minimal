// 缓存列表的封面"看得见"这件事，横跨两个文件：
//   · CacheCenter 的 GroupCover 决定 DOM（容器类名）；
//   · index.css 的「没加载成功就别画」规则决定它会不会被 visibility:hidden 藏掉。
// 2.3.4–2.3.7 一直在修数据层（manifest、页序、封面落盘），却始终"没有封面"，
// 根因就是这条 CSS：缓存中心的列表项同样用 `.list-item`，它的 <img> 不加 `.in`，
// 于是整片被藏掉 —— 图早就在磁盘上了，只是从来没被画出来。
// 这类跨文件契约用单测表达不了（jsdom 不算 CSS 布局），所以在这里把两端的约定钉死。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const center = readFileSync(new URL("./CacheCenter.tsx", import.meta.url), "utf8");

describe("缓存列表的封面可见性", () => {
  it("「没加载成功就别画」的规则必须豁免缓存中心的封面容器", () => {
    expect(css).toContain(".list-item > .thumb-box:not(.group-cover) > .thumb:not(.in)");
  });

  it("缓存中心的封面容器带着 group-cover 这个豁免标记", () => {
    expect(center).toContain('className="thumb-box group-cover"');
  });

  it("封面图仍自己处理加载失败（豁免不等于不设防）", () => {
    // 豁免之后浏览器会画出 alt 与破图标；这里必须保留 onError 把它压掉，
    // 免得出现"封面裂了"的样子
    expect(center).toContain("onError={(e) => { e.currentTarget.style.opacity = \"0\"; }}");
  });
});
