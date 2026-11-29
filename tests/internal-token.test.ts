/**
 * P0-4：内部凭据可配置。
 *
 * 之前 `internalToken` 是 `randomBytes(32)`，只在内存里、**没有任何配置项**。
 * 意图层 dispatch 回打的是 `server.publicUrl`：多副本时 LB 可能把这条请求转到
 * **别的副本**，而那个副本的随机 token 不同 ⇒ 必然 401（表现为「意图入口时好时坏、
 * A2A 直连正常」）。跨副本部署必须能固定它。
 *
 * 这里钉三件事：读 env、固定值被采用、它确实能当内部身份通过鉴权（错的不能）。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { rpc, startService, textParams } from './helpers.js';

const saved = process.env.AGENTIA_INTERNAL_TOKEN;
after(() => {
  if (saved === undefined) delete process.env.AGENTIA_INTERNAL_TOKEN;
  else process.env.AGENTIA_INTERNAL_TOKEN = saved;
});

test('AGENTIA_INTERNAL_TOKEN 被采用；太短则启动期失败', async () => {
  process.env.AGENTIA_INTERNAL_TOKEN = 'fixed-internal-token-0123456789';
  const svc = await startService();
  try {
    assert.equal(svc.ctx.internalToken, 'fixed-internal-token-0123456789');
  } finally {
    await svc.close();
  }

  process.env.AGENTIA_INTERNAL_TOKEN = 'short';
  await assert.rejects(
    () => startService(),
    /AGENTIA_INTERNAL_TOKEN 至少 16 个字符/,
    '过短的内部凭据必须在启动期拒绝，而不是静默接受',
  );
});

test('内部凭据能过鉴权；错的内部凭据回 401（不是放行）', async () => {
  process.env.AGENTIA_INTERNAL_TOKEN = 'fixed-internal-token-0123456789';
  const svc = await startService({ apikey: true });
  try {
    const ok = await rpc({
      base: svc.base,
      path: '/agents/report/a2a',
      method: 'message/send',
      params: textParams('内部调用：看看发票'),
      headers: {
        'x-internal-token': 'fixed-internal-token-0123456789',
        'x-internal-tenant': 'eval-acme',
      },
    });
    assert.equal(ok.status, 200, '正确的内部凭据应通过（且以内部身份记账）');

    const wrong = await rpc({
      base: svc.base,
      path: '/agents/report/a2a',
      method: 'message/send',
      params: textParams('伪造的内部调用'),
      headers: { 'x-internal-token': 'wrong-internal-token-000000' },
    });
    assert.equal(wrong.status, 401, '错的内部凭据不能当身份用');
  } finally {
    await svc.close();
  }
});
