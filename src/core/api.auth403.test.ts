// @vitest-environment jsdom
/**
 * 会话被服务端拒绝时的自愈（2026-12-13 真机事故回归）：
 * jm 对失效 Bearer 回 **403 空体**，旧实现只把信封 401 当会话失效，于是旧 token 一直带着，
 * 连公开接口（推荐/设置）都被拒 → App 进来就「网络连接失败」且永不自愈。
 * 这里钉住：403 → 清本地会话 → 用游客身份重发一次（公开接口照常可用）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client } from './api';
import { sessionStore } from './storage';
import type { MemberInfo } from './types';

const realFetch = globalThis.fetch;

interface HostConfigLike { Setting: unknown[]; Server: unknown[]; jm3_Server: [string, string][] }
interface RegistryLike { seed(hosts: string[], kind: string): void; reset(kind?: string): void }

function registry(): RegistryLike {
  return (client as unknown as { registry: RegistryLike }).registry;
}

beforeEach(() => {
  (client as unknown as { hostConfig: HostConfigLike | null }).hostConfig = {
    Setting: [], Server: [], jm3_Server: [['one.test', '線路1']]
  };
  registry().seed(['one.test'], 'api');
  client.selectLine('one.test');
  sessionStore.saveAuth('token-abc', { name: 'tester' } as unknown as MemberInfo);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  sessionStore.clearAuth();
  registry().reset('api');
  (client as unknown as { hostConfig: HostConfigLike | null }).hostConfig = null;
});

describe('403：凭据被拒时的自愈', () => {
  it('带 Authorization 的 GET 被 403 后：清会话 + 游客身份重发（请求确实打了两次）', async () => {
    const seenAuth: boolean[] = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init && init.headers ? init.headers : {}) as Record<string, string>;
      const hasAuth = Boolean(headers.Authorization || headers.authorization);
      seenAuth.push(hasAuth);
      if (hasAuth) return Promise.resolve(new Response('', { status: 403 }));
      // 游客重发：回一个业务错误信封，证明真的走到了服务端（不需要解密成功）
      return Promise.resolve(new Response(JSON.stringify({ code: 500, msg: 'boom' }), { status: 200 }));
    }) as typeof fetch;

    const err = await client.request('latest', {}).catch((e: unknown) => e);

    expect(seenAuth).toEqual([true, false]); // 第一次带票被 403，第二次游客身份
    expect(String(err)).toContain('api error code=500');
    expect(sessionStore.token).toBe('');
    expect(sessionStore.authStale).toBe(true);
  });

  it('没有本地会话时 403 不触发重发（避免无意义翻倍）', async () => {
    sessionStore.clearAuth();
    let calls = 0;
    globalThis.fetch = (() => {
      calls += 1;
      return Promise.resolve(new Response('', { status: 403 }));
    }) as typeof fetch;
    await client.request('latest', {}).catch(() => null);
    expect(calls).toBe(1);
  });
});
