/**
 * 对外可发现性与运维面：agent-card、agent 列表、readyz。
 *
 * card 有两条路径，**返回同一个对象**：
 * - `/.well-known/agent-card.json` → 默认 agent（符合「根上就能发现」的习惯）
 * - `/agents/<id>/.well-known/agent-card.json` → 指定 agent
 *
 * 服务级 card 指向默认 agent 的 card，不另编一份描述 —— 少一处会漂移的地方。
 */

import type { FastifyInstance } from 'fastify';
import type { ServiceContext } from './context.js';

export function registerDiscoveryRoutes(app: FastifyInstance, ctx: ServiceContext): void {
  app.get('/.well-known/agent-card.json', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return ctx.registry.defaultEntry().card;
  });

  app.get('/agents/:id/.well-known/agent-card.json', async (req, reply) => {
    const { id } = req.params as { id: string };
    const entry = ctx.registry.get(id);
    if (!entry) {
      return reply.status(404).send({ error: `未知 agent：${id}` });
    }
    reply.header('cache-control', 'no-store');
    return entry.card;
  });

  /**
   * 列 agent。不是 A2A 规范的一部分，是运维与调试用的：
   * `curl /agents` 能立刻看出「这一版装了谁、谁在服务」，不必翻配置。
   */
  app.get('/agents', async () => ({
    default: ctx.registry.defaultId,
    agents: ctx.registry.list().map((e) => ({
      id: e.id,
      name: e.card.name,
      description: e.card.description,
      skills: e.card.skills.map((s) => s.id),
    })),
  }));

  /**
   * 就绪：**与存活分开**。引擎的 `/healthz` 只回答「进程活着 + 在飞读数」，
   * 回答不了「store 连得上吗、装配加载完了吗」。而编排系统要的是后者 ——
   * 拿 liveness 当 readiness 会让一个连不上库的实例继续收流量。
   */
  app.get('/readyz', async (_req, reply) => {
    if (ctx.isDraining()) {
      return reply.status(503).send({ ok: false, detail: 'draining' });
    }
    const check = await ctx.readiness();
    return reply.status(check.ok ? 200 : 503).send(check);
  });
}
