// 服务端协议类型（依据解密后的真实响应定义，字段按需保留 unknown 兼容）

export interface HostConfig {
  Setting: string[];
  Server: string[];
  jm3_Server: Array<[string, string]>;
}

export interface AppShunt {
  title: string;
  key: string;
  [k: string]: unknown;
}

export interface SettingConfig {
  version: string;
  test_version: string;
  jm3_version: string;
  jm3_download_url: string;
  ipcountry: string;
  ad_cache_version: number | string;
  float_ad: boolean;
  is_cn: number;
  cn_base_url: string;
  base_url: string;
  main_web_host: string;
  img_host: string;
  app_shunts?: AppShunt[];
  [k: string]: unknown;
}

export interface MemberInfo {
  uid?: string | number;
  username?: string;
  level?: number | string;
  coin?: number | string;
  charge?: number | string;
  jar?: number | string;
  ad_free?: boolean;
  ad_free_before?: string;
  exp?: number | string;
  s?: string;
  [k: string]: unknown;
}

export interface SessionData {
  token: string;
  memberInfo: MemberInfo | null;
}

export interface PaymentPlan {
  key: string;
  name: string;
  months: number;
  price: number;
  total: number;
  special_price: number;
  days: number;
  exp: number;
  features: string[];
  [k: string]: unknown;
}

export interface PayMethod {
  pid: number;
  name: string;
  type: string;
  min_price: number;
  max_price: number;
  [k: string]: unknown;
}

export interface PaymentPayload {
  plans: PaymentPlan[];
  pay_methods: PayMethod[];
  uid: number | string;
  orders: unknown[];
  web_host: string;
  checkout: string;
}

export interface ApiEnvelope<T = unknown> {
  code: number;
  data: T;
  msg?: string;
  /**
   * 服务端的错误文案字段。**注意：登录类接口用的是 `errorMsg`，不是 `msg`**
   * （实测 `/login` 401 返回 `{"code":401,"data":[],"errorMsg":"无效的用户名和/或密码!"}`）。
   * 以前只读 `msg`，于是「密码错误」被吞成光秃秃的 `api error code=401`，
   * 用户看到的却是"网络连接失败" —— 两个 bug 叠在一起（2026-10-22 用户实测反馈）。
   */
  errorMsg?: string;
}

export interface LoginResult extends MemberInfo {
  jwttoken?: string;
}

/**
 * 官方收藏开关的响应（POST /favorite {aid}）。
 * 官方前端只有这一个调用，而且它**本身就是切换**：已收藏时服务端直接取消，
 * 再用返回的 type 告诉调用方发生了什么（add / remove / edit / move），status="ok" 表示成功。
 */
export interface FavoriteToggleResult {
  status?: string;
  type?: string;
  msg?: string;
  [k: string]: unknown;
}

/**
 * 官方注册响应（POST register）。
 * 官方前端只读 data.status / data.msg：status === "ok" 视为成功，msg 直接当提示文案。
 */
export interface RegisterResult {
  status?: string;
  msg?: string;
  errorMsg?: string;
  [k: string]: unknown;
}

/** 官方注册入参：用户名 / 邮箱 / 密码 / 确认密码 / 性别（Male | Female） */
export interface RegisterPayload {
  username: string;
  email: string;
  password: string;
  password_confirm: string;
  gender: string;
}

/**
 * 官方「注册邮箱验证码」接口（POST confirm）的两种入参：
 *   · 验证：{ username, numcode } —— numcode 是邮件里的验证码（官方输入框 maxLength 10）；
 *   · 重发：{ username, password } —— 官方前端「重新發送驗證碼」表单就是这两项。
 * 响应与 RegisterResult 同构（读 status / msg）。
 */
export interface RegisterConfirmPayload {
  username: string;
  numcode?: string;
  password?: string;
}

// ---- M2 内容流类型（探测自官方只读接口） ----
export interface AlbumSummary {
  id: number | string;
  author?: string;
  name: string;
  image?: string;
  description?: string | null;
  category?: { id?: number | string; title?: string };
  category_sub?: { id?: number | string; title?: string };
  liked?: boolean;
  is_favorite?: boolean;
  is_aids?: boolean;
  update_at?: string | number;
  adddate?: string | number;
  /** 本地派生展示字段（如「读到 第12话」）；接口不返回 */
  sub?: string;
}

