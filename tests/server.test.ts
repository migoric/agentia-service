/**
 * 宿主与挂载判据（ADR §7 的 1 / 18 / 21 / 22）。
 *
 * 判据 22 是这里最要紧的一条：`POST /tasks` 必须**立刻**回 202。
 * 引擎 handler 是通过 `onRequest` 钩子 + `reply.hijack()` 挂进来的；
 * 如果换成 `app.all('/*')`，带 body 的 POST 会**静默挂住**（无异常、无日志），
 * 只有真的打一次并且计时才能发现。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Started } from './helpers.js';
import { startService } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService();
});

after(async () => {
  await svc.close();
});

test('判据 1：/healthz 带引擎读数，/readyz 只在真能接单时 200', async () => {
  const health = await fetch(`${svc.base}/healthz`);
  assert.equal(health.status, 200);
  const body = (await health.json()) as Record<string, unknown>;
  // 引擎的 healthz 形状：活着 + 在飞/挂起读数（不是只有 ok:true）
  assert.equal(body.ok, true);
  assert.ok(
    'inFlight' in body || 'inflight' in body,
    `healthz 应带在飞读数：${JSON.stringify(body)}`,
  );

  const ready = await fetch(`${svc.base}/readyz`);
  assert.equal(ready.status, 200);
  assert.equal(((await ready.json()) as { ok: boolean }).ok, true);
});

test('判据 18：语料里没有的路径回 JSON 错误，不是 HTML 错误页', async () => {
  const res = await fetch(`${svc.base}/nope`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  const body = (await res.json()) as { error?: string };
  assert.match(body.error ?? '', /路径不存在/);
});

test('判据 21：agent-card 两处可达，含协议版本与技能清单', async () => {
  const root = await fetch(`${svc.base}/.well-known/agent-card.json`);
  assert.equal(root.status, 200);
  const card = (await root.json()) as Record<string, unknown>;
  assert.equal(typeof card.name, 'string');
  assert.match(String(card.protocolVersion), /^\d+\.\d+\.\d+$/);
  assert.ok(Array.isArray(card.skills) && (card.skills as unknown[]).length > 0, 'card 必须带技能');

  const perAgent = await fetch(`${svc.base}/agents/billing/.well-known/agent-card.json`);
  assert.equal(perAgent.status, 200);
  const bcard = (await perAgent.json()) as Record<string, unknown>;
  assert.notEqual(bcard.name, card.name, 'per-agent card 不能和根 card 混成同一个');

  const list = await fetch(`${svc.base}/agents`);
  assert.equal(list.status, 200);
  const agents = (await list.json()) as { agents: Array<{ id: string }> };
  assert.deepEqual(agents.agents.map((a) => a.id).sort(), ['billing', 'report']);
});

test('判据 22：POST /tasks 立刻回 202（不挂住）', async () => {
  const t0 = process.hrtime.bigint();
  const res = await fetch(`${svc.base}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // 引擎的异步提交体是 `{ input, idempotencyKey?, options? }`（`input` 可以是
    // string / messages / `{prompt}`）—— 不是裸 `{prompt}`
    body: JSON.stringify({ input: { prompt: '给个异步任务' } }),
    signal: AbortSignal.timeout(15_000),
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  // 先读文本再断言：把 `await res.text()` 写进断言消息会让 body 被消费掉（不可重读）
  const text = await res.text();
  assert.equal(res.status, 202, `期望 202，收到 ${res.status}：${text}`);
  const body = JSON.parse(text) as { taskId?: string };
  assert.ok(body.taskId, '202 必须带回 taskId，否则客户端无从查询');
  assert.ok(ms < 800, `提交必须立刻返回，实测 ${ms.toFixed(1)}ms`);
});

test('判据 22b：带 body 的 POST 一条都没被挂住（/run、/a2a 都试一遍）', async () => {
  const run = await fetch(`${svc.base}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '你好' }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(run.status, 200);
  const out = (await run.json()) as { status?: string };
  assert.equal(out.status, 'succeeded');

  const a2a = await fetch(`${svc.base}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: '1',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: '你好' }] } },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(a2a.status, 200);
});

test('draining 时 /readyz 立刻 503（摘流量靠它，不靠连接被重置）', async () => {
  const svc2 = await startService();
  try {
    assert.equal((await fetch(`${svc2.base}/readyz`)).status, 200);
    svc2.svc.markDraining();
    const res = await fetch(`${svc2.base}/readyz`);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { ok: boolean; detail?: string };
    assert.equal(body.ok, false);
    // /healthz 仍然 200：活着 ≠ 能接单，两只探针语义不同
    assert.equal((await fetch(`${svc2.base}/healthz`)).status, 200);
  } finally {
    await svc2.close();
  }
});
