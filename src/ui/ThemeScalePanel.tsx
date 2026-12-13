import { useEffect, useRef, useState } from "react";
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
import {
  APPEARANCE_PRESETS,
  BG_DIM_OPTIONS,
  FONT_STACK_OPTIONS,
  applyAppearance,
  countAppearanceModified,
  loadAppearance,
  presetById,
  resetAppearance,
  saveAppearance,
} from "../core/appearance";
import type { AppearanceConfig, BgSpec } from "../core/appearance";
import { normalizeHex } from "../core/palette";
import { compressBgImage, deleteBgImage, putBgImage } from "../core/bgImageStore";
import {
  applyProfile,
  deleteProfile,
  exportProfiles,
  importProfiles,
  listProfiles,
  renameProfile,
  saveProfile,
  type Profile,
} from "../core/profiles";
import { pushUndoSnapshot, undoCount, undoLast } from "../core/undo";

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
  pushUndoSnapshot();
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
  // —— 配色 / 背景 / 字体（appearance 层）与配置档案 ——
  const [appearance, setAppearance] = useState<AppearanceConfig>(() => loadAppearance());
  const [profiles, setProfiles] = useState<Profile[]>(() => listProfiles());
  const [profileName, setProfileName] = useState("");
  const [profIo, setProfIo] = useState(false);
  const [profIoText, setProfIoText] = useState("");
  const [undoN, setUndoN] = useState(() => undoCount());
  const [query, setQuery] = useState("");
  const [comparing, setComparing] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  function commitAppearance(next: AppearanceConfig) {
    pushUndoSnapshot();
    setUndoN(undoCount());
    saveAppearance(next);
    applyAppearance(next);
    setAppearance(next);
    emit("jm:appearance", true);
  }

  function setBg(which: "appBg" | "readerBg", patch: Partial<BgSpec>) {
    commitAppearance({ ...appearance, [which]: { ...appearance[which], ...patch } });
  }

  async function pickBgImage(which: "appBg" | "readerBg", file: File | null) {
    if (!file) return;
    try {
      const blob = await compressBgImage(file);
      const id = "bg" + Date.now().toString(36);
      await putBgImage(id, blob);
      const oldId = appearance[which].imageId;
      commitAppearance({ ...appearance, [which]: { kind: "image", color: appearance[which].color, imageId: id, dim: appearance[which].dim } });
      if (oldId && oldId !== id) void deleteBgImage(oldId).catch(() => undefined);
      pushToast("背景图片已应用", "ok");
    } catch (err) {
      // 尺寸超限等可读原因原样透出，别一律吞成"处理失败"
      const msg = err instanceof Error && err.message ? err.message : "图片处理失败，换一张试试";
      pushToast(msg, "err");
    }
  }

  function customColor(part: "bg" | "surface" | "accent", hex: string) {
    const n = normalizeHex(hex);
    if (!n) return;
    const preset = presetById(appearance.presetId);
    const cur = appearance.custom ?? (preset ? preset.light : { bg: "#f2f0e5", surface: "#fbf9f2", accent: "#100f0f" });
    commitAppearance({ ...appearance, presetId: "custom", custom: { ...cur, [part]: n } });
  }

  function doSaveProfile() {
    const p = saveProfile(profileName);
    if (!p) { pushToast("保存失败：本地存储不可用（空间已满或隐私模式）", "err"); return; }
    setProfileName("");
    setProfiles(listProfiles());
    pushToast("已保存档案：" + p.name, "ok");
  }

  function doApplyProfile(p: Profile) {
    if (!applyProfile(p.id)) { pushToast("应用失败：档案不存在", "err"); return; }
    pushToast("档案已应用，界面即将刷新…", "ok");
    window.setTimeout(() => window.location.reload(), 350);
  }

  async function copyProfilesOut() {
    try {
      await navigator.clipboard.writeText(exportProfiles());
      pushToast("档案备份已复制到剪贴板", "ok");
    } catch {
      pushToast("复制失败，请打开文本框全选复制", "err");
    }
  }

  function doImportProfiles() {
    const r = importProfiles(profIoText);
    if (!r.ok) { pushToast("导入失败：" + r.error, "err"); return; }
    setProfiles(listProfiles());
    setProfIo(false);
    setProfIoText("");
    pushToast("已导入 " + String(r.count) + " 个档案", "ok");
  }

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

  function randomizeAppearance() {
    const tp = THEME_PRESETS[Math.floor(Math.random() * THEME_PRESETS.length)];
    commit(applyThemePreset(tp));
    const ap = APPEARANCE_PRESETS[Math.floor(Math.random() * APPEARANCE_PRESETS.length)];
    commitAppearance({ ...loadAppearance(), presetId: ap.id });
    pushToast("已随机一套：刻度「" + tp.label + "」+ 配色「" + ap.label + "」", "ok");
  }

  function startCompare() {
    if (comparing) return;
    setComparing(true);
    applyThemeScale(resetThemeScale());
    applyAppearance(resetAppearance());
  }

  function endCompare() {
    if (!comparing) return;
    setComparing(false);
    applyThemeScale(loadThemeScale());
    applyAppearance(loadAppearance());
  }

  function doUndo() {
    if (!undoLast()) { pushToast("没有可撤销的修改了", "err"); return; }
    pushToast("已撤销上一步，界面即将刷新…", "ok");
    window.setTimeout(() => window.location.reload(), 350);
  }

  // 搜索过滤：按区块全文匹配打标（data-hit），显隐交给 CSS（.ts-panel[data-q] 只显示命中区块）
  useEffect(() => {
    const rootEl = panelRef.current;
    if (!rootEl) return;
    const q = query.trim().toLowerCase();
    rootEl.querySelectorAll<HTMLElement>(".ts-sec").forEach((sec) => {
      sec.dataset.hit = !q || (sec.textContent || "").toLowerCase().includes(q) ? "1" : "";
    });
  }, [query, appearance, profiles]);

  // 撤销钮可用状态跟随 commit（模块级 commit 不在组件内，靠 cfg 变化倒推刷新计数）
  useEffect(() => { setUndoN(undoCount()); }, [cfg]);

  return (
    <div className="ts-panel" ref={panelRef} data-q={query ? "1" : ""}>
      <input
        type="search"
        className="ts-search"
        placeholder="搜索外观设置（配色 / 背景 / 档案…）"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="搜索外观设置"
      />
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

      {/* ---------- 配色预设与自定义三色 ---------- */}
      <div className="ts-sec">
        <p className="ts-sec-h">
          <b>配色</b>
          {countAppearanceModified(appearance) > 0 && <i className="dl-dot" title="有项被改过" aria-label="有项被改过" />}
        </p>
        <p className="ts-hint">整套换色（亮/暗各一套）；不对味时下面三色可自己调，系统保证文字始终可读。</p>
        <div className="tags ts-presets">
          {APPEARANCE_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={"chip" + (appearance.presetId === p.id ? " active" : "")}
              aria-pressed={appearance.presetId === p.id}
              title={p.hint}
              onClick={() => commitAppearance({ ...appearance, presetId: p.id })}
            >{p.label}</button>
          ))}
          <button
            type="button"
            className={"chip" + (appearance.presetId === "custom" ? " active" : "")}
            aria-pressed={appearance.presetId === "custom"}
            title="用下面三个颜色派生全套（暗色由亮色种子自动生成）"
            onClick={() => commitAppearance({
              ...appearance,
              presetId: "custom",
              custom: appearance.custom ?? presetById(appearance.presetId)?.light ?? { bg: "#f2f0e5", surface: "#fbf9f2", accent: "#100f0f" },
            })}
          >自定义</button>
        </div>
        <div className="ts-colors">
          {([["bg", "底色"], ["surface", "表面"], ["accent", "强调色"]] as const).map(([part, label]) => (
            <label key={part} className="ts-color">
              <input
                type="color"
                value={normalizeHex(appearance.custom?.[part] ?? presetById(appearance.presetId)?.light[part] ?? "#f2f0e5") ?? "#f2f0e5"}
                onChange={(e) => customColor(part, e.target.value)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>

      {/* ---------- 字体 ---------- */}
      <div className="ts-sec">
        <p className="ts-sec-h"><b>字体</b></p>
        <div className="seg-choice" role="group" aria-label="字体">
          {FONT_STACK_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              className={appearance.fontStack === o.value ? "on" : ""}
              aria-pressed={appearance.fontStack === o.value}
              title={o.hint}
              onClick={() => commitAppearance({ ...appearance, fontStack: o.value })}
            >{o.label}</button>
          ))}
        </div>
      </div>

      {/* ---------- 背景（应用 / 阅读器） ---------- */}
      {([["appBg", "应用背景"], ["readerBg", "阅读器背景"]] as const).map(([which, label]) => {
        const spec = appearance[which];
        return (
          <div className="ts-sec" key={which}>
            <p className="ts-sec-h">
              <b>{label}</b>
              {spec.kind !== "none" && <i className="dl-dot" title="已改" aria-label="已改" />}
            </p>
            <div className="seg-choice" role="group" aria-label={label}>
              {([["none", "跟随配色"], ["color", "纯色"], ["image", "图片"]] as const).map(([kind, kl]) => (
                <button
                  key={kind}
                  type="button"
                  className={spec.kind === kind ? "on" : ""}
                  aria-pressed={spec.kind === kind}
                  onClick={() => setBg(which, { kind })}
                >{kl}</button>
              ))}
            </div>
            {spec.kind === "color" && (
              <label className="ts-color">
                <input type="color" value={normalizeHex(spec.color) ?? "#f2f0e5"} onChange={(e) => setBg(which, { color: e.target.value })} />
                <span>底色</span>
              </label>
            )}
            {spec.kind === "image" && (
              <div className="ts-bgimg">
                <label className="btn soft sm">
                  {spec.imageId ? "更换图片" : "选择图片"}
                  <input
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(e) => { void pickBgImage(which, e.target.files?.[0] ?? null); e.target.value = ""; }}
                  />
                </label>
                {spec.imageId && (
                  <>
                    <div className="seg-choice" role="group" aria-label={label + "蒙版深浅"}>
                      {BG_DIM_OPTIONS.map((o) => (
                        <button
                          key={String(o.value)}
                          type="button"
                          className={Math.abs(spec.dim - o.value) < 0.01 ? "on" : ""}
                          aria-pressed={Math.abs(spec.dim - o.value) < 0.01}
                          onClick={() => setBg(which, { dim: o.value })}
                        >{o.label}</button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        const old = spec.imageId;
                        setBg(which, { kind: "none", imageId: null });
                        if (old) void deleteBgImage(old).catch(() => undefined);
                      }}
                    >清除图片</button>
                  </>
                )}
                <p className="ts-hint">图片会自动缩到长边 1080 存本机；蒙版越深文字越清楚。低配机不启用图片背景。</p>
              </div>
            )}
          </div>
        );
      })}

      {/* ---------- 配置档案 ---------- */}
      <div className="ts-sec">
        <p className="ts-sec-h"><b>配置档案</b></p>
        <p className="ts-hint">
          把当前整套外观存成命名档案；切换时整页刷新生效。背景图片本体不随档案走（只存引用，换设备需重选）。
        </p>
        <div className="ts-io">
          <input
            type="text"
            className="ts-profile-name"
            placeholder="档案名称，如：夜间护眼版"
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
            aria-label="档案名称"
          />
          <button type="button" className="btn soft sm" onClick={() => doSaveProfile()}>保存当前为档案</button>
        </div>
        {profiles.length === 0 && <p className="ts-hint">还没有档案。</p>}
        {profiles.map((p) => (
          <div className="ts-profile-row" key={p.id}>
            <span className="ts-profile-name2">{p.name}</span>
            <span className="ts-profile-date">{new Date(p.at).toLocaleDateString()}</span>
            <button type="button" className="btn soft sm" onClick={() => doApplyProfile(p)}>应用</button>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={"重命名 " + p.name}
              onClick={() => {
                const n = window.prompt("档案名称", p.name);
                if (n) { renameProfile(p.id, n); setProfiles(listProfiles()); }
              }}
            >重命名</button>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={"删除 " + p.name}
              onClick={() => { deleteProfile(p.id); setProfiles(listProfiles()); }}
            >删除</button>
          </div>
        ))}
        <div className="ts-io">
          <button
            type="button"
            className="btn soft sm"
            onClick={() => { setProfIo(!profIo); if (!profIo) setProfIoText(exportProfiles()); }}
          >导出全部档案</button>
          <button
            type="button"
            className="btn soft sm"
            onClick={() => { setProfIo(!profIo); setProfIoText(""); }}
          >导入档案</button>
        </div>
        {profIo && (
          <div className="ts-io-body">
            <textarea
              value={profIoText}
              rows={5}
              placeholder="档案备份 JSON"
              aria-label="档案备份内容"
              onChange={(e) => setProfIoText(e.target.value)}
            />
            <div className="ts-io">
              <button type="button" className="btn sm" onClick={() => { void copyProfilesOut(); }}>复制</button>
              <button type="button" className="btn sm" disabled={!profIoText.trim()} onClick={() => doImportProfiles()}>导入</button>
              <button type="button" className="btn ghost sm" onClick={() => { setProfIo(false); setProfIoText(""); }}>收起</button>
            </div>
          </div>
        )}
      </div>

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
      <div className="ts-io">
        <button type="button" className="btn soft sm" onClick={() => randomizeAppearance()}>随机一套</button>
        <button
          type="button"
          className="btn soft sm"
          disabled={undoN === 0}
          onClick={() => doUndo()}
        >撤销一步</button>
        <button
          type="button"
          className="btn soft sm"
          aria-pressed={comparing}
          title="按住临时看默认原版，松开恢复你的设置"
          onPointerDown={() => startCompare()}
          onPointerUp={() => endCompare()}
          onPointerLeave={() => endCompare()}
          onPointerCancel={() => endCompare()}
        >按住对比原版</button>
      </div>
      {isThemeScaleModified(cfg) && (
        <button type="button" className="btn ghost sm ts-allreset" onClick={() => commit(resetThemeScale())}>
          恢复全部默认
        </button>
      )}
    </div>
  );
}
