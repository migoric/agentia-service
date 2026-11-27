/**
 * API key（M2M）。
 *
 * 两件事值得单独说：
 *
 * ① **常数时间比较**。字符串 `===` 在长度不同时会提前返回，逐字节比较也会在第一个
 *    不同字节处返回 —— 攻击者能靠响应时间一个字节一个字节地试。`timingSafeEqual`
 *    要求长度相同（否则它自己抛），所以先比长度再比内容：**长度本身不是秘密**
 *    （key 长度固定且公开），泄漏它不构成风险。
 *
 * ② **不在错误信息里回显 key**，连前缀都不回。日志里也别打。
 */

import { timingSafeEqual } from 'node:crypto';
import type { ApiKeyEntry } from '../config.js';
import type { Principal } from './principal.js';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface ApiKeyAuthenticator {
  /** 验证失败返回 undefined（调用方据此回 401） */
  verify(presented: string | undefined): Principal | undefined;
}

export function createApiKeyAuthenticator(entries: readonly ApiKeyEntry[]): ApiKeyAuthenticator {
  return {
    verify(presented) {
      if (presented === undefined || presented.length === 0) return undefined;
      let hit: ApiKeyEntry | undefined;
      for (const entry of entries) {
        // 不用 break：命中也继续跑完，避免「命中快 / 未命中慢」的时间差
        if (safeEqual(entry.key, presented)) hit = entry;
      }
      if (!hit) return undefined;
      return {
        subject: `apikey:${hit.tenant}`,
        tenant: hit.tenant,
        ...(hit.agentIds ? { agentIds: hit.agentIds } : {}),
        roles: hit.roles ?? ['member'],
        via: 'apikey',
      };
    },
  };
}

/**
 * 从请求里取 key：`Authorization: Bearer <key>` 优先，其次 `x-api-key`。
 * 两者都给且不同时不猜 —— 用 Authorization，因为它是标准头。
 */
export function extractApiKey(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const auth = headers.authorization;
  const authValue = Array.isArray(auth) ? auth[0] : auth;
  if (authValue?.toLowerCase().startsWith('bearer ')) {
    const token = authValue.slice(7).trim();
    if (token.length > 0) return token;
  }
  const x = headers['x-api-key'];
  const xValue = Array.isArray(x) ? x[0] : x;
  return xValue && xValue.length > 0 ? xValue : undefined;
}
