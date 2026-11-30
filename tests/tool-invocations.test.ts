import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskRecord } from '@migor/agentia';
import { taskReadings, toA2ATask } from '../src/protocols/a2a/map.ts';

/**
 * 工具调用**明细**（名字 + 入参）。
 *
 * 为什么它比另外两个读数更要紧：`toolCalls` 数组只覆盖 capability span（业务工具
 * 不建 span ⇒ 恒空），`toolCallCount` 只有次数（答得了「动没动手」，答不了「动对了
 * 没有」）。远程评测要断言「退的是哪张单、金额对不对」「该拒绝时是不是真没发退款单」，
 * 只有明细能答 —— 不报它，那些断言在远程模式下只能看最终文本，于是「答案对但过程脏」
 * 是满分。
 */

function rec(events: ReadonlyArray<Record<string, unknown>>, noTrace = false): TaskRecord {
  if (noTrace) {
    return {
      taskId: 't',
      status: 'succeeded',
      spec: {} as never,
      createdAt: 0,
      result: {} as never,
    } as TaskRecord;
  }
  return {
    taskId: 't',
    status: 'succeeded',
    spec: {} as never,
    createdAt: 0,
    result: {
      iterations: 2,
      trace: {
        traceId: 'tr',
        rootSpanId: 'root',
        totalUsage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
        spans: [
          { spanId: 'turn', kind: 'llm.turn', name: 'm', status: 'ok', attributes: {}, events },
        ],
      },
    } as never,
  } as TaskRecord;
}

const input = (tool: string, args: unknown, time = 0) => ({
  time,
  name: 'tool.input',
  body: { tool, input: args },
});

test('明细按事件时间排序，不按 span 里的书写顺序', () => {
  const r = rec([
    input('issue_refund', '{"amount":12800}', 20),
    input('lookup_invoice', '{"invoiceId":"INV-1001"}', 10),
  ]);
  assert.deepEqual(taskReadings(r).toolInvocations, [
    { tool: 'lookup_invoice', input: '{"invoiceId":"INV-1001"}' },
    { tool: 'issue_refund', input: '{"amount":12800}' },
  ]);
});

test('没有 trace ⇒ 缺席（不是空数组）：那表示「不知道」，不是「没调过」', () => {
  assert.equal(taskReadings(rec([], true)).toolInvocations, undefined);
  assert.equal('toolInvocations' in taskReadings(rec([], true)), false);
});

test('有 trace 但一个工具都没调 ⇒ 空数组（这是证据，不是缺失）', () => {
  assert.deepEqual(taskReadings(rec([])).toolInvocations, []);
});

test('只认 tool.input：tool.output 与别的事件不混进来', () => {
  const r = rec([
    input('lookup_invoice', '{"invoiceId":"INV-1001"}', 1),
    { time: 2, name: 'tool.output', body: { tool: 'lookup_invoice', output: 'ok' } },
    { time: 3, name: 'compaction', body: {} },
  ]);
  assert.deepEqual(taskReadings(r).toolInvocations, [
    { tool: 'lookup_invoice', input: '{"invoiceId":"INV-1001"}' },
  ]);
});

test('缺工具名的事件跳过（它没法被断言，报出去只会占位）', () => {
  const r = rec([
    { time: 1, name: 'tool.input', body: { input: '{}' } },
    input('lookup_invoice', '{}', 2),
  ]);
  assert.deepEqual(taskReadings(r).toolInvocations, [{ tool: 'lookup_invoice', input: '{}' }]);
});

test('入参是对象时序列化成 JSON（客户端要按子串匹配，得是文本）', () => {
  const r = rec([input('issue_refund', { invoiceId: 'INV-1001', amount: 12800 }, 1)]);
  assert.match(taskReadings(r).toolInvocations?.[0]?.input ?? '', /"invoiceId":"INV-1001"/);
});

test('超长入参被截断 —— metadata 走 HTTP，不该被一个巨型入参撑爆', () => {
  const huge = 'x'.repeat(5000);
  const got = taskReadings(rec([input('write', huge, 1)])).toolInvocations?.[0]?.input ?? '';
  assert.equal(got.length, 2000);
});

test('Task metadata 与意图层读数都带同一份明细', () => {
  const r = rec([input('lookup_invoice', '{"invoiceId":"INV-1001"}', 1)]);
  const task = toA2ATask(r, { contextId: 'c' });
  const md = task.metadata as { toolInvocations?: unknown } | undefined;
  assert.deepEqual(md?.toolInvocations, [
    { tool: 'lookup_invoice', input: '{"invoiceId":"INV-1001"}' },
  ]);
  // 意图入口那条路走 taskReadings，两条路必须同源
  assert.deepEqual(
    taskReadings(r).toolInvocations,
    (md?.toolInvocations as unknown[] | undefined) ?? null,
  );
});
