/**
 * 评测租户的指标隔离（ADR 判据 13 的第三项：评测流量不写线上指标）。
 *
 * 为什么需要单独一层：`labels.tenant` 只是 trace 上的一行属性，指标聚合器不认识它 ——
 * 一次评测跑几十条用例，会把这些 run 原样记进「线上成功率 / 平均成本」。曲线的表现
 * 是一夜之间多出几个台阶，而**台阶的来源在指标里看不出来**（指标没有 tenant 维度，
 * 也不该有：按 tenant 打标签会让时间序列基数爆炸，见 `tenant/resolve.ts`）。
 *
 * 所以过滤只能发生在「trace → 记账」这一跳：评测租户的 trace 不进累计。
 *
 * 一个刻意的保守选择：**tenant 读不到时照常记账**。缺席意味着「不知道是谁」，而
 * 不知道时把数据丢掉，等于给所有未打标签的流量开了一个静默的口子 —— 指标少记
 * 比多记更难发现。
 */

import type { MetricsSink, Trace } from '@migor/agentia';

/** 根 span 上的 `labels.tenant`；读不到就是 `undefined`（不是空串 —— 两者语义不同） */
export function tenantOfTrace(trace: Trace): string | undefined {
  const root = trace.spans.find((s) => s.spanId === trace.rootSpanId);
  const v = root?.attributes['labels.tenant'];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** 评测租户的默认前缀（与 `limits.evalTenantPrefix` 同一个缺省） */
export const DEFAULT_EVAL_PREFIX = 'eval-';

/**
 * 包一层：前缀命中 `evalPrefix` 的租户**不记账**，其余原样透传。
 *
 * 除 `export` 之外的方法全部直接转发 —— 包装层不能改变「怎么读」和「怎么清」，
 * 否则 `/metrics` 的输出与内部累计会分叉（一个包装器最典型的坏法）。
 */
export function excludeTenantPrefix(
  inner: MetricsSink,
  evalPrefix = DEFAULT_EVAL_PREFIX,
): MetricsSink {
  return {
    export(trace) {
      const tenant = tenantOfTrace(trace);
      // 读不到租户（undefined）时照常记账：见文件头「保守选择」那段
      if (tenant?.startsWith(evalPrefix) === true) return;
      return inner.export(trace);
    },
    snapshot: () => inner.snapshot(),
    render: () => inner.render(),
    ...(inner.contentType !== undefined ? { contentType: inner.contentType } : {}),
    flush: () => inner.flush(),
    stop: () => inner.stop(),
    reset: () => inner.reset(),
  };
}
