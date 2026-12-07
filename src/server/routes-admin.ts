/**
 * 管理面：提示词查看、写入与重载。
 *
 * 三条路由，都要求 `admin` 角色。为什么要有：
 *
 * ① 提示词外置之后，「线上跑的到底是哪一版」必须能被问出来（`GET /admin/prompts`
 *    给出每个 agent 的来源文件与 digest）。没有这个出口时，排查只能靠进容器 `cat`
 *    文件，而容器的文件可能被挂载覆盖 —— 那时候看到的是宿主的那份，不是进程读到的那份。
 * ② RSI（agentia-harness）要能「改文件 → 让它生效 → 重跑」。重载就是那个「让它生效」。
 * ③ 上面那条「改文件」在**跨机部署**上曾经不成立：harness 写的是自己那台机器的
 *    `remote.prompts` 路径，然后叫远端 reload —— 远端重读的是它自己那份没被改过的
 *    文件，于是候选从来没上线，验证测的是旧提示词，报告里的涨点全是噪声。
 *    `PUT /admin/prompts/:agent` 就是这个死角的出口：正文从 HTTP 过来，落在**服务
 *    自己读的那个文件**上（`registry` 报的 `source` 绝对路径），不再假设共享卷。
 *
 * 为什么不做成「监听文件变化自动重载」：自动重载会把「半写完的文件」当成一版提示词
 * （编辑器写文件不是原子操作），而在跑评测的时候那等于把中间态当成候选。显式触发
 * 让「什么时候生效」变成一个可审计的动作。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { INTENT_ID } from '../agents/registry.js';
import type { ServiceContext } from './context.js';

export function registerAdminRoutes(app: FastifyInstance, ctx: ServiceContext): void {
  app.get('/admin/prompts', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const variant = (req.query as { variant?: string } | undefined)?.variant;
    if (variant !== undefined && variant !== '') {
      if (!ctx.registry.variantNames().includes(variant)) {
        return reply.code(404).send({ error: `没有这个变体：${variant}` });
      }
      const all = ctx.registry.prompts(variant);
      return {
        promptsDir: ctx.config.promptsDir ?? null,
        root: ctx.config.root ?? null,
        variant: ctx.registry.variantMeta(variant),
        intent: all.find((p) => p.agent === INTENT_ID)?.prompt ?? null,
        agents: all.filter((p) => p.agent !== INTENT_ID),
      };
    }
    const all = ctx.registry.prompts();
    return {
      promptsDir: ctx.config.promptsDir ?? null,
      root: ctx.config.root ?? null,
      // 意图层与业务 agent 分开报：它不是可派发目标，混在 `agents` 里会让人以为
      // 有个叫 intent-router 的业务 agent。`null` = 用代码里的内联版本（没有文件可查）
      intent: all.find((p) => p.agent === INTENT_ID)?.prompt ?? null,
      agents: all.filter((p) => p.agent !== INTENT_ID),
      // 变体的 digest 一起报：RSI 的判据 1/2 就是「线上 digest 不变、影子 digest = 候选」，
      // 而这两条都靠**一次请求里同时看到两套**才成立（分两次请求读，中间可能被重载）
      variants: ctx.registry.variantNames().map((name) => {
        const list = ctx.registry.prompts(name);
        return {
          ...ctx.registry.variantMeta(name),
          intent: list.find((p) => p.agent === INTENT_ID)?.prompt ?? null,
          agents: list.filter((p) => p.agent !== INTENT_ID),
        };
      }),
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

  /**
   * 写入一份提示词正文并重载。
   *
   * 写的是**注册表报的那个 source**，不是按 agent id 拼出来的猜测路径：拼路径的写法
   * 在 `agents[].prompt` 用了子目录 / 绝对路径时会写到别处，而「写成功、重载成功、
   * 行为没变」是最难查的一种失败。
   *
   * 全或无：先备份原字节，写失败或重载失败都还原并再重载一次 —— 让调用方拿到一个
   * 明确失败，而不是「文件新、进程旧」的中间态。
   */
  app.put('/admin/prompts/:agent', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    if (ctx.isDraining()) return reply.code(503).send({ error: '服务正在停机，不接受写入' });
    const agent = (req.params as { agent?: string }).agent ?? '';
    const variantRaw = (req.query as { variant?: string } | undefined)?.variant;
    const variant = variantRaw === undefined || variantRaw === '' ? undefined : variantRaw;
    if (variant !== undefined && !ctx.registry.variantNames().includes(variant)) {
      return reply.code(404).send({ error: `没有这个变体：${variant}` });
    }
    const target = ctx.registry.prompts(variant).find((p) => p.agent === agent);
    // 变体的写路径**不回落**：候选要落在 `variants/<名字>/…` 下，写进已发布那份就
    // 等于「影子改线上」——这正是这个功能存在的理由反过来了。所以这里取配置里的
    // 相对路径重新拼，而不是用已发布那份的 `source`
    const selection = ctx.registry.list(variant).find((e) => e.id === agent)?.selection;
    const file =
      variant === undefined
        ? target?.prompt.source
        : selection?.prompt === undefined
          ? undefined
          : ctx.registry.variantPath(selection.prompt, variant);
    if (file === undefined) {
      // 404 而不是 400：这是「服务上没有这个可写文件」，调用方该改的是目标，不是正文
      return reply.code(404).send({
        error:
          variant === undefined
            ? `没有可写的提示词文件：${agent}`
            : `agent "${agent}" 没有外置提示词（agents[].prompt），无法给它建变体文件`,
      });
    }
    const text = (req.body as { text?: unknown } | null)?.text;
    if (typeof text !== 'string' || text.trim() === '') {
      return reply.code(400).send({ error: '请求体 {"text": "..."} 必填且非空' });
    }

    let prev = '';
    let existed = false;
    try {
      prev = readFileSync(file, 'utf8');
      existed = true;
    } catch (err) {
      if (variant === undefined) {
        return reply.code(409).send({
          error: `读不到 ${file}：${err instanceof Error ? err.message : String(err)}`,
        });
      }
      // 变体文件第一次创建是**正常**的（RSI 的候选就是往这里写第一版）：
      // 目录多半也还不存在，先把它们建出来。已发布那份读不到则是真事故 ⇒ 上面 409。
      mkdirSync(dirname(file), { recursive: true });
    }
    try {
      writeAtomic(file, text);
      ctx.reload();
    } catch (err) {
      // 还原也要尽力：还原失败时服务跑着的可能是半份候选，必须让调用方知道
      try {
        if (existed) writeAtomic(file, prev);
        else rmSync(file, { force: true });
        ctx.reload();
      } catch (again) {
        req.log.error({ err: again, file }, '还原提示词失败');
      }
      req.log.warn({ err, file }, '写入提示词失败，已还原');
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
        applied: false,
      });
    }
    const after = ctx.registry.prompts(variant).find((p) => p.agent === agent)?.prompt;
    req.log.info(
      { agent, variant: variant ?? '(published)', file, digest: after?.digest },
      '提示词已写入并重载',
    );
    return {
      ok: true,
      agent,
      variant: variant ?? null,
      file,
      digest: after?.digest ?? null,
      bytes: after?.bytes ?? null,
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
      error: `管理提示词需要 admin 角色（当前角色：${principal.roles.join(', ') || '无'}）`,
    });
    return false;
  }
  return true;
}

/**
 * 原子写：同目录临时文件 + rename。
 *
 * 直接 `writeFileSync` 会留一个「读到半份文件」的窗口，而重载可能正好落在那上面 ——
 * 那会把一句没写完的正文当成一版提示词。临时名带随机后缀，两个并发写不会互相覆盖。
 */
function writeAtomic(file: string, text: string): void {
  const tmp = join(dirname(file), `.${randomUUID()}.prompt.tmp`);
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}
