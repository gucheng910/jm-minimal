// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { UI_KEYS } from "./constants";
import { pushUndoSnapshot, undoCount, undoLast } from "./undo";

beforeEach(() => localStorage.clear());

const setAll = (v: string) => {
  localStorage.setItem(UI_KEYS.themeScale, v);
  localStorage.setItem(UI_KEYS.appearance, v + "-app");
};

describe("撤销栈", () => {
  it("入栈的是修改前的状态，撤销精确写回（含删除当时不存在的键）", () => {
    setAll("A");
    pushUndoSnapshot();
    setAll("B");
    localStorage.setItem(UI_KEYS.readerStyle, "B-reader");
    expect(undoCount()).toBe(1);
    expect(undoLast()).toBe(true);
    expect(localStorage.getItem(UI_KEYS.themeScale)).toBe("A");
    expect(localStorage.getItem(UI_KEYS.appearance)).toBe("A-app");
    expect(localStorage.getItem(UI_KEYS.readerStyle)).toBeNull();
    expect(undoCount()).toBe(0);
    expect(undoLast()).toBe(false);
  });

  it("连续两次相同快照只入栈一次（同一档位重复点不刷栈）", () => {
    setAll("A");
    pushUndoSnapshot();
    pushUndoSnapshot();
    expect(undoCount()).toBe(1);
  });

  it("多步按后进先出回滚", () => {
    setAll("A");
    pushUndoSnapshot();
    setAll("B");
    pushUndoSnapshot();
    setAll("C");
    expect(undoLast()).toBe(true);
    expect(localStorage.getItem(UI_KEYS.themeScale)).toBe("B");
    expect(undoLast()).toBe(true);
    expect(localStorage.getItem(UI_KEYS.themeScale)).toBe("A");
  });
});
