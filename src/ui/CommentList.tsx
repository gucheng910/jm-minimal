// 评论区（官方 forum 接口）：纯展示，提交/加载由父级处理
import { memo, useMemo } from "react";
import { sanitizeCommentHtml } from "../core/commentRich";
import type { ForumComment, ForumPayload } from "../core/types";

/**
 * 单条评论（memo + 缓存清洗结果）。
 *
 * 原来清洗是**在父级 map 里内联**的 `sanitizeCommentHtml(...)`：每次父级重渲都会对
 * 每一条评论做一次 `new DOMParser().parseFromString` + 两轮 querySelectorAll + 递归白名单遍历
 * （实测 30~100µs/条）。而评论输入框的 `text` 是父级 state —— **每敲一个字**
 * 都会把整列评论（已加载可达上百条）重新解析一遍，叠加目录 146 行重渲，
 * 就是"打字时整页一顿"。现在内容不变就零成本。
 */
const CommentRow = memo(function CommentRow({ c }: { c: ForumComment }) {
  const html = useMemo(() => sanitizeCommentHtml(String(c.content || "")), [c.content]);
  return (
    <div className="comment-item">
      <b>{String(c.nickname || c.username || "?")}</b>
      <span className="muted"> · {String(c.update_at || c.addtime || "")}</span>
      {String(c.spoiler) === "1" && <span className="tag-spoiler">含剧透</span>}
      <div className="comment-body" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
});

interface Props {
  comments: ForumPayload | null;
  /** 官方返回的评论总数（不是已加载条数） */
  total: number;
  /** 首屏评论加载失败（与"评论为空"必须区分开，否则失败会永远显示"加载中…"） */
  error?: string;
  onRetry?: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  text: string;
  busy: boolean;
  logged: boolean;
  onTextChange: (v: string) => void;
  onSubmit: () => void;
  onLoadMore: () => void;
}

export default function CommentList({
  comments, total, error, onRetry, hasMore, loadingMore, text, busy, logged, onTextChange, onSubmit, onLoadMore
}: Props) {
  const loaded = comments?.list.length ?? 0;
  return (
    <div className="comments">
      <h3>
        评论
        {total > 0 && <span className="muted"> · 共 {total} 条，已加载 {loaded}</span>}
      </h3>
      {!comments && !error && <p className="muted">加载中…</p>}
      {!comments && error && (
        <div className="row">
          <span className="err small-err">评论加载失败</span>
          {onRetry && <button className="op-link" onClick={onRetry}>重试</button>}
        </div>
      )}
      {comments && loaded === 0 && <p className="muted">暂无评论</p>}
      {comments?.list.map((c, i) => (
        // key 不能掺 Math.random()：每次渲染都变 → React 把整列评论全部卸载重挂，
        // 滚动位置丢失、输入焦点被打断，而且每次重渲都白做一遍 sanitizeCommentHtml。
        // 官方 CID/id 缺失时退到列表下标（同一批数据下标是稳定的）。
        <CommentRow key={String(c.CID || c.id || "i" + i)} c={c} />
      ))}
      {/* 官方每页 10 条：没有这个按钮时，478 条评论的漫画只能看到 10 条 */}
      {hasMore && (
        <div className="row comment-more">
          <button className="ghost" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? "加载中…" : "加载更多评论（已加载 " + loaded + " / " + total + "）"}
          </button>
        </div>
      )}
      {comments && loaded > 0 && !hasMore && total > loaded && (
        <p className="muted comment-more">已显示全部 {loaded} 条</p>
      )}
      {logged && (
        <div className="comment-box">
          <textarea value={text} onChange={(e) => onTextChange(e.target.value)} placeholder="说点什么…" rows={3} />
          <div className="row"><button disabled={busy || !text.trim()} onClick={onSubmit}>{busy ? "发送中…" : "发表评论"}</button></div>
        </div>
      )}
      {!logged && <p className="muted">登录后可评论</p>}
    </div>
  );
}
