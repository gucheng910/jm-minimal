// 「列表里的未发布占位条目」识别（2026-12-12 实测）
//
// 现象：/latest 第一页会混进几条形如
//   {"id":"1497970","author":"","name":"zq","image":"","update_at":0,
//    "category":{"id":"1","title":"同人"},"category_sub":{"id":"1","title":"同人"}}
// 的条目 —— 没有封面、没有作者、name 就是占位串（实测就是上传者账号名 "zq"），
// update_at 恰好是 0（同页 75 条真实条目全部是正的 epoch 秒）。
//
// 服务端对它们的态度很明确：/album 与 /comic_read 都回 {code:200,data:[]}
// （两条都实测过）。也就是说**任何客户端都读不出内容**，不是本项目的渲染问题。
// 列表里留着它们，用户点进去只会看到"详情全空 + 点立即阅读毫无反应"。
//
// 判据刻意保守：只认"**显式写了** 0 / 负数"的 update_at。
// 字段缺失一律不算 —— 其它列表接口将来可能不返回这个字段，把缺失当未发布会误伤整页。
/**
 * 只要求"可能有 update_at / author"这**两个字段存在性**的结构类型。
 * 刻意不用 `Pick<AlbumSummary, …>`：那会让调用方（含测试夹具）多想约束 ——
 * 这几个判断本身也不该知道作品的其它字段。
 */
export interface MaybeAlbumLike {
  update_at?: unknown;
  author?: unknown;
}

/** 是否"未发布占位"（服务端 /album 与 /comic_read 都取不到内容） */
export function isUnpublishedAlbum(a: MaybeAlbumLike | null | undefined): boolean {
  if (!a) return false;
  const raw = (a as { update_at?: unknown }).update_at;
  // 字段缺失 / 空串：不判（见文件头"保守"那段）
  if (raw === undefined || raw === null || raw === "") return false;
  const t = Number(raw);
  if (!Number.isFinite(t) || t > 0) return false;
  // 再叠一个保守条件：作者也为空。实测 80 条里 75 条真实条目的作者**全部非空**，
  // 5 条占位条目的作者**全部为空**。
  return !String((a as { author?: unknown }).author ?? "").trim();
}

/** 过滤掉列表里的未发布占位条目（入参不是数组时返回空数组） */
export function dropUnpublished<T extends MaybeAlbumLike>(list: T[] | null | undefined): T[] {
  if (!Array.isArray(list)) return [];
  return list.filter((x) => !isUnpublishedAlbum(x));
}
