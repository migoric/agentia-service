import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildFastify } from '../src/server/app.ts';

/**
 * Fastify 选项的**弃用面**。
 *
 * 起因很具体：`disableRequestLogging` 在 5.12 起打了 FSTDEP023（6.0 直接移除）。
 * 它不是功能故障，所以任何行为测试都发现不了 —— 只会在生产日志里多一行噪音，
 * 直到某天升级 Fastify 时变成**启动失败**。这条测试盯的就是「构造一次 app 不许
 * 触发任何 FSTDEP」。
 */
describe('Fastify 构造', () => {
  it('不触发任何弃用告警（FSTDEP）', async () => {
    const seen: string[] = [];
    const handler = (w: Error): void => {
      const code = (w as Error & { code?: string }).code ?? '';
      seen.push(`${code} ${w.message}`);
    };
    process.on('warning', handler);
    const app = buildFastify({ bodyLimitBytes: 1024, quiet: true });
    try {
      await app.close();
    } finally {
      process.off('warning', handler);
    }
    const dep = seen.filter((s) => s.includes('FSTDEP'));
    assert.deepEqual(dep, [], `构造 app 时出现弃用告警：\n${dep.join('\n')}`);
  });
});