export interface AlbumDetail {
  id: number | string;
  name: string;
  images?: unknown[];
  /**
   * 封面直链。官方详情回包里**没有**这个字段，它只来自列表摘要（`AlbumSummary.image`）。
   * 保留它是有实际用途的：图床地址（setting.img_host）在部分网络下是死的，
   * 而接口给的直链往往还是活的 —— 缓存封面时优先用直链，能显著提高"封面真的存下来"的概率。
   */
  image?: string;
  addtime?: string | number;
  description?: string | null;
  total_views?: number | string;
  total_photos?: number | string;
  likes?: number | string;
  series?: SeriesItem[];
  series_id?: string | number;
  /** 书级书名（mergeBookMeta 注入；话级回包只有「书名-第N话」），足迹/列表标题用 */
  book_name?: string;
  author?: string[];
  tags?: string[];
  works?: string[];
  actors?: string[];
  related_list?: AlbumSummary[];
  liked?: boolean;
  is_favorite?: boolean;
  is_aids?: boolean;
  price?: string;
  purchased?: unknown;
}

export interface SeriesItem {
  id: number | string;
  name?: string;
  sort?: number | string;
  is_buy_ok?: string | number;
  is_need_buy_nc?: string | number;
}

export interface SearchResult {
  search_query?: string;
  search_type?: string;
  total?: number | string;
  redirect_aid?: string | number;
  content: AlbumSummary[];
}

export interface ReadPage {
  page: number;
  image: string;
  /** 原始文件名（无扩展名），离线 blob URL 场景用于 scramble 重排 */
  name?: string;
}

export interface ReadPayload {
  id: number | string;
  scramble_id?: string | number;
  name?: string;
  total_page?: number;
  images: ReadPage[];
}

export interface LatestResult {
  content?: AlbumSummary[];
  [k: string]: unknown;
}

// ---- 鉴权/模块接口（登录账号只读探测后沉淀；不含任何账号数据） ----
export interface FavoritePayload {
  list: AlbumSummary[];
  /** 用户收藏夹（结构见 core/favoritesPage 的 parseFavoriteFolders） */
  folder_list?: unknown[];
  /** 当前收藏夹的总条数（分页用；缺失时按“本页是否满页”判断） */
  total?: number | string;
  /** 本页条数（官方每页 20） */
  count?: number | string;
}

export interface WatchHistoryPayload {
  list: AlbumSummary[];
  total: number | string;
}

export interface TaskRuleData {
  type?: string;
  operator?: string;
  value?: number | string;
  unique?: number | string;
  [k: string]: unknown;
}

export interface TaskItem {
  id: number | string;
  name?: string;
  type?: string;
  content?: string;
  coin?: number | string;
  rule?: string;
  begin_time?: string | number;
  end_time?: string | number;
  percent?: number | string;
  done?: boolean | number;
  rule_data?: TaskRuleData;
  [k: string]: unknown;
}

export interface TaskPayload {
  msg?: string;
  status?: string;
  list: TaskItem[];
}

export interface DailyPayload {
  daily_id?: number | string;
  three_days_coin?: number | string;
  three_days_exp?: number | string;
  seven_days_coin?: number | string;
  seven_days_exp?: number | string;
  event_name?: string;
  currentProgress?: Record<string, unknown>;
  record?: unknown[];
  [k: string]: unknown;
}

export interface ForumComment {
  AID?: number | string;
  BID?: number | string;
  CID?: number | string;
  NID?: number | string;
  NCID?: number | string;
  UID?: number | string;
  username?: string;
  nickname?: string;
  content?: string;
  likes?: number | string;
  parent_CID?: number | string;
  spoiler?: number | string;
  [k: string]: unknown;
}

export interface ForumPayload {
  list: ForumComment[];
  total: number | string;
}

export interface CategorySubItem {
  CID?: number | string;
  id?: number | string;
  name: string;
  slug: string;
}

export interface CategoryItem {
  id?: number | string;
  name: string;
  slug?: string;
  type?: string;
  total_albums?: number | string;
  sub_categories?: CategorySubItem[];
}

/**
 * 官方 /categories 的分组块（实测结构：{ title, content[] }）。
 * content 里是**分类名文本**（如「剧情向」「御姐」），没有 slug/id——点它等于做一次标签搜索。
 */
export interface CategoryBlock {
  title: string;
  content: string[];
}

export interface CategoriesPayload {
  categories: CategoryItem[];
  blocks?: CategoryBlock[];
}

export interface WeekIssue {
  id: number | string;
  title?: string;
  time?: string;
}

export interface WeekType {
  id: string | number;
  title: string;
}

export interface WeekPayload {
  categories: WeekIssue[];
  type: WeekType[];
}

export interface WeekFilterPayload {
  list: AlbumSummary[];
  total: number | string;
}

// ---- 官方广告位（ad_content_all） ----
export interface AdItem {
  id?: number | string;
  adv_name?: string;
  title?: string;
  adv_text?: string;
  img?: string;
  link?: string;
  adv_type?: string | number;
  adv_On_date?: string;
  adv_expire_date?: string;
}

export interface AdSlotGroup {
  advgrp_id?: string | number;
  adv_width?: string | number;
  adv_height?: string | number;
  adv_desc?: string;
  advs?: AdItem[];
}
