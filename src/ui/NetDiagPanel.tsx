/**
 * 设置页「网络诊断」卡：把 core/net/metrics 的内存样本渲染成一屏可读数字。
 *
 * 为什么放这儿：真机「慢/连不上」时用户只能描述感受，我们这边要一轮轮问。
 * 这张卡把「当前线路、每条线的成功率与 p50/p90、hedge 次数、最慢请求、最近失败原因」
 * 直接摆出来，并提供一键复制文本 —— 用户粘过来就能定位，不用截图。
 *
 * 纯展示：只读 metrics 快照，不发起任何请求。展开时每 2 秒自刷新一次。
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { client } from "../core/api";
import { APP_VERSION, LOCAL_VERSION } from "../core/constants";
import { formatDiagText, summarizeNetMetrics, type DiagSummary } from "../core/net/diag";
import { netMetrics, snapshot } from "../core/net/metrics";
import { pushToast } from "./toast";

const MONO: CSSProperties = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
const ROW: CSSProperties = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline", ...MONO, fontSize: 12 };
const HINT: CSSProperties = { color: "var(--muted, #888)", fontSize: 11 };

function effectiveType(): string {
  try {
    const conn = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
    return String(conn?.effectiveType || "");
  } catch {
    return "";
  }
}

function pct(rate: number): string { return Math.round(rate * 100) + "%"; }

export default function NetDiagPanel() {
  const [open, setOpen] = useState(false);
  const [sum, setSum] = useState<DiagSummary | null>(null);

  const refresh = useCallback(() => { setSum(summarizeNetMetrics(snapshot())); }, []);

  // 展开时才统计（收起状态不占 CPU）；每 2 秒刷新，方便用户"一边慢一边看"
  useEffect(() => {
    if (!open) return;
    refresh();
    const t = window.setInterval(refresh, 2000);
    return () => window.clearInterval(t);
  }, [open, refresh]);

  async function copyDiag() {
    if (!sum) return;
    const text = formatDiagText(sum, {
      apiBase: client.apiBase,
      online: typeof navigator !== "undefined" ? navigator.onLine : true,
      effectiveType: effectiveType(),
      version: LOCAL_VERSION,
      protocol: APP_VERSION
    });
    try {
      await navigator.clipboard.writeText(text);
      pushToast("诊断信息已复制，可以直接粘贴给我们");
    } catch {
      pushToast("复制失败：当前内核不允许写剪贴板", "err");
    }
  }

  function resetMetrics() {
    netMetrics.reset();
    refresh();
    pushToast("已清空本次会话的网络样本");
  }

  return (
    <div className="card" id="net-diag-card">
      <div className="dns-header" onClick={() => setOpen((o) => !o)}>
        <h2 style={{ margin: 0 }}>网络诊断</h2>
        <span className="dns-arrow">{open ? "▾" : "▸"}</span>
      </div>
      <p className="muted dns-summary" onClick={() => setOpen((o) => !o)}>
        本机最近 200 次请求的线路 / 延迟 / 失败原因。慢或报错时展开，点「复制诊断」把文本发给我们。
      </p>

      {open && sum && (
        <div className="dns-body">
          <div className="dns-section">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <span style={MONO}>样本 {sum.total} 条 · 成功 {sum.success} / 失败 {sum.failure} · hedge {sum.hedge}</span>
              <span style={MONO}>avg {sum.avgMs}ms · p50 {sum.p50Ms}ms · p90 {sum.p90Ms}ms</span>
            </div>
            <div style={{ ...HINT, marginTop: 2 }}>
              当前线路：{String(client.apiBase || "").replace(/^https?:\/\//, "").replace(/\/$/, "") || "未初始化"}
              {typeof navigator !== "undefined" ? " · 网络 " + (navigator.onLine ? "在线" : "离线") : ""}
              {effectiveType() ? "/" + effectiveType() : ""}
            </div>
            {sum.byKind.length > 0 && (
              <div style={{ ...HINT, marginTop: 2 }}>
                按类型：{sum.byKind.map((k) => k.kind + " " + k.count + (k.failure ? "(失败" + k.failure + ")" : "")).join(" · ")}
              </div>
            )}
          </div>

          {sum.hosts.length > 0 && (
            <div className="dns-section">
              <h3>按线路</h3>
              {sum.hosts.slice(0, 8).map((h) => (
                <div key={h.host} style={{ ...ROW, marginBottom: 2 }}>
                  <span style={{ minWidth: 150 }}>{h.host}</span>
                  <span>{h.count} 次</span>
                  <span>ok {pct(h.okRate)}</span>
                  <span>avg {h.avgMs}ms</span>
                  <span>p50 {h.p50Ms}ms</span>
                  <span>p90 {h.p90Ms}ms</span>
                  {h.lastErr && <span style={{ color: "#c4201d" }} title={h.lastErr}>最近错误 {h.lastErr.slice(0, 40)}</span>}
                </div>
              ))}
            </div>
          )}

          {sum.slowest.length > 0 && (
            <div className="dns-section">
              <h3>最慢的请求</h3>
              {sum.slowest.map((m, i) => (
                <div key={i} style={ROW}>
                  <span>{Math.round(m.ms)}ms</span>
                  <span>{m.kind}</span>
                  <span>{m.host}</span>
                  {m.via === "hedge" && <span style={{ color: "#b26a00" }}>hedge</span>}
                </div>
              ))}
            </div>
          )}

          {sum.errors.length > 0 && (
            <div className="dns-section">
              <h3>最近的失败</h3>
              {sum.errors.map((m, i) => (
                <div key={i} style={{ ...ROW, marginBottom: 2 }}>
                  <span>{m.kind}</span>
                  <span style={{ minWidth: 130 }}>{m.host}</span>
                  <span style={{ color: "#c4201d" }}>{String(m.err || "").slice(0, 90)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" onClick={refresh}>刷新</button>
            <button type="button" onClick={() => void copyDiag()}>复制诊断</button>
            <button type="button" className="ghost" onClick={resetMetrics}>清空样本</button>
          </div>
        </div>
      )}
    </div>
  );
}
