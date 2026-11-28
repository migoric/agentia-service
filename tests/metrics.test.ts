/**
 * 指标接线与评测租户隔离（判据 13 第三项）。
 *
 * 这条测试要抓的失败形态很特别：**面板是对的，数字恒为 0**。
 * `metricsSink()` 既可以是「记账的 sink」也可以是「/metrics 的渲染器」，而只把后者
 * 接上去时，`GET /metrics` 会正常返回一段合法文本、所有计数器都是 0 —— 没有任何报错，
 * 也没有任何测试会红。所以这里断言的不是「接口能打开」，而是「一次真跑完之后数字动了」，
 * 并且「评测租户跑完之后数字**没动**」。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { startService } from './helpers.js';

const EVAL_KEY = 'k-eval-0001';
const ACEM_KEY = 'k-acme-0001';

function runsTotal(text: string): number {
  const m = /^agentia_runs_total (\d+)$/m.exec(text);
  return m?.[1] !== undefined ? Number(m[1]) : 0;
}

async function metricsText(base: string): Promise<string> {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  return res.text();
}

/** 提交一个异步任务并等它真的跑完 —— 不然「计数为 0」可能只是「还没跑完」 */
async function runOne(base: string, key: string): Promise<void> {
  const res = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ input: { prompt: '出一份报告' } }),
  });
  assert.equal(res.status, 202);
  const { taskId } = (await res.json()) as { taskId: string };

  const deadline = Date.now() + 10_000;
  for (;;) {
    const got = await fetch(`${base}/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    const task = (await got.json()) as { status?: string };
    if (task.status === 'succeeded' || task.status === 'failed') return;
    if (Date.now() > deadline) throw new Error(`任务跑不完：${JSON.stringify(task)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('一次真跑之后 /metrics 的数字要动；评测租户的 run 不进累计', async () => {
  const svc = await startService({
    config: (c) => {
      c.auth = {
        mode: 'apikey',
        apiKeys: [
          { key: EVAL_KEY, tenant: 'eval-nightly' },
          { key: ACEM_KEY, tenant: 'acme' },
        ],
      };
    },
  });
  try {
    assert.equal(runsTotal(await metricsText(svc.base)), 0, '起点应是 0');

    // 评测租户：任务真的跑完了（否则「0」什么也证明不了）
    await runOne(svc.base, EVAL_KEY);
    assert.equal(
      runsTotal(await metricsText(svc.base)),
      0,
      '评测流量不该计进线上指标 —— 一次评测几十条 run 会把成功率曲线打成台阶',
    );

    await runOne(svc.base, ACEM_KEY);
    assert.equal(
      runsTotal(await metricsText(svc.base)),
      1,
      '线上流量必须计数；恒为 0 说明 metricsSink 只挂成了渲染器、没挂成 sink',
    );
  } finally {
    await svc.close();
  }
});

test('评测前缀可配：`evalTenantPrefix` 换了之后，评测租户就成了普通租户', async () => {
  const svc = await startService({
    config: (c) => {
      c.auth = { mode: 'apikey', apiKeys: [{ key: EVAL_KEY, tenant: 'bench-x' }] };
      c.limits = { evalTenantPrefix: 'eval-' };
    },
  });
  try {
    await runOne(svc.base, EVAL_KEY);
    assert.equal(runsTotal(await metricsText(svc.base)), 1, 'bench- 不在 eval- 前缀里，应照常记账');
  } finally {
    await svc.close();
  }
});
