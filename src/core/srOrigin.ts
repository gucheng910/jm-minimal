/**
 * 标签胶囊 → 搜索层「生长」的几何换算（纯函数，单测钉住）。
 *
 * 搜索层是 `position: fixed; inset: 0; max-width: 860px; margin: 0 auto`，所以：
 *  · 层宽 = min(视口宽, 860)，层在视口里水平居中（left = (vw − 层宽) / 2）；
 *  · 层的 border box 就是整屏，缩放原点要用**层坐标**（相对层左上角）。
 * 关闭位的变换 = `scale(胶囊宽 / 层宽)` + 原点落在胶囊中心 → 视觉上整页缩成一颗胶囊，
 * 展开时再从胶囊长成全屏。返回时同一组值反向收缩（transition 可被打断，见 SearchResultPage）。
 */
export const SR_MAX_WIDTH = 860;

export interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SrOriginVars {
  "--sr-origin": string;
  "--sr-scale": string;
}

export function srOriginVars(rect: ScreenRect, vw: number): SrOriginVars {
  const viewport = Math.max(1, Math.round(vw) || 1);
  const width = Math.min(viewport, SR_MAX_WIDTH);
  const left = Math.max(0, (viewport - width) / 2);
  const cx = rect.x + rect.w / 2 - left;
  const cy = rect.y + rect.h / 2;
  // 起始缩放按宽度比；下限 0.12 防止 0 宽（不该出现）把元素缩没，上限 1 防止胶囊比层还宽时被放大
  const scale = Math.max(0.12, Math.min(1, rect.w / width));
  return {
    "--sr-origin": cx.toFixed(1) + "px " + cy.toFixed(1) + "px",
    "--sr-scale": scale.toFixed(3),
  };
}