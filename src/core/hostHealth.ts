/**
 * 图床（host）的**健康评分与冷却** —— image 端点的薄封装。
 *
 * 为什么要有它：选图床只有两条路 —— 要么主动 HEAD 探一次（进阅读器就是几百毫秒的固定成本），
 * 要么按"上次成功的那个"直接信。两条路都没有**记住这个 host 最近坏成什么样**：
 * 一个刚超时 3 次的图床，下一话还会被当成首选，然后又超时一次。
 *
 * 2026-12-13：评分/冷却/衰减/延迟统计的实现整体搬进了 src/core/net/endpoints.ts（四类端点共用一张
 * 健康表，见 task-7）；这里只剩 image 种类的薄封装，公开导出名、签名、常量与行为保持不变。
 * 评分语义（照抄 JMComicX 的 ImageHostHealth，见 docs/26 §9）不变：
 *   · 每次真实请求成败都记账（连续失败、延迟 EWMA）；
 *   · 连续失败第 2 次起进入**指数退避冷却**（1s → 2s → 4s …封顶 300s），冷却期内不选它；
 *   · 成功即清冷却、更新平均延迟（α = 1/8）；
 *   · 选择时按加权分数取最高，失败惩罚随时间衰减（网络恢复后能自己爬回来）。
 *
 * 状态**只存在内存里**（和原生那边一致）：每次启动重新累计。持久化反而有害 ——
 * 上次在网络 A 上测出的成绩，换到网络 B 之后就是错误的前提。
 */

import { ENDPOINT_TRUST_TTL_MS, defaultEndpointRegistry } from "./net/endpoints";
import type { EndpointHealth, EndpointKind } from "./net/endpoints";

/** 单条 host 的健康档案（= 端点健康表里 image 端点的视图） */
export type HostHealth = Omit<EndpointHealth, "kind">;

/**
 * 「可以信任 last-success」的时效：10 分钟内成功过的 host，进阅读器时**不再 HEAD 预检**，
 * 直接按它开读（失败自有页级重试 + 自愈兜底）。这是省掉"每次进阅读器一次 HEAD"的关键。
 */
export const HOST_TRUST_TTL_MS = ENDPOINT_TRUST_TTL_MS;

/** 图床在共享健康表里的种类 */
const KIND: EndpointKind = "image";

/** 从 URL 里取 host（http(s)/blob/data 都容忍；取不到返回空串） */
export function hostOfUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.hostname || "";
  } catch {
    return "";
  }
}

/** 是否处于冷却期 */
export function isCoolingDown(host: string, now = Date.now()): boolean {
  return defaultEndpointRegistry.isCoolingDown(host, KIND, now);
}

/** 分数（越高越好；冷却期内恒为 -1000） */
export function scoreOf(host: string, now = Date.now()): number {
  return defaultEndpointRegistry.score(host, KIND, now);
}

/** 记一次成功：清冷却与失败计数，更新延迟 EWMA（α = 1/8） */
export function recordSuccess(host: string, latencyMs?: number | null, now = Date.now()): void {
  defaultEndpointRegistry.recordSuccess(host, KIND, latencyMs, now);
}

/**
 * 记一次失败：累计失败、连续失败 +1，第 2 次连败起进入指数退避冷却。
 * 第 1 次失败**不冷却**（可能只是瞬时抖动），只降分。
 */
export function recordFailure(host: string, error = "", now = Date.now()): void {
  defaultEndpointRegistry.recordFailure(host, KIND, error, now);
}

/**
 * 能不能直接信任这个 host（省掉一次 HEAD 预检）：
 * 冷却中 → 不能；10 分钟内成功过 → 能；其它 → 不能（老老实实探一次）。
 */
export function canTrust(host: string, now = Date.now()): boolean {
  return defaultEndpointRegistry.canTrust(host, KIND, now);
}

/**
 * 从候选里挑最好的一个：先排除冷却中的，再按分数降序。
 * 全都在冷却里时返回 null（调用方自己决定是回退第一个还是交给页级重试）。
 */
export function pickHost(hosts: string[], now = Date.now()): string | null {
  return defaultEndpointRegistry.best(hosts, KIND, now);
}

/** 按"从好到坏"排序（探针按这个顺序发，好的先测出结果） */
export function orderHosts(hosts: string[], now = Date.now()): string[] {
  return defaultEndpointRegistry.rank(hosts, KIND, now);
}

/** 诊断/测试用：当前所有档案的快照 */
export function snapshot(): HostHealth[] {
  return defaultEndpointRegistry.snapshot(KIND);
}

/** 清空（切换图源/重置网络状态时用；测试也用它） */
export function resetHostHealth(): void {
  defaultEndpointRegistry.reset(KIND);
}
