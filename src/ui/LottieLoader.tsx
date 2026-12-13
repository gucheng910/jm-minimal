import { useEffect, useRef, useState } from "react";
import loaderData from "./loader-rings.json";
import { isLowFx } from "../core/lowfx";
import { prefersReducedMotion } from "../core/spring";

/**
 * Lottie 试点加载动画（展开光圈）：播放器动态引入（不进首包），低配/加载失败回落 CSS 转圈。
 * 试点范围只有一个挂载点（阅读器数据加载态）；观感与帧耗过关后再决定是否扩大到其它加载位。
 *
 * 「减少动态效果」必须在这里兜住：Lottie 是 JS/SVG 驱动的循环动画，CSS 的
 * `@media (prefers-reduced-motion: reduce) { * { animation-duration: .01ms } }` 压不住它
 * （见 index.css 那条全局规则），而它恰好是阅读器首屏唯一的持续动效 → 直接回落静态转圈。
 */
export default function LottieLoader({ size = 64 }: { size?: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (isLowFx() || prefersReducedMotion()) { setFailed(true); return; }
    let anim: { destroy: () => void } | null = null;
    let dead = false;
    void import("lottie-web")
      .then((mod) => {
        if (dead || !ref.current) return;
        try {
          anim = mod.default.loadAnimation({
            container: ref.current,
            renderer: "svg",
            loop: true,
            autoplay: true,
            animationData: loaderData,
          });
        } catch { setFailed(true); }
      })
      .catch(() => { if (!dead) setFailed(true); });
    return () => {
      dead = true;
      try { anim?.destroy(); } catch { /* ignore */ }
    };
  }, []);

  if (failed) return <span className="loading-spinner" aria-hidden="true" />;
  return <div ref={ref} className="lottie-loader" style={{ width: size, height: size }} aria-hidden="true" />;
}
