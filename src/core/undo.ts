/**
 * 外观修改撤销栈：每次离散落盘（改一档/拖完松手/套预设）之前，把当前整套键值快照入栈；
 * 撤销 = 弹出栈顶写回（调用方随后刷新界面，与配置档案应用同一条路径）。
 *
 * 为什么快照整套键而不是逐键记差分：配置只有七八个键、每个几百字节，整栈 20 步上限
 * 内存可忽略；整套快照天然原子（不会撤一半留一半混搭）。与档案的区别：档案是用户
 * 命名的长期资产（手动保存），撤销栈是系统自动记的短期后悔药（自动入栈、自动丢旧）。
 */
import { UI_KEYS } from "./constants";
import { THEME_BUNDLE_KEYS } from "./themeScale";

const UNDO_KEYS: ReadonlyArray<string> = [...THEME_BUNDLE_KEYS, UI_KEYS.appearance];
const MAX_STEPS = 20;
const MAX_TOTAL_CHARS = 300000;

interface UndoStep {
  at: number;
  data: Record<string, string | null>;
}

interface UndoFile {
  steps: UndoStep[];
}

function readSteps(): UndoStep[] {
  try {
    const raw = localStorage.getItem(UI_KEYS.undo);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<UndoFile>;
    if (!Array.isArray(parsed.steps)) return [];
    return parsed.steps.filter((s) => s && typeof s === "object" && s.data && typeof s.data === "object");
  } catch {
    return [];
  }
}

function writeSteps(steps: UndoStep[]): void {
  try {
    localStorage.setItem(UI_KEYS.undo, JSON.stringify({ steps } satisfies UndoFile));
  } catch { /* 超额/隐私模式：撤销栈不可用而已 */ }
}

function capture(): Record<string, string | null> {
  const data: Record<string, string | null> = {};
  for (const key of UNDO_KEYS) {
    try {
      data[key] = localStorage.getItem(key);
    } catch {
      data[key] = null;
    }
  }
  return data;
}

/** 在一次离散修改落盘之前调用：把「改之前」的整套状态入栈（与栈顶完全相同则不重复入栈） */
export function pushUndoSnapshot(): void {
  try {
    const snap = capture();
    const steps = readSteps();
    const top = steps[0];
    if (top && JSON.stringify(top.data) === JSON.stringify(snap)) return;
    steps.unshift({ at: Date.now(), data: snap });
    while (steps.length > MAX_STEPS) steps.pop();
    let total = steps.reduce((n, s) => n + JSON.stringify(s.data).length, 0);
    while (steps.length > 1 && total > MAX_TOTAL_CHARS) {
      const dropped = steps.pop() as UndoStep;
      total -= JSON.stringify(dropped.data).length;
    }
    writeSteps(steps);
  } catch { /* ignore */ }
}

export function undoCount(): number {
  return readSteps().length;
}

/** 撤销一步：把栈顶快照写回各键并出栈；无可撤销返回 false */
export function undoLast(): boolean {
  try {
    const steps = readSteps();
    const step = steps.shift();
    if (!step) return false;
    for (const key of UNDO_KEYS) {
      const v = step.data[key];
      if (v === null || v === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, v);
    }
    writeSteps(steps);
    return true;
  } catch {
    return false;
  }
}
