import { useState } from "react";
import { emit } from "../core/bus";
import { pushToast } from "./toast";
import Collapse from "./Collapse";
import { useThemeScale } from "../hooks/useThemeScale";
import {
  ACCENT_OPTIONS,
  DENSITY_OPTIONS,
  FONT_OPTIONS,
  RADIUS_OPTIONS,
  THEME_PRESETS,
  applyThemePreset,
  applyThemeScale,
  countThemeScaleModified,
  exportThemeBundle,
  importThemeBundle,
  isThemeScaleKeyDefault,
  isThemeScaleModified,
  loadThemeScale,
  matchThemePreset,
  resetThemeScale,
  resetThemeScaleKey,
  saveThemeScale,
  setThemeScale
} from "../core/themeScale";
import type { ThemeScaleConfig, ThemeScaleKey } from "../core/themeScale";

/**
 * 设置页「全局外观」面板：圆角 / 字号 / 疏密 / 强调色 四个刻度 + 成套预设 + 备份导入导出。
 *
 * 与「自定义 UI」的关系（这一层最容易误解，所以写在这里）：
 *   · 自定义 UI 管的是**某一个页面/区块**的结构与观感（详情页封面多大、列表几列）；
 *   · 这一层管的是**全局基准**（整个界面的字号、圆角、页边留白、强调色）。
 *   两者正交：全局字号放大后，详情页那根「标题字号」滑块仍然是在放大后的基准上再放大
 *   （CSS 变量天然相乘，不需要任何联动代码）。
 *
 * 两条从 `PageStyleSheet` 继承下来的交互：单项复位 ↺（只在被改过时画）与「改过」圆点。
 * ⚠️ 回调一律包箭头函数再交给 onClick —— 直接传函数引用会把 React 的事件对象当参数塞进去。
 */

/** 四个刻度轴：一个表驱动出四组控件（比手写四段 JSX 少 100 行，且新增一轴只加一行） */
const AXES: ReadonlyArray<{
  key: ThemeScaleKey;
  label: string;
  options: ReadonlyArray<{ value: string; label: string; hint: string }>;
}> = [
  { key: "radius", label: "圆角", options: RADIUS_OPTIONS },
  { key: "fontSize", label: "字号", options: FONT_OPTIONS },
  { key: "density", label: "留白", options: DENSITY_OPTIONS },
  { key: "accent", label: "强调色", options: ACCENT_OPTIONS }
];

/** 改一档 = 落盘 + 挂属性 + 广播。三步缺一：不落盘重启就丢、不挂属性当场不生效、不广播开关不重画。 */
function commit(next: ThemeScaleConfig) {
  saveThemeScale(next);
  applyThemeScale(next);
  emit("jm:themeScale");
}

/**
 * 设置页里那一行（`.grow` + 折叠面板）。
 *
 * 为什么做成"外面一行、点开才展开"而不是直接平铺 5 组控件：设置页本来就长，
 * 平铺会在「自定义 UI」下面立刻加进 ~500px，把所有账号/网络项都推走。
 * 折叠行的 `.v` 是唯一的常驻信号（默认 / 已改 N 项），一眼能看出有没有配过。
 */
export function ThemeScaleEntry() {
  const cfg = useThemeScale();
  const [open, setOpen] = useState(false);
  const n = countThemeScaleModified(cfg);
  return (
    <div className="group">
      <button className="grow" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span>全局外观</span>
        <span className="v">{n === 0 ? "默认" : "已改 " + n + " 项"}</span>
        <span className={"chev chev-toggle" + (open ? " open" : "")}>›</span>
      </button>
      <Collapse open={open}>
        <div className="grow-body">
          <ThemeScalePanel />
        </div>
      </Collapse>
    </div>
  );
}

