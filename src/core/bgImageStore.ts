/**
 * 背景图存储：用户选的图片压到长边 1080 的 JPEG 后存 IndexedDB（上限约 2MB），
 * 与封面缓存同级待遇——不占 localStorage、不随清除缓存丢（外观配置只存引用 id）。
 * 压缩在主线程一次性完成（用户主动选图时发生，约百毫秒级），不引入额外 Worker。
 */

const DB_NAME = "jm-appearance";
const STORE = "bg-images";
const MAX_SIDE = 1080;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    // 别的标签页占着旧版本：原来 Promise 永不 settle，调用方挂死；现在 reject 让调用方自愈（2026-12-12 审查）
    req.onblocked = () => reject(new Error("indexedDB 被其它标签页占用"));
  });
}

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const MAX_BG_BYTES = 2 * 1024 * 1024;
export async function putBgImage(id: string, blob: Blob): Promise<void> {
  if (blob.size > MAX_BG_BYTES) throw new Error("背景图超过 2MB 限制（" + Math.round(blob.size / 1024) + "KB），请换一张更小的图");
  const db = await openDb();
  try {
    await promisify(db.transaction(STORE, "readwrite").objectStore(STORE).put(blob, id));
  } finally {
    db.close();
  }
}

export async function getBgImage(id: string): Promise<Blob | null> {
  const db = await openDb();
  try {
    const v = await promisify(db.transaction(STORE, "readonly").objectStore(STORE).get(id) as IDBRequest<Blob | undefined>);
    return v ?? null;
  } finally {
    db.close();
  }
}

export async function deleteBgImage(id: string): Promise<void> {
  const db = await openDb();
  try {
    await promisify(db.transaction(STORE, "readwrite").objectStore(STORE).delete(id));
  } finally {
    db.close();
  }
}

/** 选图压缩：解码→长边 1080→JPEG(0.82)。解码失败原样抛错由调用方提示，不静默吞。 */
export async function compressBgImage(source: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(source);
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    if (!ctx) throw new Error("canvas 2d 不可用");
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((resolve) => cv.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) throw new Error("图片编码失败");
    return blob;
  } finally {
    try { bmp.close(); } catch { /* ignore */ }
  }
}
