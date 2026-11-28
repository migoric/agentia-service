/**
 * 评测租户的指标隔离（判据 13 第三项）。
 *
 * 这里断言的是「记账这一跳」的行为，不是「配置里有这个字段」：字段存在而没接线，
 * 正是这个仓库踩过两次的坑（`TenantContext.quota`、`EvalCase.route`）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { MetricsSink, Trace } from '@migor/agentia';
import { excludeTenantPrefix, tenantOfTrace } from '../src/observability/eval-metrics.ts';

function traceOf(tenant?: string): Trace {
  return {
    traceId: 't-1',
    rootSpanId: 's-0',
    status: 'ok',
    totalUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
    spans: [
      {
        spanId: 's-0',
        traceId: 't-1',
        parentSpanId: null,
        kind: 'run',
        name: 'run report',
        startedAt: 0,
        status: 'ok',
        attributes: tenant === undefined ? {} : { 'labels.tenant': tenant },
        events: [],
      },
    ],
  };
}

/** 只记「记了几笔」的假 sink；其余成员按接口补齐（包装器不该改它们，见测试末尾） */
function countingSink(): MetricsSink & { seen: Trace[]; resets: number } {
  const seen: Trace[] = [];
  const state = { resets: 0 };
  return {
    seen,
    get resets() {
      return state.resets;
    },
    export(t: Trace) {
      seen.push(t);
    },
    snapshot: () => ({}) as ReturnType<MetricsSink['snapshot']>,
    render: () => 'metrics-text',
    contentType: 'text/plain; version=0.0.4',
    flush: async () => {},
    stop: () => {},
    reset: () => {
      state.resets += 1;
    },
  };
}

test('tenantOfTrace 读根 span 的 labels.tenant；缺席/空串都算「不知道」', () => {
  assert.equal(tenantOfTrace(traceOf('acme')), 'acme');
  assert.equal(tenantOfTrace(traceOf()), undefined);
  assert.equal(tenantOfTrace(traceOf('')), undefined, '空串与缺席语义相同，都不该变成「租户叫空」');
});

test('评测租户不记账，线上租户照记', () => {
  const inner = countingSink();
  const sink = excludeTenantPrefix(inner);
  sink.export(traceOf('eval-nightly'));
  sink.export(traceOf('eval-'));
  sink.export(traceOf('acme'));
  assert.deepEqual(
    inner.seen.map((t) => tenantOfTrace(t)),
    ['acme'],
    '一次评测几十条 run 会把这些数字记成线上成功率，而台阶来源在指标里看不出来',
  );
});

test('tenant 读不到时照常记账 —— 指标少记比多记更难发现', () => {
  const inner = countingSink();
  const sink = excludeTenantPrefix(inner);
  sink.export(traceOf());
  assert.equal(inner.seen.length, 1);
});

test('前缀可配：换前缀之后旧的 eval- 就变成普通租户', () => {
  const inner = countingSink();
  const sink = excludeTenantPrefix(inner, 'bench-');
  sink.export(traceOf('eval-x'));
  sink.export(traceOf('bench-x'));
  assert.deepEqual(
    inner.seen.map((t) => tenantOfTrace(t)),
    ['eval-x'],
  );
});

test('包装层只拦记账，不改读与清（否则 /metrics 与内部累计会分叉）', async () => {
  const inner = countingSink();
  const sink = excludeTenantPrefix(inner);
  assert.equal(sink.render(), 'metrics-text');
  assert.equal(sink.contentType, 'text/plain; version=0.0.4');
  await sink.flush();
  sink.reset();
  assert.equal(inner.resets, 1, 'reset 必须真的转发到内层');
  assert.deepEqual(sink.snapshot(), {});
});