export default function ThemeScalePanel() {
  const cfg = useThemeScale();
  const presetId = matchThemePreset(cfg);
  /** "" = 收起；"export" = 显示只读备份；"import" = 显示可编辑输入框 */
  const [io, setIo] = useState<"" | "export" | "import">("");
  const [ioText, setIoText] = useState("");

  async function copyOut() {
    const text = ioText || exportThemeBundle();
    try {
      await navigator.clipboard.writeText(text);
      pushToast("外观备份已复制到剪贴板", "ok");
    } catch {
      // 老内核 / 非安全上下文（http）没有 clipboard API —— 退回「手动全选复制」
      pushToast("复制失败，请长按下面的文本框全选复制", "err");
    }
  }

  function doImport() {
    const r = importThemeBundle(ioText);
    if (!r.ok) {
      pushToast("导入失败：" + r.detail, "err");
      return;
    }
    // 六层外观各自广播一次，已经打开的页面才会立刻重画（导入写的是 localStorage，不会自己触发渲染）
    applyThemeScale(loadThemeScale());
    emit("jm:themeScale");
    emit("jm:theme");
    emit("jm:detailLayout");
    emit("jm:detailStyle");
    emit("jm:listLayout");
    emit("jm:chromeLayout");
    emit("jm:readerStyle");
    setIo("");
    setIoText("");
    pushToast("外观已恢复（" + r.detail + "）", "ok");
  }

  return (
    <div className="ts-panel">
      {/* ---------- 成套预设：先给"我不知道该调哪个"的人一条捷径 ---------- */}
      <div className="ts-sec">
        <p className="ts-sec-h">
          <b>成套预设</b>
          {presetId && <span className="ts-match">已套用</span>}
        </p>
        <p className="ts-hint">一键改四项；套用之后仍可逐项微调，微调完就不再属于任何预设。</p>
        <div className="tags ts-presets">
          {THEME_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={"chip" + (presetId === p.id ? " active" : "")}
              aria-pressed={presetId === p.id}
              title={p.hint}
              onClick={() => commit(applyThemePreset(p))}
            >{p.label}</button>
          ))}
        </div>
      </div>

      {/* ---------- 四个刻度 ---------- */}
      {AXES.map((axis) => {
        const isDefault = isThemeScaleKeyDefault(cfg, axis.key);
        const current = cfg[axis.key];
        const changed = axis.options.find((o) => o.value === current);
        return (
          <div className="ts-sec" data-axis={axis.key} key={axis.key}>
            <p className="ts-sec-h">
              <b>{axis.label}</b>
              {!isDefault && (
                <button
                  type="button" className="ts-reset"
                  aria-label={"恢复默认：" + axis.label}
                  title="恢复这一项的默认值"
                  onClick={() => commit(resetThemeScaleKey(cfg, axis.key))}
                >↺</button>
              )}
            </p>
            <p className="ts-hint">{changed ? changed.hint : ""}</p>
            <div className="seg-choice" role="group" aria-label={axis.label}>
              {axis.options.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className={current === o.value ? "on" : ""}
                  aria-pressed={current === o.value}
                  onClick={() => commit(setThemeScale(cfg, axis.key, o.value as never))}
                >{o.label}</button>
              ))}
            </div>
          </div>
        );
      })}

      {/* ---------- 备份 / 恢复 ---------- */}
      <div className="ts-sec">
        <p className="ts-sec-h"><b>备份与恢复</b></p>
        <p className="ts-hint">
          只包含「外观」：主题、四个页面的编排、阅读器、本面板。收藏、足迹、账号与线路配置不在里面 ——
          发给别人不会带走你的阅读记录。
        </p>
        <div className="ts-io">
          <button
            type="button" className="btn soft sm"
            onClick={() => { setIo(io === "export" ? "" : "export"); setIoText(io === "export" ? "" : exportThemeBundle()); }}
          >导出</button>
          <button
            type="button" className="btn soft sm"
            onClick={() => { setIo(io === "import" ? "" : "import"); setIoText(""); }}
          >导入</button>
        </div>
        {io === "export" && (
          <div className="ts-io-body">
            <textarea readOnly value={ioText} rows={5} aria-label="外观备份内容" />
            <div className="ts-io">
              <button type="button" className="btn sm" onClick={() => { void copyOut(); }}>复制</button>
              <button type="button" className="btn ghost sm" onClick={() => { setIo(""); setIoText(""); }}>收起</button>
            </div>
          </div>
        )}
        {io === "import" && (
          <div className="ts-io-body">
            <textarea
              value={ioText}
              rows={5}
              placeholder="把备份 JSON 粘贴到这里"
              aria-label="粘贴外观备份"
              onChange={(e) => setIoText(e.target.value)}
            />
            <div className="ts-io">
              <button type="button" className="btn sm" disabled={!ioText.trim()} onClick={doImport}>恢复外观</button>
              <button type="button" className="btn ghost sm" onClick={() => { setIo(""); setIoText(""); }}>取消</button>
            </div>
          </div>
        )}
      </div>

      {/* 面板底下这一行是"当前有没有改过"的总账，与设置页那一行的 .v 同源（isThemeScaleModified） */}
      {isThemeScaleModified(cfg) && (
        <button type="button" className="btn ghost sm ts-allreset" onClick={() => commit(resetThemeScale())}>
          恢复全部默认
        </button>
      )}
    </div>
  );
}
