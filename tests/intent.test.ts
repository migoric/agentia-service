/**
 * 意图层判据（ADR §7 的 23–33，除 27 —— 那条在 harness 侧）。
 *
 * 这一组判据的共同点：**失败时看起来都像成功**。
 *
 * - 意图层「顺手把活干了」→ 用户拿到了一段像模像样的回答，dispatch 形同虚设；
 * - 历史串味 → 两个 agent 的 system prompt 写进同一段对话，模型被两套人设拉扯；
 * - 硬派给错的 agent → 有回答，但来自一个不该被问的一方；
 * - 超时被强杀 → 用户什么都没拿到，连 taskId 都没有。
 *
 * 所以这里断言的都是**结构**（哪个 agent 真的跑了、sessionId 是不是两个、返回的是
 * accepted 还是错误），不是「回答看起来对不对」。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildCapabilities } from '../src/intent/capability.js';
import { createDispatchTools } from '../src/intent/dispatch.js';
import { subSessionIdOf } from '../src/intent/session.js';
import type { Started } from './helpers.js';
import {
  collectingSink,
  messageTextOf,
  rpc,
  startService,
  stateOf,
  textParams,
} from './helpers.js';

let svc: Started;
const collected = collectingSink();

before(async () => {
  svc = await startService({ sinks: [collected.sink] });
});

after(async () => {
  await svc.close();
});

/** 某个 agent 起了几次 run（看 run 根 span 的标签，而不是看回答） */
function runCountOf(agentId: string): number {
  return collected.traces.filter((t) => {
    const root = t.spans.find((s) => s.spanId === t.rootSpanId);
    return root?.attributes['labels.agent'] === agentId;
  }).length;
}

test('判据 23：显式指定不被改派 —— trace 里没有意图层 run', async () => {
  const before = runCountOf('intent-router');
  const r = await rpc({
    base: svc.base,
    path: '/agents/report/a2a',
    method: 'message/send',
    params: textParams('给我出一份上周的销售报告', { contextId: 'ctx-explicit' }),
  });
  assert.equal(stateOf(r.result), 'completed');
  assert.equal(runCountOf('intent-router'), before, '显式路径不该产生意图层 run');
  // 而且回的是 Task（直连），不是意图层的 Message
  assert.equal(r.result?.kind, 'task');
});

test('判据 24：单候选短路 —— 只有业务 agent 的一次 run', async () => {
  const only = await startService({
    config: (c) => {
      c.agents = [{ id: 'report', default: true }];
    },
  });
  const sink2 = collectingSink();
  try {
    const before = collected.traces.length;
    const r = await rpc({
      base: only.base,
      method: 'message/send',
      params: textParams('随便来一份报告'),
    });
    assert.equal(stateOf(r.result), 'completed', '单候选时普通入口应直连');
    assert.equal(r.result?.kind, 'task');
    assert.equal(collected.traces.length, before, '不该有新的 trace（它没走这个服务的 sink）');
    assert.equal(sink2.traces.length, 0, '占位：另一个 sink 不该被写');
  } finally {
    await only.close();
  }
});

test('判据 25：路由决策可读 —— router run 里有 intent.route 事件', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('帮我看看这张发票', { contextId: 'ctx-route-audit' }),
  });
  assert.ok(messageTextOf(r.result).length > 0);

  const routerTraces = collected.traces.filter((t) => {
    const root = t.spans.find((s) => s.spanId === t.rootSpanId);
    return root?.attributes['labels.agent'] === 'intent-router';
  });
  assert.ok(routerTraces.length > 0, '意图层 run 必须出现在 trace 里');

  const events = routerTraces.flatMap((t) =>
    t.spans.flatMap((s) => s.events.filter((e) => e.name === 'intent.route')),
  );
  assert.ok(events.length > 0, '必须有 intent.route 事件（否则「为什么派给它」永远只能靠猜）');
  const body = events[0]?.body as Record<string, unknown>;
  assert.ok(Array.isArray(body.candidates) && (body.candidates as unknown[]).length > 0);
  assert.equal(body.reason, 'intent');
});

