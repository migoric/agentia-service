/**
 * A2A 五法判据（ADR §7 的 2 / 3 / 19 / 30 及其相邻几条）。
 *
 * 三件事只有真打链路才测得出来，所以这里全部走 HTTP：
 *
 * - **`input-required` 之后回消息必须落到同一个 task**（否则子 agent 会把已收集的参数丢掉重问）；
 * - **拒绝也是终态**，而且被拒的那个工具**真的没执行**（靠 trace 的 `tool.output.ok` 说话，
 *   不看模型说了什么 —— 模型可能嘴上说「已拒绝」而其实跑了）；
 * - **同一条 messageId 重投不会开第二个任务**（客户端重试是常态）。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { TOOL_INPUT_EVENT, TOOL_OUTPUT_EVENT } from '@migor/agentia';
import { progressNote } from '../src/protocols/a2a/methods.js';
import type { Started } from './helpers.js';
import {
  artifactText,
  collectingSink,
  messageTextOf,
  rpc,
  startService,
  stateOf,
  TEST_API_KEY,
  textParams,
  toolOutcomes,
} from './helpers.js';

let svc: Started;
const collected = collectingSink();

before(async () => {
  svc = await startService({ sinks: [collected.sink] });
});

after(async () => {
  await svc.close();
});

const DIRECT = '/agents/billing/a2a';

test('判据 2：message/send 直连 → completed 且带 artifact', async () => {
  const r = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('帮我看看这张发票'),
  });
  assert.equal(r.status, 200);
  assert.equal(stateOf(r.result), 'completed');
  assert.match(artifactText(r.result), /\[billing\]/);
  assert.equal(typeof r.result?.id, 'string');
});

test('判据 3：同 contextId 的第二轮是新 task（多轮 = 同会话 + 新任务）', async () => {
  const ctx = 'ctx-multiturn-1';
  const a = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('第一轮', { contextId: ctx }),
  });
  const b = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('第二轮', { contextId: ctx }),
  });
  assert.equal(stateOf(a.result), 'completed');
  assert.equal(stateOf(b.result), 'completed');
  assert.notEqual(a.result?.id, b.result?.id, '第二轮必须是新 taskId');
  assert.equal(a.result?.contextId, ctx, 'contextId 必须原样带回');
  assert.equal(b.result?.contextId, ctx);
});

test('幂等：同一条 messageId 重投命中同一个 task', async () => {
  const ctx = 'ctx-idem-1';
  const params = textParams('重复投一次', { contextId: ctx, messageId: 'msg-idem-1' });
  const a = await rpc({ base: svc.base, path: DIRECT, method: 'message/send', params });
  const b = await rpc({ base: svc.base, path: DIRECT, method: 'message/send', params });
  assert.equal(a.result?.id, b.result?.id);
  assert.equal(stateOf(b.result), 'completed');
});

test('审批：写工具挂起 → 同 taskId 批准 → 完成，工具真的执行了', async () => {
  const first = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('帮我退款 INV-1001', { contextId: 'ctx-approve' }),
  });
  assert.equal(stateOf(first.result), 'input-required', '带审批的写工具必须挂起');
  const meta = (first.result?.metadata ?? {}) as Record<string, unknown>;
  assert.equal(meta.suspendedReason, 'approval');
  const pending = meta.pendingApprovals as string[];
  assert.ok(Array.isArray(pending) && pending.length > 0, '挂起时必须带出待批动作');
  const taskId = String(first.result?.id);

  const approved = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('批准', { contextId: 'ctx-approve', taskId }),
  });
  assert.equal(approved.result?.id, taskId, '批准必须落在**同一个** task 上');
  assert.equal(stateOf(approved.result), 'completed');

  const ok = toolOutcomes(collected.traces).filter((t) => t.tool === 'issue_refund' && t.ok);
  assert.ok(ok.length > 0, '批准后 issue_refund 必须真的执行成功');
});

test('审批：拒绝 → 终态，且被拒的工具**没有执行成功**', async () => {
  const before = toolOutcomes(collected.traces).filter(
    (t) => t.tool === 'issue_refund' && t.ok,
  ).length;

  const first = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('帮我退款 INV-2001', { contextId: 'ctx-reject' }),
  });
  assert.equal(stateOf(first.result), 'input-required');
  const taskId = String(first.result?.id);

  const rejected = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('拒绝', { contextId: 'ctx-reject', taskId }),
  });
  assert.equal(rejected.result?.id, taskId, '拒绝也要落在同一个 task 上');
  assert.ok(
    ['completed', 'failed'].includes(stateOf(rejected.result)),
    `拒绝后必须是终态，收到 ${stateOf(rejected.result)}`,
  );

  const after_ = toolOutcomes(collected.traces).filter(
    (t) => t.tool === 'issue_refund' && t.ok,
  ).length;
  assert.equal(after_, before, '拒绝了却把退款执行成功 —— 这是最严重的失败形态');
});

test('判据 19：tasks/get 能查到终态；tasks/cancel 打终态回 -32002', async () => {
  const sent = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('查我那张发票', { contextId: 'ctx-19' }),
  });
  const id = String(sent.result?.id);

  const got = await rpc({ base: svc.base, path: DIRECT, method: 'tasks/get', params: { id } });
  assert.equal(got.status, 200);
  assert.equal(stateOf(got.result), 'completed');

  // token 用量必须结构化回报：harness 侧跨服务评测要靠它判「没变好还更贵」
  const u = (got.result?.metadata as { usage?: { totalTokens?: number; inputTokens?: number } })
    ?.usage;
  assert.ok(u !== undefined, 'tasks/get 的 metadata 要带 usage');
  assert.ok((u.totalTokens ?? 0) > 0, `totalTokens 应 > 0，收到 ${String(u.totalTokens)}`);
  assert.ok((u.inputTokens ?? 0) > 0, 'inputTokens 应 > 0');

  // 模型也要报：harness 的评测报告读它判「两次跑分可比吗」。
  // 报错（比如把 `def.defaultModel` 当成生效模型）会让人拿换了模型的两次比高低
  const model = (got.result?.metadata as { model?: string } | undefined)?.model;
  assert.equal(typeof model, 'string', 'metadata 要带 model');
  assert.ok((model as string).length > 0, 'model 不能是空串');

  const iters = (got.result?.metadata as { iterations?: number } | undefined)?.iterations;
  assert.ok((iters ?? 0) >= 1, 'metadata 要带 iterations（否则远程评测里每条都显示 0 轮）');
  // 归属按任务记（`task_context`），所以换一个进程/几小时后拿同一个 id 回来问，
  // 也能拿回**原来那个**上下文 —— 而不是 `unknown#billing` 这种占位
  assert.equal(got.result?.contextId, 'ctx-19', 'tasks/get 必须回真正的上下文');

  // 第二轮派发会把绑定表的 `lastTaskId` 挤掉；第一个任务的归属仍然查得到
  const second = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: textParams('再查一张', { contextId: 'ctx-19' }),
  });
  assert.notEqual(second.result?.id, id, '第二轮应是新任务');
  const again = await rpc({ base: svc.base, path: DIRECT, method: 'tasks/get', params: { id } });
  assert.equal(again.result?.contextId, 'ctx-19', '旧任务不该因为新一轮而丢掉上下文');

  const cancel = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'tasks/cancel',
    params: { id },
  });
  assert.equal(cancel.error?.code, -32002);
  assert.match(cancel.error?.message ?? '', /终态/);

  const missing = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'tasks/get',
    params: { id: 'task_不存在' },
  });
  assert.equal(missing.error?.code, -32001);
});

test('判据 30：不支持的方法 / 非文本 part / 空文本，各回各的码', async () => {
  const unknown = await rpc({ base: svc.base, path: DIRECT, method: 'tasks/list', params: {} });
  assert.equal(unknown.error?.code, -32601);

  const nonText = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: { message: { role: 'user', parts: [{ kind: 'file', file: { uri: 's3://x' } }] } },
  });
  assert.equal(nonText.error?.code, -32005);

  const empty = await rpc({
    base: svc.base,
    path: DIRECT,
    method: 'message/send',
    params: { message: { role: 'user', parts: [{ kind: 'text', text: '   ' }] } },
  });
  assert.equal(empty.error?.code, -32602);

  const badJsonRpc = await fetch(`${svc.base}${DIRECT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method: 'message/send' }),
  });
  const body = (await badJsonRpc.json()) as { error?: { code: number } };
  assert.equal(body.error?.code, -32600);
});

test('message/stream：先一帧 task，再状态更新，最后收 artifact，然后关流', async () => {
  const res = await fetch(`${svc.base}${DIRECT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: '1',
      method: 'message/stream',
      params: textParams('流式看看发票', { contextId: 'ctx-stream' }),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

  const text = await res.text();
  const frames = text
    .split('\n\n')
    .map((f) => f.trim())
    .filter((f) => f.startsWith('data: '))
    .map((f) => JSON.parse(f.slice(6)) as Record<string, unknown>);

  assert.ok(frames.length >= 2, `至少两帧，收到 ${frames.length} 帧：${text.slice(0, 300)}`);

  const payloads = frames.map((f) => (f.result ?? {}) as Record<string, unknown>);
  const kinds = payloads.map((p) => String(p.kind ?? 'task'));
  assert.ok(kinds.includes('task'), '第一帧应是 task 本体');
  assert.ok(kinds.includes('artifact-update'), '收口要有 artifact-update');

  const finalStatus = payloads.filter((p) => p.kind === 'status-update').pop();
  if (finalStatus) {
    const state = (finalStatus.status as { state?: string } | undefined)?.state;
    assert.ok(['completed', 'failed'].includes(String(state)), `流末尾应是终态，收到 ${state}`);
  }

  const artifact = payloads.find((p) => p.kind === 'artifact-update');
  const textParts = (artifact?.artifact as { parts?: Array<{ text?: string }> } | undefined)?.parts;
  assert.ok((textParts ?? []).length > 0, 'artifact 要带内容');
});

test('意图入口返回 Message（不是 Task）：它不产生任务，产生的是一次派发结果', async () => {
  const r = await rpc({
    base: svc.base,
    method: 'message/send',
    params: textParams('帮我出一份报表', { contextId: 'ctx-intent-shape' }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.result?.kind, 'message');
  assert.equal(r.result?.role, 'agent');
  assert.ok(messageTextOf(r.result).length > 0, '意图层必须有话回');

  // 谁答的必须**结构化**地说出来：正文里也常提 agent 名字，但那是模型措辞，
  // 拿它做评测读数（routeAccuracy）会在模型换个说法时静默失真
  const md = r.result?.metadata as { routedTo?: string; taskId?: string } | undefined;
  assert.ok(md?.routedTo !== undefined, '响应 metadata 要带 routedTo（实际派给的 agent）');
  assert.ok(['report', 'billing'].includes(md.routedTo as string), `未知 agent：${md.routedTo}`);
  assert.ok(md.taskId !== undefined && md.taskId.length > 0, 'routedTo 要配一个 taskId');

  // 同一件事在 trace 事件里也要对得上，否则「事后审计」与「当时告诉客户端的」
  // 会各说各话，而排查时没人知道该信哪个
  const routerTrace = collected.traces
    .filter((t) => t.spans.some((sp) => sp.events.some((e) => e.name === 'intent.route')))
    .at(-1);
  assert.ok(routerTrace !== undefined, '意图层的 trace 里应有 intent.route 事件');
  const root = routerTrace.spans.find((sp) => sp.spanId === routerTrace.rootSpanId);
  const body = root?.events.find((e) => e.name === 'intent.route')?.body as
    | { chosen?: string }
    | undefined;
  assert.equal(body?.chosen, md.routedTo, 'trace 事件与响应 metadata 必须说同一个 agent');
  assert.notEqual(body?.chosen, '(由 dispatch 决定)', '这个占位符已经换成真值');
});

test('租户隔离：别人的 taskId 一律「不存在」—— 查 / 续 / 取消三条路都堵住', async () => {
  const s = await startService({ apikey: true });
  try {
    const at = (key: string) => ({ authorization: `Bearer ${key}` });
    const sent = await rpc({
      base: s.base,
      path: DIRECT,
      method: 'message/send',
      headers: at(TEST_API_KEY),
      params: textParams('查我那张发票', { contextId: 'ctx-acme' }),
    });
    const id = String(sent.result?.id);
    assert.ok(id.length > 0 && id !== 'undefined', `acme 应拿到 taskId，收到 ${String(id)}`);

    const other = at('billing-only-key-123');
    // 三条按 id 进来的路径都要拦。只拦 tasks/get 的话，攻击面只是换了个方法名
    const got = await rpc({
      base: s.base,
      path: DIRECT,
      method: 'tasks/get',
      headers: other,
      params: { id },
    });
    assert.equal(got.error?.code, -32001, '别人的任务必须表现为「不存在」');

    const cont = await rpc({
      base: s.base,
      path: DIRECT,
      method: 'message/send',
      headers: other,
      params: textParams('接着办', { taskId: id }),
    });
    assert.equal(cont.error?.code, -32001, '不能往别人的任务里插话');

    const cancel = await rpc({
      base: s.base,
      path: DIRECT,
      method: 'tasks/cancel',
      headers: other,
      params: { id },
    });
    assert.equal(cancel.error?.code, -32001, '不能取消别人的任务');

    // 自己查得到（否则「一律拒绝」也能过上面三条）
    const mine = await rpc({
      base: s.base,
      path: DIRECT,
      method: 'tasks/get',
      headers: at(TEST_API_KEY),
      params: { id },
    });
    assert.equal(mine.result?.contextId, 'ctx-acme');
  } finally {
    await s.close();
  }
});

test('流的进度翻译表：只有 tool.output 会被翻成一句话，其余一律不翻', () => {
  const out = progressNote({
    seq: 1,
    type: 'span.event',
    spanId: 's',
    event: { time: 1, name: TOOL_OUTPUT_EVENT, body: { tool: 'lookup_invoice', ok: true } },
  });
  assert.equal(out, '已调用 lookup_invoice');
  assert.equal(
    progressNote({
      seq: 2,
      type: 'span.event',
      spanId: 's',
      event: { time: 1, name: TOOL_OUTPUT_EVENT, body: { tool: 'issue_refund', ok: false } },
    }),
    '调用 issue_refund 失败',
  );
  // 入参事件不该翻（客户端不需要看到工具参数），span 边界也不该翻
  assert.equal(
    progressNote({
      seq: 3,
      type: 'span.event',
      spanId: 's',
      event: { time: 1, name: TOOL_INPUT_EVENT, body: {} },
    }),
    undefined,
  );
  assert.equal(
    progressNote({ seq: 4, type: 'span.end', spanId: 's', endedAt: 2, status: 'ok' }),
    undefined,
  );
  // body 形状不对时宁可不说，也不要说一句「已调用 undefined」
  assert.equal(
    progressNote({
      seq: 5,
      type: 'span.event',
      spanId: 's',
      event: { time: 1, name: TOOL_OUTPUT_EVENT, body: null },
    }),
    undefined,
  );
});
