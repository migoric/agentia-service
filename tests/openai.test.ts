/**
 * OpenAI 兼容端点。
 *
 * 这条路的验收点不是「像不像 OpenAI」，而是**两个语义转换有没有丢东西**：
 *
 * 1. `model` 字段要能选 agent（客户端只会填它认识的模型名）；
 * 2. 客户端的 `system` 不能静默丢掉 —— 丢了以后用户只会觉得「模型不听话」。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { toAgentMessages } from '../src/server/routes-openai.js';
import type { Started } from './helpers.js';
import { startService } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService();
});

after(async () => {
  await svc.close();
});

test('/v1/models 列出可路由的 agent（很多客户端启动时先拉这个）', async () => {
  const res = await fetch(`${svc.base}/v1/models`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { object: string; data: Array<{ id: string }> };
  assert.equal(body.object, 'list');
  assert.deepEqual(body.data.map((d) => d.id).sort(), ['billing', 'report']);
});

test('非流式：model 能选 agent，返回标准 chat.completion 形状', async () => {
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'billing',
      messages: [{ role: 'user', content: '这张发票多少钱' }],
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    object: string;
    model: string;
    choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
    usage: { total_tokens: number };
    agentia: { runId: string };
  };
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'billing');
  assert.equal(body.choices[0]?.message.role, 'assistant');
  assert.match(body.choices[0]?.message.content ?? '', /\[billing\]/);
  assert.equal(body.choices[0]?.finish_reason, 'stop');
  assert.ok(body.usage.total_tokens > 0);
  assert.ok(body.agentia.runId.length > 0, '要把引擎侧 runId 带出来，便于对账');
});

test('不认识的 model 落回默认 agent（客户端只会填它认识的模型名）', async () => {
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: '你好' }],
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { model: string };
  assert.equal(body.model, 'report', '应落回 default agent');
});

test('stream:true 出合法 SSE（delta → finish → [DONE]）', async () => {
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'billing',
      stream: true,
      messages: [{ role: 'user', content: '流式问一句' }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(res.headers.get('content-length'), null, 'SSE 不能有 content-length');

  const text = await res.text();
  const frames = text
    .split('\n\n')
    .map((f) => f.trim())
    .filter(Boolean);
  assert.ok(
    frames.some((f) => f === 'data: [DONE]'),
    '必须以 [DONE] 收口',
  );

  const chunks = frames
    .filter((f) => f.startsWith('data: {'))
    .map((f) => JSON.parse(f.slice(6)) as Record<string, unknown>);
  assert.ok(chunks.length >= 2, `至少 delta + finish 两块，收到 ${chunks.length}`);
  assert.equal(chunks[0]?.object, 'chat.completion.chunk');
  const last = chunks[chunks.length - 1] as {
    choices?: Array<{ finish_reason?: string }>;
  };
  assert.equal(last.choices?.[0]?.finish_reason, 'stop');
});

test('messages 为空时 400（不做「空跑一次模型」）', async () => {
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'report', messages: [] }),
  });
  assert.equal(res.status, 400);
});

test('客户端的 system 被并进第一条 user（不是静默丢掉）', () => {
  const msgs = toAgentMessages([
    { role: 'system', content: '你是一只猫' },
    { role: 'user', content: '你好' },
    { role: 'user', content: '今天吃什么' },
  ]);
  // 连续同角色要合并：模型厂商的角色交替校验会拒绝 user,user
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.role, 'user');
  assert.match(String(msgs[0]?.content), /【背景】你是一只猫/);
  assert.match(String(msgs[0]?.content), /今天吃什么/);
});
