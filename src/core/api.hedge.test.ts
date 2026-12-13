// @vitest-environment jsdom
/**
 * api 层网络路由回归（2026-12-13 网络层重构）：
 *   · hedge：主线路迟迟不回时并发备份线路，先到者生效（死线不再让用户干等重试预算）；
 *   · single-flight：同 key 并发 GET 只打一次网络。
 * 用「业务错误信封」做观测点：验证请求确实走到了备份线路且快速返回，不需要解密成功。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client } from './api';

const realFetch = globalThis.fetch;

interface HostConfigLike { Setting: unknown[]; Server: unknown[]; jm3_Server: [string, string][] }
interface RegistryLike { seed(hosts: string[], kind: string): void; reset(kind?: string): void }

function registry(): RegistryLike {
  return (client as unknown as { registry: RegistryLike }).registry;
}

function setHostConfig(cfg: HostConfigLike | null): void {
  (client as unknown as { hostConfig: HostConfigLike | null }).hostConfig = cfg;
}

beforeEach(() => {
  setHostConfig({ Setting: [], Server: [], jm3_Server: [['dead.test', '線路1'], ['live.test', '線路2']] });
  registry().seed(['dead.test', 'live.test'], 'api');
  client.selectLine('dead.test');
});

afterEach(() => {
  globalThis.fetch = realFetch;
  registry().reset('api');
  setHostConfig(null);
});

describe('hedge：主线路迟迟不回时并发备份线路', () => {
  it('死线 3s 才失败、备份 20ms 回业务信封：请求在 1.5s 内结束且备份线被真正调用', async () => {
    const calls: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('dead.test')) {
        // 模拟死线：一直挂到超时之后才失败（远晚于 hedge 延迟）
        return new Promise<Response>((_, reject) => {
          setTimeout(() => reject(new TypeError('Failed to fetch')), 3000);
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 500, msg: 'boom' }), { status: 200 }));
    }) as typeof fetch;

    const startedAt = Date.now();
    const err = await client.request('latest', {}).catch((e: unknown) => e);
    const elapsed = Date.now() - startedAt;

    expect(String(err)).toContain('api error code=500');
    expect(calls.some((u) => u.includes('dead.test'))).toBe(true);
    expect(calls.some((u) => u.includes('live.test'))).toBe(true);
    // 没有 hedge 时这里要等 3s+；有 hedge 应当在一个 hedge 延迟 + 一次 RTT 内返回
    expect(elapsed).toBeLessThan(1500);
  }, 10000);
});

describe('single-flight：同 key 并发 GET 合流', () => {
  it('两个并发请求只打一次网络，且拿到同一个错误', async () => {
    let n = 0;
    globalThis.fetch = (() => {
      n += 1;
      return Promise.resolve(new Response(JSON.stringify({ code: 500, msg: 'x' }), { status: 200 }));
    }) as typeof fetch;

    const [a, b] = await Promise.all([
      client.request('latest', {}).catch((e: unknown) => e),
      client.request('latest', {}).catch((e: unknown) => e)
    ]);
    expect(n).toBe(1);
    expect(String(a)).toBe(String(b));
  });
});
