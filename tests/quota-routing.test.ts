/**
 * P0-2：租户配额必须覆盖**业务主入口**，不只是引擎原生 `/run` `/tasks`。
 *
 * 之前的形状：`assemble.ts` 把 `limits.tenantQuotas` 接进了 `resolveRunOptions`
 * （只有 `/run` `/tasks` 走它），而 A2A 的 `runner.submit`、OpenAI 的 `app.run`、
 * 意图层派发的内部调用一个都没带预算 —— 配置写着有顶、账单上没有顶，且不报错。
 *
 * 这里从 HTTP 打进去，断言**引擎真正收到的那份 options**：
 * - A2A：`TaskRecord.spec.options.maxCostUsd`；
 * - OpenAI：trace 根 span 上的 `config.maxCostUsd`（引擎的「生效配置快照」）。
 * 两条都不看 `resolveQuota` 的返回值 —— 那正是上一版测试漏掉的那一跳。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Trace } from '@migor/agentia';
import { rpc, type Started, startService, textParams } from './helpers.js';

const EVAL_KEY = 'eval-key-12345678';
const EVAL_TENANT = 'eval-quota';

let svc: Started;
const traces: Trace[] = [];

before(async () => {
  svc = await startService({
    config: (c) => {
      c.auth = { mode: 'apikey', apiKeys: [{ key: EVAL_KEY, tenant: EVAL_TENANT }] };
      c.limits = {
        tenantQuotas: { [EVAL_TENANT]: { maxCostUsd: 0.2, maxTotalTokens: 1_000 } },
      };
    },
    sinks: [
      {
        export(t: Trace) {
          traces.push(t);
        },
      },
    ],
  });
});

after(async () => {
  await svc.close();
});

const auth = { authorization: `Bearer ${EVAL_KEY}` };

test('A2A 直连：提交的 run options 带上了租户预算（评测租户的顶不再形同虚设）', async () => {
  const r = await rpc({
    base: svc.base,
    path: '/agents/report/a2a',
    method: 'message/send',
    params: textParams('帮我看一下本周的报表'),
    headers: auth,
  });
  assert.equal(r.status, 200);
  const taskId = String(r.result?.id ?? '');
  assert.ok(taskId.length > 0, '应返回 taskId');

  const rec = await (async () => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const got = await svc.ctx.registry.get('report')?.runner.poll(taskId);
      if (got && got.status === 'succeeded') return got;
      if (Date.now() > deadline) throw new Error(`任务未完成：${got?.status}`);
      await new Promise((res) => setTimeout(res, 50));
    }
  })();

  assert.equal(rec.spec.options?.maxCostUsd, 0.2, 'A2A 提交必须带 maxCostUsd');
  assert.equal(rec.spec.options?.maxTotalTokens, 1_000, 'A2A 提交必须带 maxTotalTokens');
});

test('A2A 的 promptVersion 标签是提示词 digest（不是模型名）', async () => {
  traces.length = 0;
  const r = await rpc({
    base: svc.base,
    path: '/agents/report/a2a',
    method: 'message/send',
    params: textParams('再来一份月报'),
    headers: auth,
  });
  assert.equal(r.status, 200);
  const deadline = Date.now() + 5_000;
  while (traces.length === 0 && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 50));
  }
  const root = traces
    .map((t) => t.spans.find((s) => s.spanId === t.rootSpanId))
    .find((s) => s?.attributes['labels.agent'] === 'report');
  assert.ok(root, '应拿到 report 的根 span');
  const version = String(root.attributes['labels.promptVersion'] ?? '');
  // 没有 prompts 文件时是 inline；夹具里没有配置 model 之外的提示词来源
  assert.equal(version, 'inline', `promptVersion 应是 digest/inline，实际 ${version}`);
});

test('OpenAI 兼容端点：app.run 的生效配置里带上了租户预算', async () => {
  traces.length = 0;
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({
      model: 'report',
      messages: [{ role: 'user', content: '总结一下这周的销售' }],
    }),
  });
  assert.equal(res.status, 200);
  await res.json();

  const deadline = Date.now() + 5_000;
  while (traces.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const root = traces
    .map((t) => t.spans.find((s) => s.spanId === t.rootSpanId))
    .find((s) => s?.attributes['labels.protocol'] === 'openai');
  assert.ok(root, '应拿到 OpenAI 端点的根 span');
  assert.equal(root.attributes['config.maxCostUsd'], 0.2);
  assert.equal(root.attributes['config.maxTotalTokens'], 1_000);
});
