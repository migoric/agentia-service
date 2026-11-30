#!/usr/bin/env node
/**
 * 入口：只做**进程生命周期**（读配置 → 装配 → 监听 → 收信号 → 有序停机）。
 *
 * 装配逻辑在 `assemble.ts` —— 测试与生产共用同一份，理由见那个文件的开头。
 *
 * 停机顺序是有讲究的（顺序错了会「重启一次丢一批任务」）：
 *   ① 标 `draining`（`/readyz` 立刻 503）→ ② 等一个短窗口让 LB 摘流量
 *   → ③ `svc.drain()` 等引擎在飞请求收口（含重载换下来的旧 runner） → ④ 关 Fastify → ⑤ 关连接池
 *
 * ① 与 ③ 之间那个窗口不能省：`/readyz` 变 503 到 LB 真的不再转发之间有几秒，
 * 这期间进来的请求如果被 ③ 掐掉，客户端拿到的是连接重置而不是「稍后重试」。
 *
 * 首行 shebang 不是装饰：这个文件是 `package.json` 的 `bin`。Unix 上 npm 把
 * `.bin/agentia-service` 做成指向它的软链，内核靠 shebang 找到解释器 —— 没有这一行，
 * shell 会尝试**把 JS 当 shell 脚本**执行，报一串 `syntax error near unexpected token`。
 * 本地一直 `node dist/main.js` 跑的话永远看不到，只有装包用 bin 才炸（0.3.0 就是这样）。
 */

import { assembleService } from './assemble.js';
import { loadConfig } from './config.js';

const SHUTDOWN_GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS ?? 3_000);
const DRAIN_TIMEOUT_MS = Number(process.env.DRAIN_TIMEOUT_MS ?? 20_000);

function configPathFromArgs(argv: readonly string[]): string {
  const idx = argv.indexOf('--config');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1] as string;
  return process.env.AGENTIA_SERVICE_CONFIG ?? './service.json';
}

async function main(): Promise<void> {
  const configPath = configPathFromArgs(process.argv.slice(2));
  const config = await loadConfig(configPath);
  const mock = process.env.AGENTIA_MOCK === '1';
  const svc = await assembleService({ config, mock });
  const { app } = svc;

  await app.listen({ port: config.server.port, host: config.server.host });

  app.log.info(
    {
      port: config.server.port,
      agents: svc.ctx.registry.list().map((e) => e.id),
      defaultAgent: svc.ctx.registry.defaultId,
      intent: config.intent?.enabled !== false,
      durable: svc.ctx.stores.durable,
      mock,
    },
    'agentia-service 已启动',
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    svc.markDraining();
    app.log.info({ signal }, '收到信号，开始停机');

    // ② 摘流量窗口
    await new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS));

    try {
      const ok = await svc.drain({ timeoutMs: DRAIN_TIMEOUT_MS });
      app.log.info({ drained: ok }, '引擎已排空');
    } catch (err) {
      app.log.error({ err }, '引擎排空失败');
    }
    await svc.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('启动失败:', err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
