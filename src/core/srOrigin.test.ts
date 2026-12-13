import { describe, expect, it } from "vitest";
import { SR_MAX_WIDTH, srOriginVars } from "./srOrigin";

describe("srOriginVars：胶囊 → 搜索层的生长原点", () => {
  it("手机宽度（层宽 = 视口宽）：原点就是胶囊在屏幕上的中心", () => {
    const v = srOriginVars({ x: 20, y: 300, w: 60, h: 28 }, 390);
    expect(v["--sr-origin"]).toBe("50.0px 314.0px");
    expect(v["--sr-scale"]).toBe((60 / 390).toFixed(3));
  });

  it("宽屏（层有 max-width 860，居中）：原点要减掉左侧留白", () => {
    const v = srOriginVars({ x: 200, y: 400, w: 80, h: 30 }, 1200);
    // left = (1200-860)/2 = 170 → cx = 200+40-170 = 70
    expect(v["--sr-origin"]).toBe("70.0px 415.0px");
    // 80/860 = 0.093 < 0.12 下限 → 夹到 0.120（别把整页缩成一粒看不见的点）
    expect(v["--sr-scale"]).toBe("0.120");
  });

  it("胶囊比层还宽：缩放上限 1（不许放大）", () => {
    expect(srOriginVars({ x: 0, y: 0, w: 900, h: 40 }, 390)["--sr-scale"]).toBe("1.000");
  });

  it("视口宽异常（0 / 负数）时退化成 1px 层宽，不产出 NaN", () => {
    for (const vw of [0, -10]) {
      const v = srOriginVars({ x: 0, y: 0, w: 40, h: 20 }, vw);
      expect(v["--sr-scale"]).not.toContain("NaN");
      expect(v["--sr-origin"]).not.toContain("NaN");
    }
  });

  it("层宽上限与 CSS 的 max-width 同源（SR_MAX_WIDTH）", () => {
    const v = srOriginVars({ x: 0, y: 0, w: SR_MAX_WIDTH / 2, h: 20 }, 2000);
    expect(v["--sr-scale"]).toBe("0.500");
  });
});