/**
 * 发现性接口必须按 `agentIds` 过滤。
 *
 * `/agents`、`/agents/<id>/.well-known/agent-card.json`、`/v1/models` 都是一份
 * **能力目录**（名字、描述、技能清单）。不过滤时，一把只能访问 billing 的 key
 * 也能把别的 agent 枚举出来 —— A2A 路由已经按 `agentIds` 授权，这三条曾是漏网的。
 *
 * 口径与 A2A 一致：看不见的 agent 与不存在回**同一个** 404，不给探测信号。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Started, startService, TEST_API_KEY } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService({ apikey: true });
});

after(async () => {
  await svc.close();
});

const restricted = { authorization: 'Bearer billing-only-key-123' };
const full = { authorization: `Bearer ${TEST_API_KEY}` };

test('受限凭据：/agents 只列它能访问的 agent，默认 agent 不可见时为 null', async () => {
  const res = await fetch(`${svc.base}/agents`, { headers: restricted });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    default: string | null;
    agents: Array<{ id: string }>;
  };
  assert.deepEqual(
    body.agents.map((a) => a.id),
    ['billing'],
  );
  // 默认 agent 是 report，落在凭据范围外 ⇒ 不能报出去
  assert.equal(body.default, null);
});

test('受限凭据：别人的 agent-card 回 404（与「不存在」同码）', async () => {
  const res = await fetch(`${svc.base}/agents/report/.well-known/agent-card.json`, {
    headers: restricted,
  });
  assert.equal(res.status, 404);

  const root = await fetch(`${svc.base}/.well-known/agent-card.json`, { headers: restricted });
  assert.equal(root.status, 404, '根路径卡片指向默认 agent，也不该越过 agentIds');

  const own = await fetch(`${svc.base}/agents/billing/.well-known/agent-card.json`, {
    headers: restricted,
  });
  assert.equal(own.status, 200);
});

test('受限凭据：/v1/models 只列它能访问的 agent', async () => {
  const res = await fetch(`${svc.base}/v1/models`, { headers: restricted });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    body.data.map((m) => m.id),
    ['billing'],
  );
});

test('不限范围的凭据：仍然看到全部（默认 agent 照常报出）', async () => {
  const res = await fetch(`${svc.base}/agents`, { headers: full });
  const body = (await res.json()) as { default: string | null; agents: Array<{ id: string }> };
  assert.deepEqual(body.agents.map((a) => a.id).sort(), ['billing', 'report']);
  assert.equal(body.default, 'report');
});
