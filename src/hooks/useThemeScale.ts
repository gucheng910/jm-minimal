import { useEffect, useState } from "react";
import { on } from "../core/bus";
import { loadThemeScale } from "../core/themeScale";
import type { ThemeScaleConfig } from "../core/themeScale";

/**
 * 订阅全局外观刻度（圆角 / 字号 / 疏密 / 强调色）。
 *
 * 与 `useListLayout` / `useDetailLayout` 同一套模式：真值在 localStorage，
 * 事件只播"变了"。但这一层的订阅面**只有一个** —— 设置页那个面板，
 * 因为其余所有消费者都是 CSS（属性挂在 `<html>` 上，样式自己会重算），
 * 不需要任何组件跟着重渲染。这也正是它做成"令牌 + 属性"而不是"传 prop"的原因。
 */
export function useThemeScale(): ThemeScaleConfig {
  const [cfg, setCfg] = useState<ThemeScaleConfig>(() => loadThemeScale());
  useEffect(() => on("jm:themeScale", () => setCfg(loadThemeScale())), []);
  return cfg;
}
