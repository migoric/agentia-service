/**
 * 金丝雀变体（`variants.<name>.percent`）：按租户稳定分桶的比例分流。
 *
 * 影子租户（tenants 前缀）回答的是「让 RSI 在隔离环境里验证候选」；金丝雀回答的是
 * 下一问：「把候选放给一部分真实流量，行不行」。两条约束决定了这份实现：
 *
 * 1. **按租户确定分桶**而不是按请求随机 —— 同一会话在两版之间抖动，指标就没法归因；
 * 2. **比例之和 ≤ 100 且区间不重叠** —— 超过 100 时「谁赢」取决于遍历顺序，不可解释。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { variantBucket } from '../src/agents/registry.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { startService } from './helpers.js';

const base = {
  server: { port: 8080, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:8080' },
  auth: { mode: 'none' },
  store: { dsn: 'memory' },
  agents: [{ id: 'report', default: true }],
};

describe('金丝雀变体 / 配置校验', () => {
  it('percent 合法范围（1–100 整数）与合法组合', () => {
    const ok = parseConfig({
      ...base,
      variants: {
        canary: { percent: 10, description: '一成流量' },
        shadow: { tenants: ['eval-'] },
        both: { tenants: ['beta-'], percent: 20 },
      },
    });
    assert.equal(ok.variants?.canary?.percent, 10);
    assert.equal(ok.variants?.canary?.tenants, undefined);
    assert.equal(ok.variants?.both?.percent, 20);
    assert.deepEqual(ok.variants?.both?.tenants, ['beta-']);
  });

  it('percent 越界 / 非整数 / 非数字 ⇒ 拒', () => {
    for (const percent of [0, 101, 1.5, -5, '10' as unknown as number]) {
      assert.throws(
        () => parseConfig({ ...base, variants: { canary: { percent } } }),
        ConfigError,
        `percent=${String(percent)} 应被拒`,
      );
    }
  });

  it('既无 tenants 又无 percent、异常键、比例之和 > 100 ⇒ 拒', () => {
    assert.throws(() => parseConfig({ ...base, variants: { a: {} } }), ConfigError);
    assert.throws(
      () => parseConfig({ ...base, variants: { a: { tenants: ['eval-'], extra: 1 } } }),
      ConfigError,
    );
    assert.throws(
      () =>
        parseConfig({
          ...base,
          variants: { a: { percent: 60 }, b: { percent: 50 } },
        }),
      ConfigError,
    );
    // 之和恰好 100 允许（全部流量压到变体上）
    const full = parseConfig({
      ...base,
      variants: { a: { percent: 50 }, b: { percent: 50 } },
    });
    assert.equal(full.variants?.a?.percent, 50);
  });
});

describe('金丝雀变体 / 分流语义', () => {
  it('按租户稳定分桶；前缀命中优先于比例；未命中走已发布', async () => {
    const started = await startService({
      config: (c) => {
        c.variants = {
          shadow: { tenants: ['eval-'] },
          canary: { percent: 30 },
        };
      },
    });
    try {
      const reg = started.ctx.registry;
      // 前缀优先：eval-* 永远走 shadow，哪怕落在 canary 的 30% 桶里
      for (const t of ['eval-rsi', 'eval-anything', 'eval-0']) {
        assert.equal(reg.variantFor(t), 'shadow');
      }
      // 比例分流确定性：同一租户多次判定结果一致
      for (const t of ['acme', 'user-42', 'tenant-xyz']) {
        const first = reg.variantFor(t);
        for (let i = 0; i < 5; i++) assert.equal(reg.variantFor(t), first);
        assert.ok(first === 'canary' || first === undefined);
      }
      // 分布近似 30%：1000 个租户里命中比例在三成上下
      let hit = 0;
      for (let i = 0; i < 1000; i++) {
        if (reg.variantFor(`tenant-${i}`) === 'canary') hit += 1;
      }
      assert.ok(hit > 240 && hit < 360, `30% 金丝雀命中 ${hit}/1000，偏离过大`);
      // 与纯哈希口径一致（同一个分桶函数）
      assert.equal(reg.variantFor('acme') === 'canary', variantBucket('acme') < 30);
      // 没配比例的影子变体不参与分桶
      assert.equal(reg.variantFor('user-42') === 'shadow', false);
    } finally {
      await started.close();
    }
  });

  it('两个金丝雀按配置顺序分区间、互不重叠；meta 带 percent', async () => {
    let aShare = 0;
    let bShare = 0;
    let published = 0;
    const started = await startService({
      config: (c) => {
        c.variants = { a: { percent: 20 }, b: { percent: 30 } };
      },
    });
    try {
      const reg = started.ctx.registry;
      for (let i = 0; i < 1000; i++) {
        const t = `tenant-${i}`;
        const b = variantBucket(t);
        const picked = reg.variantFor(t);
        assert.equal(picked, b < 20 ? 'a' : b < 50 ? 'b' : undefined);
        if (picked === 'a') aShare += 1;
        else if (picked === 'b') bShare += 1;
        else published += 1;
      }
      assert.ok(aShare > 140 && aShare < 260, `a 份额 ${aShare}/1000`);
      assert.ok(bShare > 230 && bShare < 370, `b 份额 ${bShare}/1000`);
      assert.ok(published > 400, `已发布份额 ${published}/1000`);
      assert.deepEqual(reg.variantMeta('a'), { name: 'a', tenants: [], percent: 20 });
    } finally {
      await started.close();
    }
  });
});
