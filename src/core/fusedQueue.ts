/**
 * 融合解码（Worker 直取字节重排）的**优先级队列**。
 *
 * 为什么需要它：旧实现是先进先出（`fusedQueue.shift()`）。连续模式窗口一路挂载/卸载，
 * 快滑时几十个「已经翻过去」的页会排在队里，而读者一往回翻，新挂载的那几页只能排在队尾 ——
 * 表现就是「翻到后面再往上翻，前面的内容半天不出来」。
 *
 * 这里的打分是**取用时现算**的（`score()` 回调读的是当前页码的 ref），所以不需要谁在滚动时
 * 主动 reorder：读者一回头，队列里的顺序自然就翻过来了。
 *
 * 队列不碰 Worker / DOM，纯记账，便于单测（真实的排队语义在 core/scrambleOffload）。
 */
export interface QueueItem<T> {
  /** 去重键（同一页/同一 URL 只排一次） */
  key: string;
  /** 实时打分：越小越先发车；抛异常按「最不优先」处理，别让一条坏回调卡死整条队列 */
  score: () => number;
  value: T;
}

export class PriorityQueue<T> {
  private items: QueueItem<T>[] = [];

  get length(): number {
    return this.items.length;
  }

  has(key: string): boolean {
    return this.items.some((it) => it.key === key);
  }

  /**
   * 入队；`cap > 0` 时超过容量就丢掉**当前最差**的一条并返回被丢的 value[]
   * （调用方负责给它们一个结局：resolve(null) 让那一页回落 <img> 老路）。
   */
  push(item: QueueItem<T>, cap = 0): T[] {
    this.items.push(item);
    const dropped: T[] = [];
    // 超容量几条就淘汰几次（用计数而不是 while：lint 的 no-unmodified-loop-condition 不许
    // 循环条件里引用不变量；这里超出的条数一次算清）
    const over = cap > 0 ? this.items.length - cap : 0;
    for (let k = 0; k < over; k += 1) {
      let worstAt = 0;
      for (let i = 1; i < this.items.length; i += 1) {
        if (this.scoreAt(i) > this.scoreAt(worstAt)) worstAt = i;
      }
      dropped.push(this.items.splice(worstAt, 1)[0].value);
    }
    return dropped;
  }

  /** 取走最优先的一条；同分时保持插入顺序（先来的先走，行为与旧 FIFO 一致） */
  take(): T | null {
    if (this.items.length === 0) return null;
    let bestAt = 0;
    for (let i = 1; i < this.items.length; i += 1) {
      if (this.scoreAt(i) < this.scoreAt(bestAt)) bestAt = i;
    }
    return this.items.splice(bestAt, 1)[0].value;
  }

  /** 按 key 摘掉一条（页被卸载时取消它的排队） */
  remove(key: string): T | null {
    const at = this.items.findIndex((it) => it.key === key);
    if (at < 0) return null;
    return this.items.splice(at, 1)[0].value;
  }

  clear(): T[] {
    const all = this.items;
    this.items = [];
    return all.map((it) => it.value);
  }

  private scoreAt(i: number): number {
    try {
      const v = this.items[i].score();
      return Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
}