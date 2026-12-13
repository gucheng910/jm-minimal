// @vitest-environment jsdom
/**
 * 注册邮箱验证（官方 2.1.15 新增流程）的客户端调用契约：
 *   · 验证 = POST confirm {username,numcode}
 *   · 重发 = POST confirm {username,password}
 * 两者都必须 noAuth（注册/登录类接口不带旧 token），且不触发自动重登（noRelogin），
 * 否则重发验证码会被 401 续期逻辑拦一道、还可能拿旧 token 去撞服务端。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../core/api", () => ({ client: { request } }));

import { authService } from "./auth";
import { API_PATHS } from "../core/endpoints";

beforeEach(() => {
  request.mockReset();
  request.mockResolvedValue({ status: "ok", msg: "驗證成功" });
});

describe("注册邮箱验证码（官方 2.1.15）", () => {
  it("confirmRegister：POST confirm，入参 username + numcode，noAuth/noRelogin", async () => {
    await authService.confirmRegister("alice", "123456");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      API_PATHS.registerConfirm,
      { username: "alice", numcode: "123456" },
      expect.objectContaining({ method: "POST", noAuth: true, noRelogin: true })
    );
  });

  it("resendRegisterCode：同一端点，改传 username + password", async () => {
    await authService.resendRegisterCode("alice", "s3cret");
    expect(request).toHaveBeenCalledWith(
      API_PATHS.registerConfirm,
      { username: "alice", password: "s3cret" },
      expect.objectContaining({ method: "POST", noAuth: true, noRelogin: true })
    );
  });

  it("端点常量与官方 apiPaths 一致（confirm）", () => {
    expect(API_PATHS.registerConfirm).toBe("confirm");
  });

  it("forgotPassword：POST forgot，入参 email，noAuth/noRelogin", async () => {
    await authService.forgotPassword("a@b.c");
    expect(request).toHaveBeenCalledWith(
      API_PATHS.forgot,
      { email: "a@b.c" },
      expect.objectContaining({ method: "POST", noAuth: true, noRelogin: true })
    );
  });
});
