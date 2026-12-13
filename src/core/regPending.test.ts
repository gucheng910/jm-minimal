// @vitest-environment jsdom
/** 注册暂存：坏数据不抛、冷却跨重启仍然有效（关 App 不能绕过 60 秒）。 */
import { afterEach, describe, expect, it } from "vitest";
import { clearRegPending, loadRegPending, resendLeftOf, saveRegPending } from "./regPending";

afterEach(() => localStorage.clear());

describe("注册未完成的暂存", () => {
  it("存了能读回；trim 两端空白", () => {
    saveRegPending({ username: "  alice  ", email: " a@b.c ", resendUntil: 12345 });
    expect(loadRegPending()).toEqual({ username: "alice", email: "a@b.c", resendUntil: 12345 });
  });

  it("坏数据/缺账号一律当没有（不抛）", () => {
    localStorage.setItem("jmclient.regPending.v1", "{ 不是 JSON");
    expect(loadRegPending()).toBeNull();
    localStorage.setItem("jmclient.regPending.v1", JSON.stringify({ email: "a@b.c" }));
    expect(loadRegPending()).toBeNull();
    localStorage.setItem("jmclient.regPending.v1", JSON.stringify({ username: "   " }));
    expect(loadRegPending()).toBeNull();
  });

  it("resendUntil 非法值归一成 0（不会出现 NaN 冷却）", () => {
    localStorage.setItem("jmclient.regPending.v1", JSON.stringify({ username: "u", email: "", resendUntil: "x" }));
    expect(loadRegPending()).toEqual({ username: "u", email: "", resendUntil: 0 });
  });

  it("冷却剩余秒数向上取整；过期/无冷却为 0", () => {
    const p = { username: "u", email: "", resendUntil: 60_000 };
    expect(resendLeftOf(p, 59_001)).toBe(1);
    expect(resendLeftOf(p, 30_000)).toBe(30);
    expect(resendLeftOf(p, 60_000)).toBe(0);
    expect(resendLeftOf(p, 99_999)).toBe(0);
    expect(resendLeftOf(null)).toBe(0);
  });

  it("clear 之后读不到", () => {
    saveRegPending({ username: "u", email: "", resendUntil: 0 });
    clearRegPending();
    expect(loadRegPending()).toBeNull();
  });
});
