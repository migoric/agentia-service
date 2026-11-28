/**
 * 租户配额（ADR 判据 13）。
 *
 * 这段代码修的是最难发现的一类缺口：`TenantContext.quota` 这个字段**一直存在**，
 * 注释写着「租户级预算上限」，而 `assemble.ts` 从来没给它赋过值 —— 于是所有租户
 * 都没有上限，且没有任何地方会报错。同一个形状的坑在 `EvalCase.route` 上也踩过一次。
 *
 * 所以这里的断言不看「有没有这个字段」，看**解析出来的 options 到底有没有带上预算**：
 * `resolveRunOptions` 的返回值是引擎唯一认的那份东西。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Principal } from '../src/auth/principal.ts';
import { makeResolveRunOptions } from '../src/tenant/resolve.ts';

function principal(tenant: string, agentIds?: string[]): Principal {
  return {
    subject: `s-${tenant}`,
    tenant,
    ...(agentIds !== undefined ? { agentIds } : {}),
    roles: ['user'],
    via: 'apikey',
  };
}

/** 假的 IncomingMessage：`resolveRunOptions` 不用它，只是签名要求 */
const req = {} as never;

function resolve(
  ctx: Parameters<typeof makeResolveRunOptions>[0],
  p: Principal,
): Promise<{ maxCostUsd?: number; maxTotalTokens?: number; labels?: Record<string, string> }> {
  const fn = makeResolveRunOptions(ctx);
  return fn(req, { route: 'run', principal: p }) as Promise<{
    maxCostUsd?: number;
    maxTotalTokens?: number;
    labels?: Record<string, string>;
  }>;
}

const BASE = { defaultAgentId: 'report', defaultPromptVersion: 'v1' };

test('评测租户不配也有保守默认 —— 跑飞了只有账单、没有告警', async () => {
  const opts = await resolve(BASE, principal('eval-nightly'));
  assert.equal(opts.maxCostUsd, 0.5);
  assert.equal(opts.maxTotalTokens, 200_000);
  assert.equal(opts.labels?.tenant, 'eval-nightly', '标签仍要进 trace（配额与归因是两件事）');
});

test('线上租户没有评测那档默认（否则等于给所有租户加了 0.5 美元的顶）', async () => {
  const opts = await resolve(BASE, principal('acme'));
  assert.equal(opts.maxCostUsd, undefined);
  assert.equal(opts.maxTotalTokens, undefined);
});

test('显式按租户配的配额生效，且与默认取更严者', async () => {
  const tight = await resolve(
    { ...BASE, tenantQuotas: { 'eval-nightly': { maxCostUsd: 0.1 } } },
    principal('eval-nightly'),
  );
  assert.equal(tight.maxCostUsd, 0.1, '显式配的比默认更严 ⇒ 生效');
  assert.equal(tight.maxTotalTokens, 200_000, '没配的那一维仍走评测默认');

  const loose = await resolve(
    { ...BASE, tenantQuotas: { 'eval-nightly': { maxCostUsd: 5 } } },
    principal('eval-nightly'),
  );
  assert.equal(loose.maxCostUsd, 0.5, '显式配得更松也不能盖掉默认 —— 否则评测默认形同虚设');

  const acme = await resolve(
    { ...BASE, tenantQuotas: { acme: { maxCostUsd: 2, maxTotalTokens: 10_000 } } },
    principal('acme'),
  );
  assert.equal(acme.maxCostUsd, 2);
  assert.equal(acme.maxTotalTokens, 10_000);
});

test('评测前缀可改：`bench-` 这类租户名不该被 `eval-` 写死', async () => {
  const asBench = await resolve({ ...BASE, evalTenantPrefix: 'bench-' }, principal('bench-suite'));
  assert.equal(asBench.maxCostUsd, 0.5);

  // 换了前缀之后 `eval-` 就是普通租户了 —— 不是「两个都算」
  const asPlain = await resolve({ ...BASE, evalTenantPrefix: 'bench-' }, principal('eval-x'));
  assert.equal(asPlain.maxCostUsd, undefined);
});

test('无权访问该 agent 时仍先拒（配额不该成为绕过授权的路径）', async () => {
  // 拒绝走的是引擎的 HttpException（`status` 是它唯一稳定的字段）：断言状态码而不是
  // 文案 —— 文案会随措辞调整而变，403 不会
  await assert.rejects(
    () => resolve(BASE, principal('eval-x', ['billing'])),
    (err: unknown) => {
      assert.equal((err as { status?: number }).status, 403);
      return true;
    },
  );
});
