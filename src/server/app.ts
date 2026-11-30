/**
 * Fastify 实例与统一错误形状。
 *
 * 为什么是 Fastify（ADR D11）：要的是 `reply.hijack()` —— 把原始 `req`/`res` 交还给引擎，
 * 让引擎自己写 SSE、自己收口。没有 hijack 的框架（Hono）得绕 `c.env.outgoing`，
 * 很容易变成「框架写完引擎又写一次」⇒ `ERR_HTTP_HEADERS_SENT`。
 *
 * 错误形状**向引擎看齐**（`{ error }`），不为美观改成 `{statusCode, error, message}`：
 * 同一个服务里两种错误形状，客户端要写两套解析。新路由统一，老路由保持原样。
 */

import { HttpException } from '@migor/agentia';
import type { FastifyError, FastifyInstance } from 'fastify';
import Fastify, { LogController } from 'fastify';
import type { Principal } from '../auth/principal.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** 由 auth 钩子写入；引擎路径上为空（那条路由由引擎自己鉴权） */
    principal?: Principal;
  }
}

export interface BuildAppOptions {
  /** 请求体上限（字节）。A2A 与引擎各有一道闸，值不同是有意为之，见 docs/decisions.md */
  bodyLimitBytes: number;
  /** 关掉请求日志（测试用） */
  quiet?: boolean;
}

export function buildFastify(opts: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.quiet
      ? false
      : {
          level: process.env.LOG_LEVEL ?? 'info',
          // 不记 header：里面有 Authorization / x-api-key / x-internal-token
          serializers: {
            req(req) {
              return { method: req.method, url: req.url };
            },
          },
        },
    bodyLimit: opts.bodyLimitBytes,
    // 我们自己做错误形状，不让 Fastify 默认那套插手。
    // Fastify 5.12 起 `disableRequestLogging` 是弃用选项（6.0 移除，运行时打
    // FSTDEP023），换成语义相同的新位置：一个显式构造的 LogController。
    // 行为不变 —— 仍然不记 incoming/complete 两条，`req.log.error` 照常写。
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: true,
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof HttpException) {
      reply.status(err.status).send(err.body ?? { error: err.message });
      return;
    }
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err }, '未处理异常');
      // 生产不回原文（内部拓扑不外泄）；测试/本地靠 LOG_LEVEL=debug 看日志
      reply.status(status).send({ error: '服务内部错误' });
      return;
    }
    reply.status(status).send({ error: err.message });
  });

  app.setNotFoundHandler((req, reply) => {
    // 刻意保留 404 而不是回 405：`POST /evals` 这类「不该存在的写口」要看起来
    // 和「路径打错了」一模一样，不给探测者区分信号
    reply.status(404).send({ error: `路径不存在: ${req.method} ${req.url}` });
  });

  return app;
}
