/**
 * P0-3：停机排空必须覆盖**所有** agent 与**同步 run**。
 *
 * 原来的 `drain()` 只排 `engineHandler`（绑默认 agent 的 runner）+ 重载换下来的 runner：
 * - 非默认 agent（`billing`）的 runner 从来没被 drain —— 停机时它的在飞任务被直接切断；
 * - OpenAI 端点与意图层 router 走 `app.run()`，根本不经过 runner —— `runner.drain()`
 *   不知道它们存在，日志却写着「引擎已排空」。
 *
 * 用 mock 模型的「慢」标记（`MOCK_SLOW_MS`，缺省 3s）造一个真实在飞任务。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { rpc, type Started, startService, textParams } from './helpers.js';

const SLOW_TEXT = '慢一点，帮我看看这张发票';

test('非默认 agent 的在飞任务：drain 会等它跑完，而不是切断', async () => {
  const svc = await startService();
  try {
    const r = await rpc({
      base: svc.base,
      path: '/agents/billing/a2a',
      method: 'message/send',
      params: { ...textParams(SLOW_TEXT), configuration: { blocking: false } },
    });
    assert.equal(r.status, 200);
    const taskId = String(r.result?.id ?? '');
    assert.ok(taskId.length > 0);

    // 确认它真的还在跑（不是已经完成的假在飞）
    const before = await svc.ctx.registry.get('billing')?.runner.poll(taskId);
    assert.ok(before && before.status !== 'succeeded', `任务应仍在跑，实际 ${before?.status}`);

    svc.svc.markDraining();
    const drained = await svc.svc.drain({ timeoutMs: 10_000 });
    assert.equal(drained, true, 'drain 应返回 true');

    const rec = await svc.ctx.registry.get('billing')?.runner.poll(taskId);
    assert.equal(rec?.status, 'succeeded', '停机排空后任务应已完成（不是被切断）');
  } finally {
    await svc.close();
  }
});

test('停机后 A2A 返回 503（可重试），而不是 -32603「内部错误」', async () => {
  const svc = await startService();
  try {
    svc.svc.markDraining();
    const r = await rpc({
      base: svc.base,
      path: '/agents/report/a2a',
      method: 'message/send',
      params: textParams('随便问问'),
    });
    assert.equal(r.status, 503);

    // OpenAI 端点同一条语义
    const oa = await fetch(`${svc.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'report', messages: [{ role: 'user', content: '随便' }] }),
    });
    assert.equal(oa.status, 503);
  } finally {
    await svc.close();
  }
});

test('同步 run（OpenAI 端点）也进在飞账本：drain 等它，不掐断', async () => {
  const svc = await startService();
  try {
    const pending = fetch(`${svc.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'report',
        messages: [{ role: 'user', content: SLOW_TEXT }],
      }),
    });
    // 等它真的进到在飞账本（模型调用是慢的）
    const deadline = Date.now() + 2_000;
    while (svc.ctx.syncInFlight === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(svc.ctx.syncInFlight, 1, 'OpenAI 端点的同步 run 应被登记');

    svc.svc.markDraining();
    const drained = await svc.svc.drain({ timeoutMs: 10_000 });
    assert.equal(drained, true);

    const res = await pending;
    assert.equal(res.status, 200, '在飞的同步 run 应正常拿到结果，而不是连接被掐断');
    assert.equal(svc.ctx.syncInFlight, 0);
  } finally {
    await svc.close();
  }
});
