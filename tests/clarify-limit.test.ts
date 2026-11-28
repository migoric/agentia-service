/**
 * P1：`intent.maxClarifyTurns` 是**硬上限**，不是提示词里的一句话。
 *
 * 之前的实现只把数字拼进 system prompt（`router.ts`），代码里没有计数：模型想多问
 * 几轮就多问几轮，而 `config.ts` 的注释写的是「澄清硬上限；超过就给候选列表不再猜」。
 *
 * 用 mock 模型的「无覆盖领域」分支造一个**不派单、只回答**的轮次（含「天气」时
 * 意图层拒绝派发）—— 这样每轮都会落进 router 会话，正好当计数器。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { messageTextOf, rpc, type Started, startService, textParams } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService({
    config: (c) => {
      c.intent = { enabled: true, maxClarifyTurns: 1, dispatchTimeoutMs: 8_000 };
    },
  });
});

after(async () => {
  await svc.close();
});

test('第 2 轮不再调模型：直接列候选并标 clarify_limit', async () => {
  const contextId = 'ctx-clarify-hard-cap';
  const first = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('今天天气怎么样', { contextId }),
  });
  assert.equal(first.status, 200);
  const firstText = messageTextOf(first.result);
  assert.match(firstText, /办不了/, '第一轮应停在「无覆盖」回答（不派单）');

  const second = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('那明天呢', { contextId }),
  });
  assert.equal(second.status, 200);
  const text = messageTextOf(second.result);
  assert.match(text, /已经问了 1 轮/, `应给出候选列表，实际：${text}`);
  assert.match(text, /report/, '候选里应包含可派发的 agent id');

  const meta = second.result?.metadata as { dispatch?: { reason?: string }; candidates?: string[] };
  assert.equal(meta.dispatch?.reason, 'clarify_limit');
  assert.deepEqual(meta.candidates, ['report', 'billing']);
});

test('换一个 contextId 不受影响（上限按会话算，不是全局）', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('今天天气怎么样', { contextId: 'ctx-clarify-other' }),
  });
  assert.equal(r.status, 200);
  assert.match(messageTextOf(r.result), /办不了/);
});
