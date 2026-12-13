import { describe, expect, it } from "vitest";
import { isTokenExpired, jwtExpiryMs } from "./jwt";

/** 造一个只有 payload 有意义的 JWT（签名随便，本地不验签） */
function makeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return enc({ alg: "HS256", typ: "JWT" }) + "." + enc(payload) + ".sig";
}

describe("jwtExpiryMs：从 token 里读过期时间", () => {
  it("标准 JWT：exp 是秒 → 换成毫秒", () => {
    const t = makeJwt({ uid: 1, exp: 1_800_000_000 });
    expect(jwtExpiryMs(t)).toBe(1_800_000_000_000);
  });

  it("不是 JWT（服务端换了实现）：返回 null，不抛", () => {
    expect(jwtExpiryMs("opaque-token")).toBeNull();
    expect(jwtExpiryMs("")).toBeNull();
    expect(jwtExpiryMs("a.b")).toBeNull();
  });

  it("payload 不是 JSON / 没有 exp / exp 非法：返回 null", () => {
    const noExp = makeJwt({ uid: 1 });
    expect(jwtExpiryMs(noExp)).toBeNull();
    const badExp = makeJwt({ exp: "soon" });
    expect(jwtExpiryMs(badExp)).toBeNull();
    expect(jwtExpiryMs("a.%%%.c")).toBeNull();
  });
});

describe("isTokenExpired：会话是否已经过期", () => {
  const now = 1_800_000_000_000;

  it("exp 在将来 → 未过期", () => {
    expect(isTokenExpired(makeJwt({ exp: now / 1000 + 3600 }), now)).toBe(false);
  });

  it("exp 已过 → 过期", () => {
    expect(isTokenExpired(makeJwt({ exp: now / 1000 - 10 }), now)).toBe(true);
  });

  it("默认提前 60s 判定：还剩 30s 也算过期（少打一次必然 401 的请求）", () => {
    expect(isTokenExpired(makeJwt({ exp: now / 1000 + 30 }), now)).toBe(true);
    // 还剩 2 分钟则不算
    expect(isTokenExpired(makeJwt({ exp: now / 1000 + 120 }), now)).toBe(false);
  });

  it("未知 exp（非 JWT）→ 一律不算过期：宁可走 401 兜底，也不误踢", () => {
    expect(isTokenExpired("opaque-token", now)).toBe(false);
  });
});