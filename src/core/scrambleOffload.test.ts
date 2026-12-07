// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { decodeFusedPage, fusedHostBlocked, paintScrambled } from "./scrambleOffload";

/** 融合路径的回落契约：环境不支持 Worker 时一律返回 null，让阅读器回落 <img> 老路，行为与改造前一致 */
describe("decodeFusedPage：无 Worker 时的回落契约", () => {
  it("jsdom 无 Worker → 直接 null（不发请求、不抛错）", async () => {
    await expect(decodeFusedPage("https://img.test/media/photos/1/00001.webp", 10, false)).resolves.toBeNull();
  });

  it("非法 URL → null；fusedHostBlocked 对非法 URL 返回 false", async () => {
    await expect(decodeFusedPage("not a url", 10, false)).resolves.toBeNull();
    expect(fusedHostBlocked("not a url")).toBe(false);
    expect(fusedHostBlocked("https://img.test/x.webp")).toBe(false);
  });

  it("parts<2 时 paintScrambled 维持旧契约 ok:false（融合只接管需重排的页）", async () => {
    const cv = document.createElement("canvas");
    const img = document.createElement("img");
    const r = await paintScrambled(cv, img, { parts: 1, repair: false });
    expect(r.ok).toBe(false);
  });
});
