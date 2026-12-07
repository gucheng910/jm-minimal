import { afterEach, describe, expect, it, vi } from "vitest";
import { measureImageByRange, pickBestLine, pickFastestSource, type SpeedSample } from "./speed";

const s = (tag: string, ms: number, ok = true): SpeedSample => ({ label: tag, url: "https://h" + tag + "/x.jpg", ms, ok, tag });

describe("pickFastestSource", () => {
  it("官方源里挑最快的可用源（不依赖入参顺序）", () => {
    const samples = [s("1", 900), s("2", 120), s("0", 300), s("3", 450)];
    expect(pickFastestSource(samples)?.tag).toBe("2");
  });

  it("express（tag=0）更快也不用它：官方源可用就优先官方（正文图只有官方给）", () => {
    const samples = [s("0", 40), s("1", 800), s("2", 500)];
    expect(pickFastestSource(samples)?.tag).toBe("2");
  });

  it("官方源全不可用才回落到 express", () => {
    const samples = [s("1", 90, false), s("2", 80, false), s("0", 640, true)];
    expect(pickFastestSource(samples)?.tag).toBe("0");
  });

  it("测速失败的样本再快也不算数", () => {
    const samples = [s("1", 10, false), s("2", 700, true)];
    expect(pickFastestSource(samples)?.tag).toBe("2");
  });

  it("全部失败返回 null（调用方据此不切源并提示）", () => {
    expect(pickFastestSource([s("0", 10, false), s("1", 20, false)])).toBeNull();
    expect(pickFastestSource([])).toBeNull();
  });

  it("没有 tag 的样本不会和 express 混淆", () => {
    const samples: SpeedSample[] = [{ label: "a", url: "u", ms: 50, ok: true }, s("0", 20)];
    expect(pickFastestSource(samples)?.label).toBe("a");
  });
});

describe("pickBestLine：官方 cn 声明线路优先于纯延迟", () => {
  const cs = (tag: string, ms: number, cn = true): SpeedSample => ({ ...s(tag, ms), cn });

  it("cn 线路即使更慢也胜过更快的非 cn 线路", () => {
    const samples = [s("fast.test", 120), cs("cn.test", 800)];
    expect(pickBestLine(samples)?.tag).toBe("cn.test");
  });

  it("多条 cn 时在 cn 池里挑最快的", () => {
    const samples = [s("fast.test", 60), cs("cn1.test", 500), cs("cn2.test", 300)];
    expect(pickBestLine(samples)?.tag).toBe("cn2.test");
  });

  it("没有 cn 声明（非大陆网络）时退化为纯延迟选", () => {
    const samples = [s("a.test", 400), s("b.test", 150)];
    expect(pickBestLine(samples)?.tag).toBe("b.test");
  });

  it("cn 线路本身不可用时不硬选它", () => {
    const samples = [{ ...cs("cn.test", 10), ok: false }, s("b.test", 300)];
    expect(pickBestLine(samples)?.tag).toBe("b.test");
  });

  it("全部失败返回 null", () => {
    expect(pickBestLine([s("a.test", 10, false)])).toBeNull();
    expect(pickBestLine([])).toBeNull();
  });
});

describe("measureImageByRange：Range 探针只验首字节魔数", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const HTML = new TextEncoder().encode("<html>denied</html>");

  it("206 且首字节是 JPEG 魔数 → ok（几百字节就结案，不必整图下回来）", async () => {
    vi.stubGlobal("fetch", async () => new Response(JPEG, { status: 206 }));
    const r = await measureImageByRange("1", "https://img.test/x.jpg", 1000, "1");
    expect(r?.ok).toBe(true);
    expect(r?.tag).toBe("1");
  });

  it("206 但内容是 HTML（风控页冒充）→ ok:false", async () => {
    vi.stubGlobal("fetch", async () => new Response(HTML, { status: 206 }));
    const r = await measureImageByRange("1", "https://img.test/x.jpg", 1000, "1");
    expect(r?.ok).toBe(false);
  });

  it("HTTP 403 是判过的失败 → ok:false（不回落 <img>）", async () => {
    vi.stubGlobal("fetch", async () => new Response(JPEG, { status: 403 }));
    const r = await measureImageByRange("1", "https://img.test/x.jpg", 1000, "1");
    expect(r?.ok).toBe(false);
  });

  it("fetch 类型错误（多半无 CORS 头）→ 返回 null 交回落 <img> 全量测", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
    await expect(measureImageByRange("1", "https://img.test/x.jpg", 1000, "1")).resolves.toBeNull();
  });
});