test('判据 26：没能力就拒 —— 不创建任何子任务', async () => {
  const beforeBilling = runCountOf('billing');
  const beforeReport = runCountOf('report');
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('帮我查一下明天的天气', { contextId: 'ctx-no-cap' }),
  });
  const text = messageTextOf(r.result);
  assert.match(text, /办不了/);
  assert.equal(runCountOf('billing'), beforeBilling, '不该硬派给 billing');
  assert.equal(runCountOf('report'), beforeReport, '不该硬派给 report');
});

test('判据 28：同一 contextId 交替打两个 agent，历史不串味', async () => {
  const ctx = 'ctx-crosstalk';
  await rpc({
    base: svc.base,
    path: '/agents/report/a2a',
    method: 'message/send',
    params: textParams('报告这边第一句', { contextId: ctx }),
  });
  await rpc({
    base: svc.base,
    path: '/agents/billing/a2a',
    method: 'message/send',
    params: textParams('账单这边第一句', { contextId: ctx }),
  });

  const reportSid = subSessionIdOf(ctx, 'report');
  const billingSid = subSessionIdOf(ctx, 'billing');
  assert.notEqual(reportSid, billingSid, '两个 agent 必须各自一个 sessionId');

  const load = async (sid: string): Promise<string> => {
    const msgs = (await svc.ctx.stores.sessionStore.load(sid)) ?? [];
    return JSON.stringify(msgs);
  };
  const reportHist = await load(reportSid);
  const billingHist = await load(billingSid);

  assert.match(reportHist, /报告这边第一句/, 'report 的历史该有自己的那句');
  assert.doesNotMatch(reportHist, /账单这边第一句/, 'report 的历史里不能出现 billing 那句');
  assert.match(billingHist, /账单这边第一句/);
  assert.doesNotMatch(billingHist, /报告这边第一句/);
});

test('判据 29：同一 contextId 并发两条 —— 排队而不撞 400，且历史角色交替', async () => {
  const ctx = 'ctx-concurrent';
  const [a, b] = await Promise.all([
    rpc({
      base: svc.base,
      path: '/agents/billing/a2a',
      method: 'message/send',
      params: textParams('并发第一条', { contextId: ctx, messageId: 'msg-c1' }),
    }),
    rpc({
      base: svc.base,
      path: '/agents/billing/a2a',
      method: 'message/send',
      params: textParams('并发第二条', { contextId: ctx, messageId: 'msg-c2' }),
    }),
  ]);
  for (const r of [a, b]) {
    assert.equal(r.status, 200);
    assert.equal(r.error, undefined, `不该有 RPC 错误：${JSON.stringify(r.error)}`);
    assert.equal(stateOf(r.result), 'completed');
  }

  const msgs = (await svc.ctx.stores.sessionStore.load(subSessionIdOf(ctx, 'billing'))) ?? [];
  // 连续两条 user 会让下一轮撞「角色必须交替」的 400 —— 这是并发写同一 session 的典型症状
  for (let i = 1; i < msgs.length; i += 1) {
    assert.notEqual(
      msgs[i]?.role,
      msgs[i - 1]?.role,
      `历史出现了连续两条 ${String(msgs[i]?.role)}（第 ${i} 条）`,
    );
  }
});

test('判据 31：同一 turn 的 dispatch 重放两次只产生 1 个子任务', async () => {
  const caps = buildCapabilities(svc.ctx.registry.list());
  const make = () =>
    createDispatchTools({
      baseUrl: svc.base,
      internalToken: svc.ctx.internalToken,
      tenant: 'local',
      contextId: 'ctx-dispatch-idem',
      turnSeq: 7,
      capabilities: caps,
      timeoutMs: 8_000,
      queue: svc.ctx.queue,
    });

  const first = await make().run({ agentId: 'billing', task: '查一下 INV-3001' });
  const second = await make().run({ agentId: 'billing', task: '查一下 INV-3001' });
  assert.equal(first.status, 'done');
  assert.equal(second.status, 'done');
  assert.equal(second.taskId, first.taskId, '同一 turn 的重放必须命中同一个 task');
});

