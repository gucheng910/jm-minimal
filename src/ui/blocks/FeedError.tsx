import type { ReactNode } from "react";
import { friendlyError } from "../../core/errorText";

/**
 * 列表加载失败卡片。
 *
 * 抽出来的原因：`<div className="card err">` 在 8 个文件里出现，形态是"错误文案 [+ 附加操作]"。
 * 三个列表页（首页/分类/搜索）的用法完全同构，首页多两个按钮（重新加载 / 去配 DNS）。
 *
 * 空 error 不渲染任何东西 —— 调用方因此可以写
 * `<FeedError error={items.length === 0 ? error : ""} />`，
 * 而不必在外面再套一层条件（与原来 `{items.length === 0 && error && (...)}` 等价）。
 */
export function FeedError({ error, onRetry, children }: {
  error: string;
  /**
   * "再来一次"的入口。列表失败后原来**没有任何可点动作**（分类 / 搜索 / 标签搜索层 /
   * 收藏足迹四处都是纯文案），用户只能切 tab 或杀掉重进。能重试的页面都应该传它。
   */
  onRetry?: () => void;
  /** 正文之后的附加操作（一般是 `<div className="row" style={{ marginTop: 8 }}>…</div>`） */
  children?: ReactNode;
}) {
  if (!error) return null;
  return (
    <div className="card err state-box">
      <div className="state-ico" aria-hidden="true">!</div>
      <p className="state-title">加载失败</p>
      {/* 统一过 friendlyError：解析层/服务端的原始串
          （`api parse failed: status=502 body=<!DOCTYPE html>…`）不该直接贴给用户。
          它会把网络类归成一句人话、业务类只取服务端文案。 */}
      <p className="state-desc">{friendlyError(error)}</p>
      {onRetry && (
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn soft sm" onClick={onRetry}>重试</button>
        </div>
      )}
      {children}
    </div>
  );
}
