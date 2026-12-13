import { client } from "../core/api";
import { API_PATHS } from "../core/endpoints";
import { sessionStore } from "../core/storage";
import type { LoginResult, MemberInfo, RegisterPayload, RegisterResult } from "../core/types";

export const authService = {
  async login(username: string, password: string, remember = false): Promise<MemberInfo> {
    // noAuth：登录必须不带本地旧 token，否则服务端只回现有会话、不签发新 jwttoken
    const data = await client.request<LoginResult>(API_PATHS.login, { username, password }, { method: "POST", noAuth: true });
    // 兼容官方不同时期的响应位置：顶层 jwttoken 或嵌套 data.jwttoken
    const nested = (data as unknown as { data?: { jwttoken?: string } }).data;
    const token = data.jwttoken || nested?.jwttoken;
    if (!token) {
      throw new Error("登录响应缺少 jwttoken（响应字段：" + Object.keys(data).join("、") + "）");
    }
    sessionStore.saveAuth(token, data as MemberInfo);
    client.clearAuthFailureReason(); // 新会话：陈年旧原因不能泄漏到下一次「登录失效」提示
    sessionStore.account = remember ? { username, password } : null;
    return data as MemberInfo;
  },

  /**
   * 官方注册第一步（对官方 2.1.15 前端 register 表单逐字段照抄）：
   *   - 入参只有 username / email / password / password_confirm / gender（性别取值 "Male" | "Female"）；
   *   - 两个勾选框（我已满18岁 / 同意条款）是官方前端本地拦截，不参与请求体；
   *   - 成功与否看响应里的 status（"ok"）与 msg，官方直接把 msg 当提示文案用；
   *   - ⚠️ 2.1.15 起 status=ok 只代表「验证码已寄出」，还要 confirmRegister() 才真正开通。
   */
  async register(p: RegisterPayload): Promise<RegisterResult> {
    return client.request<RegisterResult>(
      API_PATHS.register,
      { username: p.username, email: p.email, password: p.password, password_confirm: p.password_confirm, gender: p.gender },
      { method: "POST", noAuth: true, noRelogin: true }
    );
  },

  /**
   * 注册第二步：提交邮箱验证码。
   *
   * 官方 2.1.15 起注册流程变了：register 返回 status=ok 只代表「验证码已寄出」，
   * 必须再 POST confirm {username,numcode} 才真正开通；少了这一步，新账号登录会一直
   * 提示「无效的用户名和/或密码」（服务端不认未验证的账号）。
   */
  async confirmRegister(username: string, numcode: string): Promise<RegisterResult> {
    return client.request<RegisterResult>(
      API_PATHS.registerConfirm,
      { username, numcode },
      { method: "POST", noAuth: true, noRelogin: true }
    );
  },

  /** 重发注册验证码（同一端点 confirm，改传 username+password；官方前端 60 秒冷却） */
  async resendRegisterCode(username: string, password: string): Promise<RegisterResult> {
    return client.request<RegisterResult>(
      API_PATHS.registerConfirm,
      { username, password },
      { method: "POST", noAuth: true, noRelogin: true }
    );
  },

  /**
   * 忘记密码：官方 `POST forgot {email}`（给注册邮箱发重置邮件）。
   * 响应与 register 同构（读 status / msg），不签发 token。
   */
  async forgotPassword(email: string): Promise<RegisterResult> {
    return client.request<RegisterResult>(
      API_PATHS.forgot,
      { email },
      { method: "POST", noAuth: true, noRelogin: true }
    );
  },

  async logout(): Promise<void> {
    try {
      // noRelogin：过期会话点登出时先触发自动重登重放一遍纯属浪费
      await client.request(API_PATHS.logout, {}, { method: "POST", retries: 1, noRelogin: true });
    } finally {
      // 先递增世代号作废在途重登，再清登录态——顺序反了会被重登的落盘复活
      client.bumpAuthEpoch();
      sessionStore.clearAuth();
    }
  },

  async reloginFromStoredAccount(): Promise<MemberInfo | null> {
    const account = sessionStore.account;
    if (!account || !account.password) return null;
    return this.login(account.username, account.password, true);
  }
};
