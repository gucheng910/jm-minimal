// @vitest-environment jsdom
/**
 * 会话失效（authStale）的契约：
 *   · 鉴权请求 401 且**没有可续期的账号** → 标记失效并广播一次（设置页据此摆登录框）；
 *   · 同一串并发 401 只广播一次，不刷屏；
 *   · 重新登录成功（saveAuth）或某次鉴权请求走通 → 标记自动清除。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { client } from "./api";
import { sessionStore } from "./storage";
import { on } from "./bus";

const realFetch = globalThis.fetch;
let calls: string[] = [];

function stubEnvelope(code: number) {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(init?.method || "GET"));
    return new Response(JSON.stringify({ code, msg: code === 200 ? "" : "unauthorized" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
}

beforeEach(() => {
  calls = [];
  localStorage.clear();
  sessionStore.token = "";
  sessionStore.memberInfo = null;
  sessionStore.authExpiry = 0;
  sessionStore.account = null;
  sessionStore.clearAuthStale();
  client.bumpAuthEpoch();
  client.selectLine("probe.example.com");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  sessionStore.clearAuth();
});

describe("authStale：会话失效的可见化", () => {
  it("401 且没有记住账号 → 标记失效并广播一次（并发 401 不重复）", async () => {
    sessionStore.token = "tok";
    const seen = vi.fn();
    const off = on("jm:authExpired", seen);
    stubEnvelope(401);
    await client.request("favorite", {}).catch(() => null);
    expect(sessionStore.authStale).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    await client.request("favorite", {}).catch(() => null);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
  });

  it("重新登录成功（saveAuth）会清掉失效标记", () => {
    sessionStore.token = "tok";
    sessionStore.markAuthStale();
    expect(sessionStore.authStale).toBe(true);
    sessionStore.saveAuth("tok2", { uid: 1, username: "tester" });
    expect(sessionStore.authStale).toBe(false);
  });

  it("某次鉴权请求走通 → 之前的失效判定作废（线路假 401 的自愈）", async () => {
    sessionStore.token = "tok";
    sessionStore.markAuthStale();
    stubEnvelope(200);
    await client.request("latest", {});
    expect(sessionStore.authStale).toBe(false);
  });

  it("★ 自动续期被「账号未验证」拒绝：广播带服务端原因，且不清记住的账号", async () => {
    sessionStore.saveAuth("tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "pw" };
    const seen = vi.fn();
    const off = on("jm:authExpired", seen);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ code: 401, errorMsg: "此帳號尚未完成信箱驗證" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: 401, msg: "unauthorized" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await client.request("favorite", {}).catch(() => null);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(String(seen.mock.calls[0][0]?.reason || "")).toContain("信箱驗證");
    expect(sessionStore.account).not.toBeNull(); // 账号没被误清：用户补验证后还能继续用
    off();
  });

  it("自动续期被「密码错」拒绝：清掉记住的账号，原因写明密码失效", async () => {
    sessionStore.saveAuth("tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "old" };
    const seen = vi.fn();
    const off = on("jm:authExpired", seen);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ code: 401, errorMsg: "无效的用户名和/或密码!" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: 401 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await client.request("favorite", {}).catch(() => null);
    // 只清密码、保留用户名：登录框要预填，且空密码不会再被拿去自动重试
    expect(sessionStore.account).toEqual({ username: "tester", password: "" });
    expect(String(seen.mock.calls[0][0]?.reason || "")).toContain("密码已失效");
    off();
  });

  it("「账号被锁定」不算密码错：保留账号与密码，只退避重试", async () => {
    sessionStore.saveAuth("tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "pw" };
    const seen = vi.fn();
    const off = on("jm:authExpired", seen);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/login")) {
        return new Response(JSON.stringify({ code: 401, errorMsg: "此帳號已被鎖定，請 5 分鐘後再試" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: 401 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await client.request("favorite", {}).catch(() => null);
    expect(sessionStore.account).toEqual({ username: "tester", password: "pw" }); // 密码没被误清
    expect(String(seen.mock.calls[0][0]?.reason || "")).toContain("鎖定");
    off();
  });
});

describe("空体 403 的自愈：先换票，再决定降级", () => {
  it("★ 有记住账号时先静默换票，成功就带新票重发（不再直接判死）", async () => {
    sessionStore.saveAuth("old-tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "pw" };
    let loginCalls = 0;
    const authSeen: boolean[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/login")) {
        loginCalls += 1;
        return new Response(JSON.stringify({ code: 200, data: { jwttoken: "new-tok", uid: 1 } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const headers = (init?.headers || {}) as Record<string, string>;
      authSeen.push(Boolean(headers.Authorization || headers.authorization));
      if (loginCalls === 0) return new Response("", { status: 403 });
      return new Response(JSON.stringify({ code: 200, data: { ok: true } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const res = await client.request("latest", {});
    expect(res).toEqual({ ok: true });
    expect(loginCalls).toBe(1);
    expect(authSeen).toEqual([true, true]); // 先带旧票、换票后带新票
    expect(sessionStore.authStale).toBe(false);
    expect(sessionStore.token).toBe("new-tok");
  });

  it("换票也被拒：降级游客重发，广播原因，账号保留", async () => {
    sessionStore.saveAuth("old-tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "pw" };
    const seen = vi.fn();
    const off = on("jm:authExpired", seen);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ code: 401, errorMsg: "此帳號尚未完成信箱驗證" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const headers = (init?.headers || {}) as Record<string, string>;
      if (headers.Authorization || headers.authorization) return new Response("", { status: 403 });
      return new Response(JSON.stringify({ code: 200, data: { ok: true } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const res = await client.request("latest", {});
    expect(res).toEqual({ ok: true });
    expect(sessionStore.authStale).toBe(true);
    expect(String(seen.mock.calls[0][0]?.reason || "")).toContain("信箱驗證");
    expect(sessionStore.account).not.toBeNull();
    off();
  });

  it("refreshSession：服务端明确拒绝才判死（网络问题不踢下线）", async () => {
    sessionStore.saveAuth("tok", { uid: 1, username: "tester" });
    sessionStore.account = { username: "tester", password: "pw" };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/login")) {
        return new Response(JSON.stringify({ code: 401, errorMsg: "无效的用户名和/或密码!" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: 200, data: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    expect(await client.refreshSession()).toBe(false);
    expect(sessionStore.authStale).toBe(true);
  });
});
