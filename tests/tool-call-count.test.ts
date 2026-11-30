import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskRecord } from '@migor/agentia';
import { taskReadings, toA2ATask } from '../src/protocols/a2a/map.ts';

/**
 * 工具调用**总次数**（含普通 `@Tool`）。
 *
 * 与 `toolCalls` 数组是两个口径，守的就是这两者被混成一个：
 * - 数组数的是 capability span，只覆盖技能 / 子 agent / MCP 工具；
 * - 普通工具（查单、算账、发消息）在引擎里【不建 span】，只留 `tool.output` 事件。
 *
 * 业务 agent 里后者才是常态。只报数组，远程报告的工具调用就恒为 0 —— 0 在人眼里是
 * 「一次都没调」，那是把「这个口径数不到」读成了「没发生」。
 */

function rec(opts: {
  spans?: Array<Record<string, unknown>> | undefined;
  events?: Array<Record<string, unknown>> | undefined;
  noTrace?: boolean;
}): TaskRecord {
  if (opts.noTrace === true) {
    return {
      taskId: 't',
      status: 'succeeded',
      spec: {} as never,
      createdAt: 0,
      // 任务没跑完 / trace 没落盘：有 result、没 trace，连 usageTotal 也没有
      result: {} as never,
    } as TaskRecord;
  }
  const events = (opts.events ?? []).map((e, i) => ({
    name: 'tool.output',
    at: i,
    ...e,
  }));
  return {
    taskId: 't',
    status: 'succeeded',
    spec: {} as never,
    createdAt: 0,
    result: {
      trace: {
        traceId: 'tr',
        rootSpanId: 'root',
        // usageOf 读它：缺了会在 `totalUsage` 上炸，而这些用例与用量无关
        totalUsage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
        spans: [
          ...(opts.spans ?? []),
          { spanId: 'turn', kind: 'llm.turn', name: 'm', status: 'ok', attributes: {}, events },
        ],
      },
    } as never,
  } as TaskRecord;
}

const toolEvent = (tool: string) => ({ body: { tool, output: 'ok' } });

test('普通工具没有 span，但次数要数出来（这正是数组口径漏掉的那一类）', () => {
  const r = rec({
    events: [toolEvent('query_invoice'), toolEvent('sum_amounts'), toolEvent('query_invoice')],
  });
  const got = taskReadings(r);
  assert.equal(got.toolCallCount, 3);
  // 同一个任务：数组是空的 —— 两个口径并存，谁也不替代谁
  assert.deepEqual(got.toolCalls, []);
});

test('capability span 与 tool.output 各数各的，互不冒充', () => {
  const r = rec({
    spans: [
      {
        spanId: 'c1',
        kind: 'capability',
        name: 'researcher',
        status: 'ok',
        attributes: {},
        events: [],
      },
    ],
    events: [toolEvent('lookup')],
  });
  const got = taskReadings(r);
  assert.equal(got.toolCallCount, 1);
  assert.deepEqual(got.toolCalls, [{ name: 'researcher', calls: 1, errors: 0 }]);
});

test('没有 trace ⇒ undefined（不知道 ≠ 一次没调）', () => {
  assert.equal(taskReadings(rec({ noTrace: true })).toolCallCount, undefined);
});

test('有 trace 但零事件 ⇒ 0（真值，不是缺失）', () => {
  assert.equal(taskReadings(rec({ events: [] })).toolCallCount, 0);
});

test('畸形 body（没有 tool 名）不计数：与引擎 runSummary 同口径', () => {
  const r = rec({ events: [{ body: { output: 'ok' } }, { body: null }, toolEvent('real')] });
  assert.equal(taskReadings(r).toolCallCount, 1);
});

test('任务终态也带出去：A2A Task 的 metadata 里要有它', () => {
  const r = rec({ events: [toolEvent('a'), toolEvent('b')] });
  const task = toA2ATask(r, { contextId: 'ctx', model: 'm' });
  assert.equal(task.metadata?.toolCallCount, 2);
});

test('拿不到 trace 时 metadata 里【不写】这个字段，而不是写 0', () => {
  const task = toA2ATask(rec({ noTrace: true }), { contextId: 'ctx', model: 'm' });
  assert.equal('toolCallCount' in (task.metadata ?? {}), false);
});
