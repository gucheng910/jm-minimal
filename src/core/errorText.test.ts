// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { friendlyError } from "./errorText";

/**
 * 错误文案映射。这几条都对应真实踩过的现场（2026-10-22 用户"登录总显示网络连接失败"）：
 * 密码错的服务端文案必须**原样透出**，不能被误判成网络问题；真正的网络错误才给 DNS 建议。
 */
describe("friendlyError：错误文案映射", () => {
  it("业务错误：直接显示服务端文案，不保留 code 前缀", () => {
    expect(friendlyError("api error code=401：无效的用户名和/或密码!"))
      .toBe("无效的用户名和/或密码!");
  });

  it("业务错误（全角冒号 / 多行文案）也能取到", () => {
    expect(friendlyError("api error code=400: 请填写用户名")).toBe("请填写用户名");
  });

  it("调用方传的是 String(err)（带 `Error: ` 前缀）时同样取到服务端文案", () => {
    expect(friendlyError("Error: api error code=401：无效的用户名和/或密码!"))
      .toBe("无效的用户名和/或密码!");
  });

  it("★ 401 的英文码里含有 r/o/e，但绝不能被当成网络错误（正则曾是字符类 [network]）", () => {
    const out = friendlyError("api error code=401");
    expect(out).not.toContain("网络连接失败");
    expect(out).toBe("api error code=401");
  });

  it("真正的网络标记照样给 DNS 建议", () => {
    expect(friendlyError("[network] fetch failed")).toContain("网络连接失败");
    expect(friendlyError("[timeout] 请求超时")).toContain("网络连接失败");
    expect(friendlyError("TypeError: Failed to fetch")).toContain("网络连接失败");
    expect(friendlyError("Load failed")).toContain("网络连接失败");
  });

  it("其它错误原样返回；空串返回空串", () => {
    expect(friendlyError("解密失败")).toBe("解密失败");
    expect(friendlyError("")).toBe("");
  });
});
