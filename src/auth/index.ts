/**
 * 鉴权装配：三档策略归一成一个 `(req) => Principal`。
 *
 * **引擎的 `/run` `/tasks` 与 service 自己的 `/a2a` `/v1/chat` 必须共用这一个函数。**
 * 这是「A2A 不是鉴权后门」的机制保证（验收判据 5）：只要新路由也走它，
 * 就不可能某条路径忘了鉴权 —— 而不是靠「记得给新路由加一行」。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { HttpException } from '@migor/agentia';
import type { AuthConfig } from '../config.js';
import { createApiKeyAuthenticator, extractApiKey } from './apikey.js';
import { createJwtAuthenticator } from './oidc.js';
import type { Principal } from './principal.js';
import { ANONYMOUS } from './principal.js';

export type Authenticate = (req: IncomingMessage) => Promise<Principal> | Principal;

function headerOf(headers: Record<string, unknown>, name: string): string | undefined {
  const v = headers[name];
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined;
  return typeof v === 'string' ? v : undefined;
}

function sameSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** 免鉴权路径：探针与指标（与引擎同档：集群内网抓取，不该要凭据） */
const PUBLIC_PATHS = new Set(['/healthz', '/readyz', '/metrics']);

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

export interface AuthenticatorOptions {
  /**
   * 进程内凭据：意图层的 `dispatch` 用它调对端，**不转发用户 token**。
   *
   * 为什么需要它：转发用户凭据要求 dispatch 能读到原始 header，那等于把凭据
   * 在进程里多传一手；而意图层本来就在同一个信任域内。代价是——它是个后门，
   * 所以三件事必须同时成立：值随机生成（32 字节）、只在内存、不落日志。
   * 跨机器部署时改成配置里的固定值（那时它就是一个普通的服务间凭据）。
   */
  internalToken?: string;
  /** 内部调用声明的租户（配额与 trace 记账要记到原租户头上） */
  internalTenantHeader?: string;
}

export function createAuthenticator(
  config: AuthConfig,
  opts: AuthenticatorOptions = {},
): Authenticate {
  const internal = opts.internalToken;
  const tenantHeader = opts.internalTenantHeader ?? 'x-internal-tenant';

  const asInternal = (headers: Record<string, unknown>): Principal | undefined => {
    if (!internal) return undefined;
    const presented = headerOf(headers, 'x-internal-token');
    if (!presented || !sameSecret(presented, internal)) return undefined;
    const tenant = headerOf(headers, tenantHeader) ?? 'internal';
    return { subject: 'service:dispatch', tenant, roles: ['service'], via: 'apikey' };
  };

  if (config.mode === 'none') {
    return (req) =>
      asInternal(req.headers as Record<string, unknown>) ??
      // 无鉴权模式下内部 token 仍然有效（否则 dispatch 在 none 模式下也是 ANONYMOUS，
      // 租户会丢成 local，配额记到错的地方）
      ANONYMOUS;
  }

  if (config.mode === 'apikey') {
    const verifier = createApiKeyAuthenticator(config.apiKeys ?? []);
    return (req) => {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/';
      if (isPublic(pathname)) return ANONYMOUS;
      const asInt = asInternal(req.headers as Record<string, unknown>);
      if (asInt) return asInt;
      const principal = verifier.verify(
        extractApiKey(req.headers as Record<string, string | string[] | undefined>),
      );
      if (!principal) {
        // 只说「无效凭据」，不回显 key，也不区分「没给」与「给错了」
        throw new HttpException(401, { error: '无效凭据' });
      }
      return principal;
    };
  }

  const jwt = config.jwt;
  if (!jwt) {
    // 配置层已经拦过，这里再兜一次：静默降级成「谁都能进」是最坏的失败形态
    throw new Error('auth.mode=jwt 但没有 jwt 配置段');
  }
  const verifier = createJwtAuthenticator(jwt);
  return async (req) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (isPublic(pathname)) return ANONYMOUS;
    const asInt = asInternal(req.headers as Record<string, unknown>);
    if (asInt) return asInt;
    const token = extractApiKey(req.headers as Record<string, string | string[] | undefined>);
    if (!token) throw new HttpException(401, { error: '缺少 Bearer token' });
    try {
      return await verifier.verify(token);
    } catch (err) {
      // 验签失败的**具体原因**只进日志：回给调用方的信息越少越好
      console.error('[auth] JWT 校验失败:', (err as Error).message);
      throw new HttpException(401, { error: 'token 无效' });
    }
  };
}
