/**
 * P1：意图入口返回的 metadata 必须带**被派单任务**的读数。
 *
 * 意图入口返回的是 `Message`（不是 `Task`），它的 metadata 是手工拼的 —— 原来只放了
 * router 自己那次 run 的 `usage`，被派单子任务的用量与 `toolCalls` 一个都没带。
 * harness 的 `eval --remote` / `rsi --remote` 读的就是这两个字段，于是：
 * 成本只记调度成本、技能归因恒为空，而报告看起来完全正常。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { rpc, type Started, startService, textParams } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService();
});

after(async () => {
  await svc.close();
});

test('派单成功时 metadata 带 task 的 usage / toolCalls，并标明来源', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('帮我查一下上周的销售数据', { contextId: 'ctx-intent-readings' }),
  });
  assert.equal(r.status, 200);
  const meta = r.result?.metadata as
    | {
        taskId?: string;
        routedTo?: string;
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        usageSource?: string;
        toolCalls?: unknown[];
        routerUsage?: { totalTokens?: number };
        dispatch?: { status?: string; agentId?: string };
      }
    | undefined;
  assert.ok(meta, '应有 metadata');
  assert.ok(meta.taskId && meta.taskId.length > 0, '应带被派单任务的 taskId');
  assert.equal(meta.routedTo, 'report', 'mock 会派给清单第一个 agent');

  assert.equal(meta.usageSource, 'task', '有任务时 usage 必须取任务的，不是 router 的');
  assert.ok(meta.usage, '应带 usage');
  assert.ok((meta.usage.totalTokens ?? 0) > 0, 'mock 会报 token 用量');
  assert.ok(Array.isArray(meta.toolCalls), 'toolCalls 应是数组（跑了但没调能力就是空数组）');
  assert.ok(meta.routerUsage, '调度成本单独留一份，便于把两层成本分开看');
});

test('没派出去（无覆盖领域）时 usageSource 标 router，不冒充任务成本', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('今天天气怎么样', { contextId: 'ctx-intent-no-task' }),
  });
  assert.equal(r.status, 200);
  const meta = r.result?.metadata as { usageSource?: string; taskId?: string } | undefined;
  assert.equal(meta?.usageSource, 'router');
  assert.equal(meta?.taskId, undefined);
});
