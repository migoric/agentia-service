/**
 * 管理面：提示词查看与重载。
 *
 * 只有两条路由，都要求 `admin` 角色。为什么要有：
 *
 * ① 提示词外置之后，「线上跑的到底是哪一版」必须能被问出来（`GET /admin/prompts`
 *    给出每个 agent 的来源文件与 digest）。没有这个出口时，排查只能靠进容器 `cat`
 *    文件，而容器的文件可能被挂载覆盖 —— 那时候看到的是宿主的那份，不是进程读到的那份。
 * ② RSI（agentia-harness）要能「改文件 → 让它生效 → 重跑」。重载就是那个「让它生效」。
 *
 * 为什么不做成「监听文件变化自动重载」：自动重载会把「半写完的文件」当成一版提示词
 * （编辑器写文件不是原子操作），而在跑评测的时候那等于把中间态当成候选。显式触发
 * 让「什么时候生效」变成一个可审计的动作。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { INTENT_ID } from '../agents/registry.js';
import type { ServiceContext } from './context.js';

export function registerAdminRoutes(app: FastifyInstance, ctx: ServiceContext): void {
  app.get('/admin/prompts', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const all = ctx.registry.prompts();
    return {
      promptsDir: ctx.config.promptsDir ?? null,
      root: ctx.config.root ?? null,
      // 意图层与业务 agent 分开报：它不是可派发目标，混在 `agents` 里会让人以为
      // 有个叫 intent-router 的业务 agent。`null` = 用代码里的内联版本（没有文件可查）
      intent: all.find((p) => p.agent === INTENT_ID)?.prompt ?? null,
      agents: all.filter((p) => p.agent !== INTENT_ID),
    };
  });

  /**
   * 运维读数：**每个** agent 的在飞 / 挂起，以及不经过 runner 的同步 run 数。
   *
   * 为什么需要它：`GET /healthz` 只报**默认 agent** 的读数（引擎 handler 绑死一个 app），
   * 而 HITL 是这服务的主打场景 ——「谁在等我批」在管理面里看不到，只能翻库。
   *
   * 注意口径：这些数字都是**本进程**的（`inFlight` / `suspendedSummary` 的定义如此），
   * 多副本时聚合要靠监控端，不假装是全局。
   */
  app.get('/admin/health', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return {
      draining: ctx.isDraining(),
      /** 不经过 runner 的同步 run（OpenAI 端点 / 意图层 router） */
      syncInFlight: ctx.syncInFlight,
      agents: ctx.registry.list().map((e) => ({
        id: e.id,
        default: e.id === ctx.registry.defaultId,
        inFlight: e.runner.inFlight,
        suspended: e.runner.suspendedSummary,
      })),
    };
  });

  app.post('/admin/reload', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    if (ctx.isDraining()) {
      // 停机中重载毫无意义，而且会把「谁在读这些文件」的时序搞复杂
      return reply.code(503).send({ error: '服务正在停机，不接受重载' });
    }
    try {
      const summary = ctx.reload();
      req.log.info(
        { changed: summary.changed.map((c) => c.agent), unchanged: summary.unchanged },
        '提示词已重载',
      );
      return { ok: true, ...summary };
    } catch (err) {
      // 400 而不是 500：这是调用方给的配置/文件有问题（拼错路径、文件空、frontmatter 未闭合），
      // 不是服务坏了。**旧表没有被改动** —— `reload()` 先建新表再整体换。
      req.log.warn({ err }, '提示词重载失败，沿用当前版本');
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
        applied: false,
      });
    }
  });
}

/**
 * 鉴权：必须有 `admin` 角色。
 *
 * 返回 false 时已经写好响应，调用方直接 `return reply`。
 * `auth.mode=none` 的匿名 principal 自带 admin 角色（本地开发不该被这道门挡住，
 * 而那种模式下本来就谁都能改）。
 */
function requireAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  const principal = req.principal;
  if (!principal) {
    // 不该发生：onRequest 钩子先于路由。缺身份时**拒绝**而不是放行 —— 少了这句，
    // 一次钩子顺序的改动就会把管理面变成匿名的
    reply.code(401).send({ error: '缺少身份' });
    return false;
  }
  if (!principal.roles.includes('admin')) {
    reply.code(403).send({
      error: `重载提示词需要 admin 角色（当前角色：${principal.roles.join(', ') || '无'}）`,
    });
    return false;
  }
  return true;
}
