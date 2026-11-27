/**
 * OIDC / JWT 验签（RS256 / ES256），只用 `node:crypto`。
 *
 * 为什么不用 `jose`：引擎的运行时依赖是 `{}`（连 OTLP 都手写 fetch），
 * 业务层起步阶段保持同一条口味 —— 这里需要的只是「拿 JWKS 的公钥验一段签名」，
 * 而 `crypto.createPublicKey({ format: 'jwk' })` + `crypto.verify` 就是它的全部。
 * 真正需要 JWE 或多算法矩阵时再引库，那时理由才成立。
 *
 * 四个必须做对的点（漏一个就是可绕过）：
 *
 * 1. **alg 白名单**。绝不允许 token 自己声明 `alg: none` 或换算法 —— 那是最经典的绕过。
 * 2. **ES256 的 dsaEncoding**。JWT 的 ECDSA 签名是裸 `R||S`（64 字节），
 *    而 `crypto.verify` 缺省按 DER 解析 ⇒ 不传 `ieee-p1363` 会一律验签失败
 *    （表现为「所有合法 token 都 401」，而不是安全漏洞，但同样致命）。
 * 3. **kid 未命中要刷新一次 JWKS**。密钥轮转时旧缓存里没有新 kid，
 *    不刷新就意味着一轮轮转 = 全区 401。
 * 4. **exp / nbf / iss / aud 全查**。少查 aud 会让「给别的服务的 token」也能进来。
 */

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { AuthConfig, JsonWebKeySet, Jwk } from '../config.js';
import type { Principal } from './principal.js';

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface JwtClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  sub?: string;
  [k: string]: unknown;
}

export class JwtError extends Error {
  override readonly name = 'JwtError';
}

const DEFAULT_ALGS = ['RS256', 'ES256'];
const JWKS_TTL_MS = 5 * 60_000;

