import { describe, expect, it } from "vitest";
import { dropUnpublished, isUnpublishedAlbum } from "./unpublished";

// 夹具直接抄服务端真实回包（2026-12-12 /latest?lang=TW 实测）
const placeholder = { id: "1497970", author: "", name: "zq", image: "", update_at: 0 };
const real = { id: "1497565", author: "鏡植草", name: "[愛看什麼…] ニジサイミン", image: "", update_at: 1796973396 };

describe("isUnpublishedAlbum：/latest 里的未发布占位条目", () => {
  it("实测形态（name=zq / author 空 / update_at=0）→ 命中", () => {
    expect(isUnpublishedAlbum(placeholder)).toBe(true);
  });

  it("同页真实条目（update_at 是正的 epoch）→ 不命中", () => {
    expect(isUnpublishedAlbum(real)).toBe(false);
  });

  it("update_at 缺失或空串 → 不判（不许把「没这个字段」当成未发布）", () => {
    expect(isUnpublishedAlbum({ author: "" })).toBe(false);
    expect(isUnpublishedAlbum({ author: "", update_at: "" })).toBe(false);
    expect(isUnpublishedAlbum(null)).toBe(false);
    expect(isUnpublishedAlbum(undefined)).toBe(false);
  });

  it("update_at=0 但有作者 → 不命中（保守条件的第二重保险）", () => {
    expect(isUnpublishedAlbum({ author: "某作者", update_at: 0 })).toBe(false);
  });

  it("dropUnpublished 保序且不误删；入参不是数组时给空数组", () => {
    expect(dropUnpublished([placeholder, real, placeholder])).toEqual([real]);
    expect(dropUnpublished([])).toEqual([]);
    expect(dropUnpublished(null)).toEqual([]);
    expect(dropUnpublished(undefined)).toEqual([]);
  });
});
