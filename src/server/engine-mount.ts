/**
 * 把引擎的 4 条路由原样挂进 Fastify。
 *
 * **挂载点必须是 `onRequest`，不能用 `app.all('/*')`。** 这是 2026-11-28 的 spike 实测结论：
 * Fastify 的生命周期是 `onRequest → preParsing → 解析 → handler`，等 handler 跑起来，
 * POST 的 body 流早被读完；引擎再等 `data` / `end` 就永远不返回 ——
 * **没有异常、没有日志、连接不动**。GET 完全正常（没有 body），所以只测健康检查发现不了。
 *
 * 验收判据 22（`POST /tasks` 限时 2s 必须回 202）就是这条的回归测试。
 */

import type { HttpHandler } from '@migor/agentia';
import type { FastifyInstance } from 'fastify';

/** 归引擎的路径前缀。刻意写死成白名单：新增路径必须显式加进来，不会「不小心」被吞掉 */
export const ENGINE_PATHS = ['/run', '/tasks', '/healthz', '/metrics'] as const;

export function isEnginePath(url: string): boolean {
  const pathname = url.split('?')[0] ?? '/';
  return ENGINE_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export interface MountEngineOptions {
  /**
   * 取当前该用的 `createHttpHandler(app, opts)` 返回值。
   *
   * 是个函数而不是值，因为**重载会换掉默认 agent 的 app/runner**：handler 在
   * `createHttpHandler` 那一刻就绑死了 app 与 runner，重载后必须换一个新的。
   * 传值就只能重启进程，而「不重启改提示词」正是这个功能的全部意义。
   */
  getHandler: () => HttpHandler;
  /** 已 hijack 之后 handler 抛错时的兜底（响应还没开始写才写 500） */
  onError?: (err: unknown) => void;
}

export function mountEngine(app: FastifyInstance, opts: MountEngineOptions): void {
  app.addHook('onRequest', (req, reply, done) => {
    if (!isEnginePath(req.url)) {
      done();
      return;
    }
    // 交还原始 socket：之后 Fastify 不再碰这个响应
    reply.hijack();
    try {
      const out = opts.getHandler()(req.raw, reply.raw);
      if (out && typeof (out as Promise<unknown>).then === 'function') {
        (out as Promise<unknown>).catch((err: unknown) => {
          opts.onError?.(err);
          // 头还没发出去才能补救；已发就只能断开
          if (!reply.raw.headersSent) {
            reply.raw.writeHead(500, { 'content-type': 'application/json' });
            reply.raw.end(JSON.stringify({ error: '服务内部错误' }));
          } else {
            reply.raw.destroy();
          }
        });
      }
    } catch (err) {
      opts.onError?.(err);
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: '服务内部错误' }));
      } else {
        reply.raw.destroy();
      }
    }
    // 刻意不调 done()：响应归引擎写，Fastify 不能再往下走
  });
}
