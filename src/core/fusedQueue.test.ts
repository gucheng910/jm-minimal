import { describe, expect, it } from "vitest";
import { PriorityQueue } from "./fusedQueue";

describe("PriorityQueue：融合解码的发车顺序", () => {
  it("取最小分；同分保持插入顺序（等价于旧 FIFO）", () => {
    const q = new PriorityQueue<string>();
    q.push({ key: "a", score: () => 0, value: "a" });
    q.push({ key: "b", score: () => 0, value: "b" });
    expect(q.take()).toBe("a");
    expect(q.take()).toBe("b");
    expect(q.take()).toBeNull();
  });

  it("优先级是取用时现算的：读者回头后队列顺序自动翻过来", () => {
    let center = 10;
    const near = (page: number) => () => Math.abs(page - center);
    const q = new PriorityQueue<string>();
    q.push({ key: "p9", score: near(9), value: "p9" });
    q.push({ key: "p30", score: near(30), value: "p30" });
    // 当前在 10：先取近的 9
    expect(q.take()).toBe("p9");
    q.push({ key: "p9", score: near(9), value: "p9" });
    // 跳到 30：30 变成最近的，9 反而最远
    center = 30;
    expect(q.take()).toBe("p30");
    expect(q.take()).toBe("p9");
  });

  it("超容量时丢最差的一条，并把它交还给调用方", () => {
    const q = new PriorityQueue<string>();
    q.push({ key: "a", score: () => 5, value: "a" }, 2);
    q.push({ key: "b", score: () => 1, value: "b" }, 2);
    expect(q.push({ key: "c", score: () => 9, value: "c" }, 2)).toEqual(["c"]);
    expect(q.length).toBe(2);
    expect(q.has("c")).toBe(false);
    // 最差的 b? 不，b=1 最优；再来一条会把 a(5) 挤掉
    expect(q.push({ key: "d", score: () => 3, value: "d" }, 2)).toEqual(["a"]);
    expect(q.take()).toBe("b");
    expect(q.take()).toBe("d");
  });

  it("remove 按 key 取消排队；clear 把在队里的全部交还", () => {
    const q = new PriorityQueue<string>();
    q.push({ key: "a", score: () => 0, value: "a" });
    q.push({ key: "b", score: () => 0, value: "b" });
    expect(q.remove("a")).toBe("a");
    expect(q.remove("zzz")).toBeNull();
    expect(q.clear()).toEqual(["b"]);
    expect(q.length).toBe(0);
  });

  it("打分抛异常 / 返回 NaN 的条目退到队尾，不阻塞其它页", () => {
    const q = new PriorityQueue<string>();
    q.push({ key: "bad", score: () => { throw new Error("boom"); }, value: "bad" });
    q.push({ key: "nan", score: () => Number.NaN, value: "nan" });
    q.push({ key: "ok", score: () => 2, value: "ok" });
    expect(q.take()).toBe("ok");
  });
});