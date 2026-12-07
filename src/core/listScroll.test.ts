import { beforeEach, describe, expect, it } from "vitest";
import { clearListScrollMemory, forgetListY, recallListPage, recallListY, rememberListPage, rememberListY } from "./listScroll";

describe("列表滚动位置的短期记忆", () => {
  beforeEach(() => clearListScrollMemory());

  it("没记过 = 0（顶部）", () => {
    expect(recallListY("home")).toBe(0);
    expect(recallListY("")).toBe(0);
  });

  it("按 key 各记各的：三个 tab 互不覆盖", () => {
    rememberListY("home", 820);
    rememberListY("categories", 240);
    rememberListY("search", 1500);
    expect(recallListY("home")).toBe(820);
    expect(recallListY("categories")).toBe(240);
    expect(recallListY("search")).toBe(1500);
  });

  it("取整并夹到非负（老内核的 scrollY 偶尔是小数）", () => {
    rememberListY("home", 820.7);
    expect(recallListY("home")).toBe(821);
    rememberListY("home", -30);
    expect(recallListY("home")).toBe(0);
  });

  it("NaN / Infinity 不写进去（否则恢复时 scrollTo 会拿到非法值）", () => {
    rememberListY("home", 500);
    rememberListY("home", Number.NaN);
    expect(recallListY("home")).toBe(500);
    rememberListY("home", Number.POSITIVE_INFINITY);
    expect(recallListY("home")).toBe(500);
  });

  it("空 key 不写、不读（外壳还没确定列表身份时不该产生垃圾条目）", () => {
    rememberListY("", 300);
    expect(recallListY("")).toBe(0);
  });

  it("forget 之后回到顶部（列表内容被整体替换时用）", () => {
    rememberListY("home", 900);
    forgetListY("home");
    expect(recallListY("home")).toBe(0);
  });
});

describe("列表页数记忆（深位置恢复的补载依据）", () => {
  beforeEach(() => clearListScrollMemory());

  it("没记过 = 1；按 key 各记各的", () => {
    expect(recallListPage("home")).toBe(1);
    expect(recallListPage("")).toBe(1);
    rememberListPage("home", 7);
    rememberListPage("categories", 3);
    expect(recallListPage("home")).toBe(7);
    expect(recallListPage("categories")).toBe(3);
    expect(recallListPage("search")).toBe(1);
  });

  it("取整夹正；非法值不写（0/负/NaN 保留旧值）", () => {
    rememberListPage("home", 4.9);
    expect(recallListPage("home")).toBe(4);
    rememberListPage("home", 0);
    rememberListPage("home", -2);
    rememberListPage("home", Number.NaN);
    expect(recallListPage("home")).toBe(4);
  });

  it("forget 同时清掉页数（内容整体替换后不能按旧页数补载）", () => {
    rememberListY("home", 9000);
    rememberListPage("home", 9);
    forgetListY("home");
    expect(recallListY("home")).toBe(0);
    expect(recallListPage("home")).toBe(1);
  });
});
