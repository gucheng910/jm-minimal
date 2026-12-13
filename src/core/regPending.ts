/**
 * 未完成注册（邮箱验证码步骤）的本地暂存。
 *
 * 为什么需要：官方 2.1.15 起注册要分两步（register 只寄码 → confirm 才开通）。
 * 如果用户注册完把 App 杀了/切走，回来时验证页状态（内存）已经没了：
 *   · 登录页「去填邮箱验证码」应该能带出账号和邮箱，不用再背一遍；
 *   · 重发冷却（60 秒）要跨重启生效，否则关掉 App 再开就能绕过冷却去撞服务端限流。
 * 只存账号/邮箱/冷却截止时间，**不存密码**。
 */
import { UI_KEYS } from "./constants";

export interface RegPending {
  username: string;
  /** 注册时填的邮箱（验证页「请到 xxx 查收」用） */
  email: string;
  /** 重发验证码冷却截止时间（ms；0 = 无冷却） */
  resendUntil: number;
}

/** 读暂存；坏数据/缺账号一律当「没有」（不抛） */
export function loadRegPending(): RegPending | null {
  try {
    const raw = localStorage.getItem(UI_KEYS.regPending);
    if (!raw) return null;
    const o = JSON.parse(raw) as Partial<RegPending> | null;
    if (!o || typeof o !== "object") return null;
    const username = typeof o.username === "string" ? o.username.trim() : "";
    if (!username) return null;
    const email = typeof o.email === "string" ? o.email.trim() : "";
    const resendUntil = typeof o.resendUntil === "number" && Number.isFinite(o.resendUntil) && o.resendUntil > 0 ? o.resendUntil : 0;
    return { username, email, resendUntil };
  } catch {
    return null;
  }
}

/** 写暂存（写不进去也不影响注册流程） */
export function saveRegPending(p: RegPending): void {
  try {
    localStorage.setItem(UI_KEYS.regPending, JSON.stringify({ username: p.username, email: p.email, resendUntil: p.resendUntil || 0 }));
  } catch { /* ignore */ }
}

/** 清暂存（验证成功/换个账号重来） */
export function clearRegPending(): void {
  try { localStorage.removeItem(UI_KEYS.regPending); } catch { /* ignore */ }
}

/** 冷却剩余秒数（向上取整；没有冷却/已过期为 0） */
export function resendLeftOf(p: RegPending | null, now: number = Date.now()): number {
  if (!p || !p.resendUntil) return 0;
  const left = p.resendUntil - now;
  return left > 0 ? Math.ceil(left / 1000) : 0;
}