function b64urlDecode(part: string): Buffer {
  const pad = part.length % 4 === 0 ? '' : '='.repeat(4 - (part.length % 4));
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function b64urlJson<T>(part: string): T {
  try {
    return JSON.parse(b64urlDecode(part).toString('utf8')) as T;
  } catch {
    throw new JwtError('token 段不是合法 base64url JSON');
  }
}

function algToNode(alg: string): { name: string; dsaEncoding?: 'ieee-p1363' } {
  switch (alg) {
    case 'RS256':
      return { name: 'RSA-SHA256' };
    case 'RS384':
      return { name: 'RSA-SHA384' };
    case 'RS512':
      return { name: 'RSA-SHA512' };
    case 'ES256':
      return { name: 'SHA256', dsaEncoding: 'ieee-p1363' };
    case 'ES384':
      return { name: 'SHA384', dsaEncoding: 'ieee-p1363' };
    default:
      throw new JwtError(`不支持的算法 ${alg}`);
  }
}

interface JwksCache {
  keys: Jwk[];
  fetchedAt: number;
}

export interface JwtAuthenticatorOptions extends NonNullable<AuthConfig['jwt']> {
  /** 测试注入：替换 JWKS 拉取 */
  fetchJwks?: (url: string) => Promise<JsonWebKeySet>;
}

export interface JwtAuthenticator {
  verify(token: string): Promise<Principal>;
}

export function createJwtAuthenticator(opts: JwtAuthenticatorOptions): JwtAuthenticator {
  const algs = new Set(opts.algorithms ?? DEFAULT_ALGS);
  const tenantClaim = opts.tenantClaim ?? 'tenant';
  const agentsClaim = opts.agentsClaim ?? 'agents';
  let cache: JwksCache | undefined;

  async function loadJwks(force: boolean): Promise<Jwk[]> {
    if (opts.jwks) return opts.jwks.keys;
    if (!opts.jwksUrl) throw new JwtError('配置里既没有 jwks 也没有 jwksUrl');
    if (!force && cache && Date.now() - cache.fetchedAt < JWKS_TTL_MS) return cache.keys;

    const fetcher =
      opts.fetchJwks ??
      (async (url: string) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
        if (!res.ok) throw new JwtError(`拉取 JWKS 失败：HTTP ${res.status}`);
        return (await res.json()) as JsonWebKeySet;
      });
    const set = await fetcher(opts.jwksUrl);
    if (!Array.isArray(set.keys) || set.keys.length === 0) {
      throw new JwtError('JWKS 是空的');
    }
    cache = { keys: set.keys, fetchedAt: Date.now() };
    return set.keys;
  }

  function pickKey(keys: Jwk[], kid: string | undefined, alg: string): Jwk {
    const candidates: Jwk[] = keys.filter((k) => {
      const use = (k as { use?: string }).use;
      if (use !== undefined && use !== 'sig') return false;
      const kty = k.kty;
      if (alg.startsWith('RS')) return kty === 'RSA';
      if (alg.startsWith('ES')) return kty === 'EC';
      return false;
    });
    if (candidates.length === 0) throw new JwtError('JWKS 里没有与该算法匹配的密钥');
    const byKid = kid === undefined ? undefined : candidates.find((k) => k.kid === kid);
    if (byKid) return byKid;
    // 没声明 kid 且只有一把 ⇒ 就用它（很多自建 IdP 不写 kid）
    if (kid === undefined && candidates.length === 1) return candidates[0] as Jwk;
    throw new JwtError(
      kid === undefined ? 'JWKS 有多把密钥但 token 没带 kid' : `找不到 kid=${kid}`,
    );
  }

  return {
    async verify(token: string): Promise<Principal> {
      const parts = token.split('.');
      if (parts.length !== 3) throw new JwtError('token 不是三段式');
      const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
      const header = b64urlJson<JwtHeader>(rawHeader);
      const alg = header.alg ?? '';
      if (!algs.has(alg)) throw new JwtError(`算法 ${alg || '(空)'} 不在白名单里`);
      const nodeAlg = algToNode(alg);

      const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, 'utf8');
      const signature = b64urlDecode(rawSig);
      const tryVerify = (jwks: Jwk[]): boolean => {
        const jwk = pickKey(jwks, header.kid, alg);
        // `never` 是为了跨过「Jwk 结构面 vs 平台 JsonWebKey 类型」的差异：
        // 运行期只读 kty / n / e / crv / x / y 这几个字段，结构面对得上。
        const key = createPublicKey({ key: jwk as never, format: 'jwk' });
        return cryptoVerify(
          nodeAlg.name,
          signingInput,
          nodeAlg.dsaEncoding ? { key, dsaEncoding: nodeAlg.dsaEncoding } : key,
          signature,
        );
      };

      let ok = tryVerify(await loadJwks(false));
      if (!ok && opts.jwksUrl) {
        // 可能是轮转后的新 kid：强制刷一次再验（只重试一次，不做循环）
        ok = tryVerify(await loadJwks(true));
      }
      if (!ok) throw new JwtError('签名不匹配');

      const claims = b64urlJson<JwtClaims>(rawPayload);
      const now = Math.floor(Date.now() / 1000);
      if (claims.iss !== opts.issuer) throw new JwtError(`iss 不匹配：${String(claims.iss)}`);
      const auds = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
      if (!auds.includes(opts.audience)) throw new JwtError('aud 不匹配');
      if (typeof claims.exp !== 'number' || claims.exp <= now) throw new JwtError('token 已过期');
      if (typeof claims.nbf === 'number' && claims.nbf > now + 30) {
        throw new JwtError('token 还没生效（nbf）');
      }

      const tenant = claims[tenantClaim];
      if (typeof tenant !== 'string' || tenant.length === 0) {
        throw new JwtError(`claims 里缺 ${tenantClaim}`);
      }
      const agentsRaw = claims[agentsClaim];
      const agentIds = Array.isArray(agentsRaw) ? agentsRaw.map((x) => String(x)) : undefined;

      return {
        subject: typeof claims.sub === 'string' ? claims.sub : 'unknown',
        tenant,
        ...(agentIds ? { agentIds } : {}),
        roles: Array.isArray(claims.roles) ? claims.roles.map((x) => String(x)) : ['member'],
        via: 'jwt',
      };
    },
  };
}
