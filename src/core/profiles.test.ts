// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UI_KEYS } from "./constants";
import {
  applyProfile,
  deleteProfile,
  exportProfiles,
  importProfiles,
  listProfiles,
  renameProfile,
  saveProfile,
} from "./profiles";

beforeEach(() => localStorage.clear());

describe("配置档案：保存/应用/删除", () => {
  it("保存当前整套键的快照；应用写回并清掉快照没有的键", () => {
    localStorage.setItem(UI_KEYS.detailLayout, "{\"blocks\":[]}");
    localStorage.setItem(UI_KEYS.themeScale, "{\"accent\":\"blue\"}");
    const p = saveProfile("夜间护眼版")!;
    expect(p.name).toBe("夜间护眼版");
    expect(listProfiles()).toHaveLength(1);

    localStorage.setItem(UI_KEYS.detailLayout, "{\"other\":1}");
    localStorage.setItem(UI_KEYS.readerStyle, "{\"scrollbar\":\"wide\"}");
    expect(applyProfile(p.id)).toBe(true);
    expect(localStorage.getItem(UI_KEYS.detailLayout)).toContain("blocks");
    // 快照里没有的键在应用后被删除（回到默认），不会残留成混搭
    expect(localStorage.getItem(UI_KEYS.readerStyle)).toBeNull();
  });

  it("重命名与删除；应用不存在的 id 返回 false", () => {
    const p = saveProfile("甲")!;
    renameProfile(p.id, "乙");
    expect(listProfiles()[0].name).toBe("乙");
    expect(applyProfile("no-such-id")).toBe(false);
    deleteProfile(p.id);
    expect(listProfiles()).toHaveLength(0);
  });

  it("对空名称兜底命名，不产生空档案名", () => {
    const p = saveProfile("   ")!;
    expect(p.name.length).toBeGreaterThan(0);
  });

  it("写失败返回 null 而不是假报成功（2026-12-12 审查回归）", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceeded"); });
    try {
      expect(saveProfile("写不进去")).toBeNull();
    } finally { spy.mockRestore(); }
  });
});

describe("配置档案：导入导出", () => {
  it("导出→清空→导入往返，档案内容一致（id 重新生成）", () => {
    localStorage.setItem(UI_KEYS.themeScale, "{\"accent\":\"red\"}");
    const orig = saveProfile("往返测试")!;
    const json = exportProfiles();
    localStorage.clear();
    expect(listProfiles()).toHaveLength(0);
    const r = importProfiles(json);
    expect(r.ok).toBe(true);
    expect(r.count).toBe(1);
    const got = listProfiles()[0];
    expect(got.name).toBe("往返测试");
    expect(got.data[UI_KEYS.themeScale]).toContain("red");
    expect(got.id).not.toBe(orig.id);
  });

  it("文件头不对 / 非 JSON / 空档案整体拒绝且不写坏现状", () => {
    localStorage.setItem(UI_KEYS.themeScale, "keep-me");
    expect(importProfiles("not json").ok).toBe(false);
    expect(importProfiles(JSON.stringify({ app: "other", kind: "jmclient-profiles", profiles: [] })).ok).toBe(false);
    expect(importProfiles(JSON.stringify({ app: "jmclient", kind: "jmclient-profiles", profiles: [] })).ok).toBe(false);
    expect(localStorage.getItem(UI_KEYS.themeScale)).toBe("keep-me");
  });

  it("白名单外的键被丢弃、超限值被丢弃，其余正常导入", () => {
    const json = JSON.stringify({
      app: "jmclient",
      kind: "jmclient-profiles",
      version: 1,
      profiles: [{
        name: "混合包",
        at: 123,
        data: { [UI_KEYS.themeScale]: "{\"accent\":\"green\"}", "evil.key": "x", [UI_KEYS.theme]: "y".repeat(200001) },
      }],
    });
    const r = importProfiles(json);
    expect(r.ok).toBe(true);
    const got = listProfiles()[0];
    expect(got.data[UI_KEYS.themeScale]).toContain("green");
    expect(got.data["evil.key"]).toBeUndefined();
    expect(got.data[UI_KEYS.theme]).toBeUndefined();
  });
});
