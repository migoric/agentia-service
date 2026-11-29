/**
 * 配置层判据：**逻辑不是装配**（ADR D8）。
 *
 * 这里测的不是「能不能跑」，而是「装错的时候会不会安静地跑起来」——
 * 后者才是要命的失败形态。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, expandEnv, parseConfig } from '../src/config.js';

const minimal = {
  server: { port: 8080, host: '0.0.0.0' },
  store: { dsn: 'memory' },
  agents: [{ id: 'report', default: true }],
};

test('最小配置可以解析，publicUrl 由 host:port 推出', () => {
  const c = parseConfig(minimal);
  assert.equal(c.server.publicUrl, 'http://0.0.0.0:8080');
  assert.equal(c.auth.mode, 'none');
});

for (const key of ['when', 'if', 'steps', 'onError', 'retry', 'loop']) {
  test(`出现逻辑键 "${key}" 时拒载，且报错带位置`, () => {
    const bad = structuredClone(minimal) as Record<string, unknown>;
    const firstAgent = (bad.agents as Array<Record<string, unknown>>)[0];
    if (!firstAgent) throw new Error('测试前提不成立：agents[0] 不存在');
    firstAgent[key] = 'x';
    assert.throws(
      () => parseConfig(bad),
      (err: unknown) =>
        err instanceof ConfigError &&
        err.message.includes(`"${key}"`) &&
        err.message.includes('agents[0]'),
    );
  });
}

test('逻辑键嵌套好几层也能抓到（不是只看顶层）', () => {
  const bad = { ...minimal, intent: { enabled: true, extra: { deep: [{ switch: 'x' }] } } };
  assert.throws(() => parseConfig(bad), /"switch"/);
});

test('端口可以来自环境变量（容器里 PORT 是事实标准）', () => {
  process.env.AGENTIA_TEST_PORT = '18080';
  const c = parseConfig({
    ...minimal,
    server: { port: '${env:AGENTIA_TEST_PORT}', host: '0.0.0.0' },
  });
  assert.equal(c.server.port, 18080);
  // 展开后不是数字 ⇒ 同样拒载，且报错里给的是**原始值**（否则看不出是哪个 env 的锅）
  process.env.AGENTIA_TEST_PORT = 'not-a-port';
  assert.throws(
    () =>
      parseConfig({ ...minimal, server: { port: '${env:AGENTIA_TEST_PORT}', host: '0.0.0.0' } }),
    /server\.port 必须是 1\.\.65535 的整数/,
  );
  delete process.env.AGENTIA_TEST_PORT;
});

test('端口不合法时说清收到什么', () => {
  assert.throws(
    () => parseConfig({ ...minimal, server: { port: 99999, host: '0.0.0.0' } }),
    /server\.port 必须是 1\.\.65535/,
  );
});

test('agents 为空 / 重复 id / 多个 default 都拒载', () => {
  assert.throws(() => parseConfig({ ...minimal, agents: [] }), /非空数组/);
  assert.throws(
    () => parseConfig({ ...minimal, agents: [{ id: 'a' }, { id: 'a' }] }),
    /重复 id：a/,
  );
  assert.throws(
    () =>
      parseConfig({
        ...minimal,
        agents: [
          { id: 'a', default: true },
          { id: 'b', default: true },
        ],
      }),
    /只能有一个/,
  );
});

test('intent.agentId 与业务 agent 同名时拒载（意图层不是可派发目标）', () => {
  assert.throws(() => parseConfig({ ...minimal, intent: { agentId: 'report' } }), /同名/);
});

test('apikey 模式下 key 太短 / 缺 tenant / 重复都拒载', () => {
  const mk = (apiKeys: unknown) => ({ ...minimal, auth: { mode: 'apikey', apiKeys } });
  assert.throws(() => parseConfig(mk([])), /非空数组/);
  assert.throws(() => parseConfig(mk([{ key: 'short', tenant: 't' }])), /≥ 8 字符/);
  assert.throws(() => parseConfig(mk([{ key: 'long-enough-key', tenant: '' }])), /tenant/);
  assert.throws(
    () =>
      parseConfig(
        mk([
          { key: 'abcdefgh', tenant: 'a' },
          { key: 'abcdefgh', tenant: 'b' },
        ]),
      ),
    /重复的 key/,
  );
});

test('jwt 模式缺 issuer / audience / jwks 都拒载', () => {
  const mk = (jwt: unknown) => ({ ...minimal, auth: { mode: 'jwt', jwt } });
  assert.throws(() => parseConfig(mk({})), /issuer/);
  assert.throws(() => parseConfig(mk({ issuer: 'i', audience: 'a' })), /jwksUrl 或内联 jwks/);
});

test('${env:NAME} 展开：缺变量时明确报错，不静默变空', () => {
  assert.throws(() => expandEnv('${env:AGENTIA_TEST_NOPE}'), /没有值/);
  process.env.AGENTIA_TEST_YES = 'v';
  assert.equal(expandEnv('x-${env:AGENTIA_TEST_YES}'), 'x-v');
  delete process.env.AGENTIA_TEST_YES;
});

test('limits 只认白名单键，非整数拒载', () => {
  const c = parseConfig({ ...minimal, limits: { concurrency: 4, maxQueued: 8 } });
  assert.deepEqual(c.limits, { concurrency: 4, maxQueued: 8 });
  assert.throws(
    () => parseConfig({ ...minimal, limits: { concurrency: 1.5 } }),
    /concurrency 必须是 ≥ 0 的整数/,
  );
});

test('limits.tenantQuotas：按租户配额可配，坏值与陌生键都拒载', () => {
  const c = parseConfig({
    ...minimal,
    limits: {
      tenantQuotas: { 'eval-nightly': { maxCostUsd: 0.2 }, acme: { maxTotalTokens: 5000 } },
      evalTenantPrefix: 'eval-',
    },
  });
  assert.deepEqual(c.limits?.tenantQuotas, {
    'eval-nightly': { maxCostUsd: 0.2 },
    acme: { maxTotalTokens: 5000 },
  });
  assert.equal(c.limits?.evalTenantPrefix, 'eval-');

  // 拼错的键如果被静默忽略，配额就静默消失了 —— 那比没配更危险（人以为配了）
  assert.throws(
    () => parseConfig({ ...minimal, limits: { tenantQuotas: { acme: { maxCost: 1 } } } }),
    /不认识 "maxCost"/,
  );
  assert.throws(
    () => parseConfig({ ...minimal, limits: { tenantQuota: {} } }),
    /limits 不认识 "tenantQuota"/,
  );
  assert.throws(
    () => parseConfig({ ...minimal, limits: { tenantQuotas: { acme: { maxCostUsd: 0 } } } }),
    /必须是正数/,
  );
  // 空对象等于没配：保留它会让「这个租户被显式配过」变成假信号
  const empty = parseConfig({ ...minimal, limits: { tenantQuotas: { acme: {} } } });
  assert.equal(empty.limits?.tenantQuotas, undefined);
});

test('limits.maxQueued 必须配有限的 concurrency（否则引擎里静默失效）', () => {
  // 配了 maxQueued 但不配 concurrency ⇒ 排队深度恒 0 ⇒ 闸永不触发。
  // 引擎已改为构造期抛错，这里在配置层提前给出带位置的错误。
  assert.throws(
    () => parseConfig({ ...minimal, limits: { maxQueued: 16 } }),
    /maxQueued 需要同时配有限的 limits.concurrency/,
  );
  // 配对了就能过；0 = 不限，也不需要 concurrency
  const ok = parseConfig({ ...minimal, limits: { concurrency: 8, maxQueued: 16 } });
  assert.equal(ok.limits?.maxQueued, 16);
  const unlimited = parseConfig({ ...minimal, limits: { maxQueued: 0 } });
  assert.equal(unlimited.limits?.maxQueued, 0);
});