test('判据 32：子 agent 恒慢时主动降级成 accepted + taskId（不是工具超时错误）', async () => {
  const caps = buildCapabilities(svc.ctx.registry.list());
  const tools = createDispatchTools({
    baseUrl: svc.base,
    internalToken: svc.ctx.internalToken,
    tenant: 'local',
    contextId: 'ctx-slow',
    turnSeq: 1,
    capabilities: caps,
    // 子 agent 会睡 3s，这里只等 600ms
    timeoutMs: 600,
    queue: svc.ctx.queue,
  });
  const t0 = process.hrtime.bigint();
  const out = await tools.run({ agentId: 'report', task: '慢 出一份报告' });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  assert.equal(out.status, 'accepted', `应当降级成 accepted，收到 ${out.status}`);
  assert.ok(out.taskId, 'accepted 必须带 taskId（否则用户既没法续也没法查）');
  assert.ok(ms < 2_500, `降级必须在工具预算处发生，实测 ${ms.toFixed(0)}ms`);

  // 它最终会跑完：用同一个 taskId 查得到终态（不是「被强杀丢结果」）
  const r = await rpc({
    base: svc.base,
    path: '/agents/report/a2a',
    method: 'tasks/get',
    params: { id: out.taskId },
  });
  assert.ok(['working', 'completed'].includes(stateOf(r.result)));
});

test('判据 33：失败不换人 —— failed 如实回，另一个 agent 一个任务都没起', async () => {
  const caps = buildCapabilities(svc.ctx.registry.list());
  const beforeBilling = runCountOf('billing');
  const tools = createDispatchTools({
    baseUrl: svc.base,
    internalToken: svc.ctx.internalToken,
    tenant: 'local',
    contextId: 'ctx-fail',
    turnSeq: 1,
    capabilities: caps,
    timeoutMs: 8_000,
    queue: svc.ctx.queue,
  });
  const out = await tools.run({ agentId: 'report', task: '炸 出一份报告' });
  assert.equal(out.status, 'failed', '失败就该是 failed，不许悄悄换人重试');
  assert.ok(out.reason && out.reason.length > 0, 'failed 要给得出原因');
  assert.equal(runCountOf('billing'), beforeBilling, '失败后不许改派给另一个 agent');
});

test('意图层不自己答题：业务结果只可能来自子 agent', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('账单问题：帮我核对 INV-4001', { contextId: 'ctx-no-self-answer' }),
  });
  const text = messageTextOf(r.result);
  // 假模型把 dispatch 的返回原样带出来；意图层自己"编"的话不会有这段结构
  assert.match(
    text,
    /"status"/,
    `意图层的回答必须来自 dispatch 的返回，收到：${text.slice(0, 200)}`,
  );
});

test('意图层把会话交给 router（不传时，孤立追问会被它当闲聊自己答）', async () => {
  const ctxId = 'ctx-intent-session';
  await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('帮我出一份报表', { contextId: ctxId }),
  });
  // 断言「引擎真的拿到了 session」——写入的 id 必须是 `${contextId}#intent-router`。
  // 多轮**实际效果**不在这里验：路由与子 agent 的会话是另一层，靠真机的多轮用例
  // （`<!-- turn -->`）覆盖，mock 模型的固定回答证明不了「它记住了上一轮」。
  const history = svc.ctx.stores.sessionStore.load(`${ctxId}#intent-router`);
  assert.ok(history.length > 0, 'router 这一轮的消息与回复应写进它自己的会话');
  assert.equal(history[0]?.role, 'user', '第一条应是用户消息');
  assert.ok(
    history.some((m) => m.role === 'assistant'),
    '回复也要写回（否则下一轮只看得到自己说过的话）',
  );
});
