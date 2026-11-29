/**
 * 对外可发现性与运维面：agent-card、agent 列表、readyz。
 *
 * card 有两条路径，**返回同一个对象**：
 * - `/.well-known/agent-card.json` → 默认 agent（符合「根上就能发现」的习惯）
 * - `/agents/<id>/.well-known/agent-card.json` → 指定 agent
 *
 * 服务级 card 指向默认 agent 的 card，不另编一份描述 —— 少一处会漂移的地方。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Principal } from '../auth/principal.js';
import { principalCanAccess } from '../auth/principal.js';
import type { ServiceContext } from './context.js';

/** 这把凭据能看见这个 agent 吗（`agentIds` 缺席 = 全部可见，与 A2A 授权同一口径） */
function visible(req: FastifyRequest, agentId: string): boolean {
  const principal = req.principal as Principal | undefined;
  return principal === undefined || principalCanAccess(principal, agentId);
}

export function registerDiscoveryRoutes(app: FastifyInstance, ctx: ServiceContext): void {
  app.get('/.well-known/agent-card.json', async (req, reply) => {
    const entry = ctx.registry.defaultEntry();
    // 看不见的 agent 与不存在回同一个 404：差别话术本身就是一条租户线索
    if (!visible(req, entry.id)) {
      return reply.status(404).send({ error: `未知 agent：${entry.id}` });
    }
    reply.header('cache-control', 'no-store');
    return entry.card;
  });

  app.get('/agents/:id/.well-known/agent-card.json', async (req, reply) => {
    const { id } = req.params as { id: string };
    const entry = ctx.registry.get(id);
    if (!entry || !visible(req, id)) {
      return reply.status(404).send({ error: `未知 agent：${id}` });
    }
    reply.header('cache-control', 'no-store');
    return entry.card;
  });

  /**
   * 列 agent。不是 A2A 规范的一部分，是运维与调试用的：
   * `curl /agents` 能立刻看出「这一版装了谁、谁在服务」，不必翻配置。
   *
   * 按凭据的 `agentIds` 过滤：这张表带名字、描述与技能清单，等于一份能力目录 ——
   * 不过滤时，一把只能碰 billing 的 key 也能把别的 agent 全枚举出来。
   */
  app.get('/agents', async (req) => {
    const visibleEntries = ctx.registry.list().filter((e) => visible(req, e.id));
    return {
      // `default` 也要过滤：默认 agent 落在凭据范围外时对这位调用方是不可见的
      default: visibleEntries.some((e) => e.id === ctx.registry.defaultId)
        ? ctx.registry.defaultId
        : null,
      agents: visibleEntries.map((e) => ({
        id: e.id,
        name: e.card.name,
        description: e.card.description,
        skills: e.card.skills.map((s) => s.id),
      })),
    };
  });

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
