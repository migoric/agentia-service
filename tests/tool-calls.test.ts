import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskRecord } from '@migor/agentia';
import { toolCallsOf } from '../src/protocols/a2a/tool-calls.ts';

/**
 * 从 trace 摘能力调用。
 *
 * 这一层的唯一目的是让**远程归因**落到具体的技能文件上。守的两种失效：
 * - 把「拿不到 trace」报成 `[]`（等于说「一个能力都没调」，而归因会据此判「无资产命中」）；
 * - 只数 calls 不数 errors（调了三次错两次和调了一次错一次，结论完全不同）。
 */

function rec(spans: Array<Record<string, unknown>> | undefined): TaskRecord {
  return {
    taskId: 't',
    status: 'succeeded',
    spec: {} as never,
    createdAt: 0,
    ...(spans === undefined ? {} : { result: { trace: { spans } } as never }),
  } as TaskRecord;
}

function span(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { spanId: `s-${name}`, kind: 'capability', name, status: 'ok', attributes: {}, ...extra };
}

test('没有 trace ⇒ undefined（不知道 ≠ 什么都没调）', () => {
  assert.equal(toolCallsOf(rec(undefined)), undefined);
});

test('跑了但一个 capability 都没建 ⇒ 空数组（对「该派单却自己答」正是证据）', () => {
  assert.deepEqual(
    toolCallsOf(rec([{ kind: 'llm.turn', name: 'm', status: 'ok', attributes: {} }])),
    [],
  );
});

test('按名字聚合 calls / errors，并标出子 agent', () => {
  const got = toolCallsOf(
    rec([
      span('draft_report'),
      span('draft_report'),
      span('draft_report', { status: 'error' }),
      span('researcher', { attributes: { subagent: 'researcher' } }),
    ]),
  );
  assert.deepEqual(got, [
    { name: 'draft_report', calls: 3, errors: 1 },
    { name: 'researcher', calls: 1, errors: 0, subagent: true },
  ]);
});

test('排序固定：次数降序，同次数按名字（两份报告才 diff 得动）', () => {
  const got = toolCallsOf(rec([span('zeta'), span('alpha')]));
  assert.deepEqual(
    got?.map((c) => c.name),
    ['alpha', 'zeta'],
  );
});
