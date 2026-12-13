// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { friendlyError, loginFailureHint } from "./errorText";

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

  it("403 空体（原始技术串）→ 人话提示，不把 parse failed 丢给用户", () => {
    const out = friendlyError("api parse failed: host=www.cdngwc.net status=403 body=(empty)");
    expect(out).toContain("403");
    expect(out).not.toContain("api parse failed");
  });

  it("其它错误原样返回；空串返回空串", () => {
    expect(friendlyError("解密失败")).toBe("解密失败");
    expect(friendlyError("")).toBe("");
  });
});

/**
 * 2026-12-13 真机：用户以为「登不上 = 接口变了」，实际是服务端 401 拒绝凭据。
 * 这条提示只在**确实指向凭据**时出现，网络/维护/限流不能被误导成「密码错」。
 */
describe("loginFailureHint：登录被拒时的补充说明", () => {
  it("服务端说用户名/密码无效 → 说明不是网络问题，并给出核对办法", () => {
    const h = loginFailureHint("api error code=401：无效的用户名和/或密码!");
    expect(h).toContain("不是网络问题");
    expect(h).toContain("18comic.vip");
  });

  it("网络错误 / 普通业务错误 / 空串 → 不给这条提示（避免误伤）", () => {
    expect(loginFailureHint("[network] fetch failed")).toBe("");
    expect(loginFailureHint("[timeout] 请求超时")).toBe("");
    expect(loginFailureHint("api error code=500：系統錯誤")).toBe("");
    expect(loginFailureHint("")).toBe("");
  });

  it("★ 该账号还需要验证 → 指向「去填邮箱验证码」，不是「密码错」", () => {
    expect(loginFailureHint("api error code=401：此帳號尚未完成信箱驗證")).toContain("邮箱验证");
    expect(loginFailureHint("请先验证邮箱后再登录")).toContain("去填邮箱验证码");
  });

  it("「人机验证 / 验证码」不能被误判成邮箱验证（否则会让用户去找一个不存在的验证码）", () => {
    expect(loginFailureHint("请先完成人机验证")).toBe("");
    expect(loginFailureHint("验证码错误")).toBe("");
  });

  it("限流 / 封禁 / 维护 各有各的说法（不能一律当密码错）", () => {
    expect(loginFailureHint("操作太频繁，请稍后再试")).toContain("频繁");
    expect(loginFailureHint("此帐号已被封禁")).toContain("限制");
    expect(loginFailureHint("系统维护中，请稍后")).toContain("维护");
  });
});
