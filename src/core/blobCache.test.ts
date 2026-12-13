import { describe, expect, it } from "vitest";
import { BlobCache } from "./blobCache";

const blobOf = (n: number) => new Blob([new Uint8Array(n)]);

describe("BlobCache：融合字节的 LRU", () => {
  it("存取与字节记账", () => {
    const c = new BlobCache(1000);
    c.set("a", blobOf(120));
    c.set("b", blobOf(80));
    expect(c.bytes).toBe(200);
    expect(c.size).toBe(2);
    expect(c.get("a")?.size).toBe(120);
  });

  it("超预算时淘汰最久未用的那条（不是最大那条）", () => {
    const c = new BlobCache(250);
    c.set("a", blobOf(100));
    c.set("b", blobOf(100));
    c.get("a"); // a 变新鲜，b 变成最久未用
    c.set("c", blobOf(100));
    expect(c.get("a")).not.toBeNull();
    expect(c.get("c")).not.toBeNull();
    expect(c.get("b")).toBeNull();
    expect(c.bytes).toBe(200);
  });

  it("同键替换要扣掉旧值的字节，不能重复记账", () => {
    const c = new BlobCache(1000);
    c.set("a", blobOf(300));
    c.set("a", blobOf(100));
    expect(c.bytes).toBe(100);
    expect(c.size).toBe(1);
  });

  it("空 blob 与单条超预算的巨型 blob 不占预算", () => {
    const c = new BlobCache(100);
    c.set("empty", blobOf(0));
    c.set("huge", blobOf(101));
    expect(c.size).toBe(0);
    expect(c.bytes).toBe(0);
  });

  it("maxItems 上限同样生效（条数多但都很小时）", () => {
    const c = new BlobCache(10_000, 2);
    c.set("a", blobOf(10));
    c.set("b", blobOf(10));
    c.set("c", blobOf(10));
    expect(c.size).toBe(2);
    expect(c.get("a")).toBeNull();
    expect(c.bytes).toBe(20);
  });

  it("clear 之后字节归零", () => {
    const c = new BlobCache(1000);
    c.set("a", blobOf(120));
    c.clear();
    expect(c.size).toBe(0);
    expect(c.bytes).toBe(0);
  });
});