/**
 * 按字节预算的 LRU Blob 缓存（阅读器融合解码的原始字节）。
 *
 * 为什么需要：连续模式是**窗口化渲染**的 —— 页一旦滚出窗口就被卸载，回翻时重新挂载。
 * 旧实现这时会重新走一次 `fetch`：图床实测回 `public, max-age=315360000, must-revalidate`
 * （2026-12-12 打点），HTTP 缓存多数时候能兜住，但它不可控 —— WebView 的磁盘缓存会被
 * 系统在低存储时清掉，换源/换域名后又是另一套缓存键。而「刚看过的那几页」恰恰是最不该
 * 再等一次网络的内容。压缩后的字节只有 ~117KB/页（实测 1468220 第 1 页 119,908 B），
 * 16MB 就能装 130 多页，代价远小于一次 RTT。
 *
 * 约束：这里**只做内存记账**，不碰 DOM / Worker，便于单测；淘汰按「最久未使用」（Map 的
 * 插入顺序就是 LRU 序：命中时删了再插回尾部）。
 */
export class BlobCache {
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly map = new Map<string, Blob>();
  private total = 0;

  constructor(maxBytes: number, maxItems = 512) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    this.maxItems = Math.max(1, Math.floor(maxItems));
  }

  /** 当前占用的字节数（诊断/日志用） */
  get bytes(): number {
    return this.total;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): Blob | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    // 命中即移到「最近使用」端（Map 的迭代顺序 = 插入顺序）
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, blob: Blob): void {
    const n = blob.size || 0;
    // 空 blob 和单条就超预算的巨型对象都不进缓存：免得一条就把预算吃光、把整页其它条目挤掉
    if (n <= 0 || n > this.maxBytes) return;
    const old = this.map.get(key);
    if (old) {
      this.map.delete(key);
      this.total -= old.size || 0;
    }
    this.map.set(key, blob);
    this.total += n;
    // 从最久未用的一端淘汰（for...of 遍历 Map 时删当前项是安全的）
    for (const [k, b] of this.map) {
      if (this.total <= this.maxBytes && this.map.size <= this.maxItems) break;
      this.map.delete(k);
      this.total -= b.size || 0;
    }
  }

  delete(key: string): void {
    const old = this.map.get(key);
    if (!old) return;
    this.map.delete(key);
    this.total -= old.size || 0;
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }
}