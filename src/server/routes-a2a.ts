/**
 * A2A 路由：`/agents/<id>/a2a`（直连）与 `/a2a`（意图入口）。
 *
 * 两条路的**协议外壳完全一样**（同一套 JSON-RPC、同一套错误码、同一个 `authenticate`），
 * 差别只在「谁来决定派给谁」。这是「A2A 不是鉴权后门」的结构保证：
 * 新入口复用同一批函数，而不是复制一遍再补一行鉴权。
 *
 * 意图入口的返回值是 `Message` 而不是 `Task`（A2A 的 `message/send` 允许两者）：
 * 意图层自己不产生任务，它产出的是一次派发的结果。客户端下一轮带同一个 `contextId`
 * 回来，`gate` 会认出绑定并直接落到那个 agent —— 不需要把意图层伪装成一个 task。
 */

import type { TaskRecord, TraceSink } from '@migor/agentia';
import { resolveDefaultModel } from '@migor/agentia';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentEntry } from '../agents/registry.js';
import type { Principal } from '../auth/principal.js';
import { buildCapabilities } from '../intent/capability.js';
import { candidateList, clarifyTurns } from '../intent/clarify.js';
import type { DispatchDeps } from '../intent/dispatch.js';
import { decideRoute } from '../intent/gate.js';
import { createRouterApp } from '../intent/router.js';
import { subSessionIdOf } from '../intent/session.js';
import type { A2AMessage } from '../protocols/a2a/map.js';
import { agentMessage, messageText, taskReadings } from '../protocols/a2a/map.js';
import type { A2ADeps } from '../protocols/a2a/methods.js';
import {
  handleMessageSend,
  handleTasksCancel,
  handleTasksGet,
  newId,
  parseMessage,
  streamTaskUpdates,
} from '../protocols/a2a/methods.js';
import type { RpcId } from '../protocols/a2a/rpc.js';
import {
  asObject,
  parseRpcRequest,
  RpcError,
  RpcErrorCode,
  requireString,
  rpcErr,
  rpcOk,
  toRpcError,
} from '../protocols/a2a/rpc.js';
import { quotaFromConfig, quotaOptions } from '../tenant/resolve.js';
import type { ServiceContext } from './context.js';
import { dispatchTimeoutMs, intentEnabled, maxClarifyTurns } from './context.js';

/** 在所有 runner 里找这个 taskId（任务 id 全局唯一，跨 agent 查一次即可） */
async function findTask(
  ctx: ServiceContext,
  taskId: string,
): Promise<{ entry: AgentEntry; rec: TaskRecord } | undefined> {
  // 含变体：影子租户跑出来的任务也在这个 store 里（同一个 TaskStore），只查已发布那份
  // 会让 `/tasks/<id>` 对影子任务报 404 —— 而「评测能读回自己的结果」正是 RSI 的前提
  for (const entry of ctx.registry.allEntries()) {
    const rec = await entry.runner.poll(taskId);
    if (rec) return { entry, rec };
  }
  return undefined;
}

function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) {
    // 不该发生：auth 钩子先于所有路由。静默放行会变成鉴权后门。
    throw new RpcError(RpcErrorCode.INVALID_REQUEST, '缺少身份');
  }
  return req.principal;
}

function entryFor(
  ctx: ServiceContext,
  explicitAgentId: string | undefined,
  principal: Principal,
): AgentEntry {
  // 变体按**租户**选，不按请求头选：租户来自鉴权结果（`principal`），请求头能被伪造，
  // 而「谁能拿候选版本跑一遍」必须由凭据决定，不能由调用方自己声明
  const variant = ctx.registry.variantFor(principal.tenant);
  if (!explicitAgentId) return ctx.registry.defaultEntry(variant);
  const entry = ctx.registry.get(explicitAgentId, variant);
  if (!entry) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, `未知 agent：${explicitAgentId}`);
  }
  if (principal.agentIds && !principal.agentIds.includes(entry.id)) {
    // 凭据能访问的范围比 agent 存在性更严：越权与不存在**回同一个码**，
    // 免得调用方能枚举「哪些 agent 存在」
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, `未知 agent：${explicitAgentId}`);
  }
  return entry;
}

function depsOf(ctx: ServiceContext, entry: AgentEntry, principal: Principal): A2ADeps {
  const quota = quotaFromConfig(ctx.config, principal.tenant);
  return {
    entry,
    stores: ctx.stores,
    principal,
    waitTimeoutMs: dispatchTimeoutMs(ctx.config),
    // 配额走唯一入口 `resolveQuota`：A2A 是业务主入口，不接这里 = 配额配置形同虚设
    ...(quota !== undefined ? { quota } : {}),
    // 标签与引擎 handler 同一口径：提示词 digest，而不是模型名
    promptVersion: entry.prompt.digest ?? 'inline',
  };
}

/** 意图入口：判定 → 直连或进意图层 */
async function intentSend(
  ctx: ServiceContext,
  principal: Principal,
  params: unknown,
): Promise<{ result: unknown; action: string; contextId: string }> {
  const p = asObject(params ?? {}, 'params');
  const message = parseMessage(p.message);
  const text = messageText(message).trim();
  if (text.length === 0) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, 'message 里没有文本内容');
  }
  const contextId = message.contextId ?? newId('ctx');
  // 意图层也按变体走：候选版本要能在**同一张派单菜单**上被评（否则「改 description
  // 抢了别人的活」这类失败在影子里看不见 —— 影子跑的是已发布的菜单，就还是老路由）
  const variant = ctx.registry.variantFor(principal.tenant);
  const candidates = ctx.registry.list(variant);

  const decision = intentEnabled(ctx.config)
    ? await decideRoute(
        {
          candidates,
          store: ctx.stores.intentStore,
          maxClarifyTurns: maxClarifyTurns(ctx.config),
        },
        { contextId },
      )
    : {
        kind: 'direct' as const,
        entry: ctx.registry.defaultEntry(variant),
        reason: 'single' as const,
      };

  if (decision.kind === 'direct') {
    // 绑定/单候选/未启用意图层：走同一条 A2A 发送路径（不要另写一份提交逻辑）
    const sent = await handleMessageSend(depsOf(ctx, decision.entry, principal), {
      ...p,
      message: { ...message, contextId },
    });
    return { result: sent.task, action: `direct:${decision.reason}`, contextId };
  }

  const binding = await ctx.stores.intentStore.get(contextId);
  const turnSeq = (binding?.turnSeq ?? 0) + 1;
  const capabilities = buildCapabilities(candidates);

  /**
   * 澄清硬上限：已经问过 `maxClarifyTurns` 轮还没派出去，就列候选、**不再调模型**。
   *
   * 之前这个数只拼进 system prompt（`router.ts`），代码里没有计数 —— 模型想多问就多问，
   * 而配置注释写的是「硬上限」。计数用路由会话历史（见 `intent/clarify.ts` 的理由）。
   */
  const routerSessionId = subSessionIdOf(contextId, 'intent-router');
  const clarifyCap = maxClarifyTurns(ctx.config);
  if ((await clarifyTurns(ctx.stores.sessionStore, routerSessionId)) >= clarifyCap) {
    return {
      result: agentMessage(candidateList(capabilities, clarifyCap), {
        contextId,
        metadata: {
          // 与正常派单同一个结构化字段：客户端能区分「问满了」与「派单成功」
          dispatch: { status: 'needs_input', reason: 'clarify_limit' },
          candidates: capabilities.map((c) => c.id),
        },
      }),
      action: 'intent:clarify_limit',
      contextId,
    };
  }
  /**
   * 这次意图派单的**实际**结果（由 `onDispatched` 回填）。
   *
   * 用对象而不是 `let x: T | undefined`：TS 对「闭包内赋值」的窄化很保守，
   * 在另一个闭包里读会一直报可能是 undefined，于是到处要写非空断言 —— 那反而更危险。
   */
  const routed: {
    agentId?: string;
    taskId?: string;
    /** 派单三态（done / needs_input / accepted / failed）—— 唯一的结构化成败来源 */
    status?: string;
    reason?: string;
  } = {};

  const deps: DispatchDeps = {
    baseUrl: ctx.config.server.publicUrl,
    internalToken: ctx.internalToken,
    tenant: principal.tenant,
    contextId,
    turnSeq,
    capabilities,
    timeoutMs: dispatchTimeoutMs(ctx.config),
    queue: ctx.queue,
    onResult: (result) => {
      routed.status = result.status;
      if ('reason' in result && typeof result.reason === 'string') routed.reason = result.reason;
      if (result.status === 'needs_input' && result.question !== undefined) {
        routed.reason = result.question;
      }
    },
    onDispatched: async ({ agentId, taskId }) => {
      // 记下这次真派给了谁：下面的事件与响应都要用它（这是唯一的真值来源）
      routed.agentId = agentId;
      routed.taskId = taskId;
      await ctx.stores.intentStore.put({
        contextId,
        agentId,
        subSessionId: subSessionIdOf(contextId, agentId),
        lastTaskId: taskId,
        turnSeq,
        updatedAt: Date.now(),
      });
    },
  };

  // 路由决策要能事后审（判据 25）：把 `intent.route` 作为**事件**写进 router run 的根 span。
  // 放在这个 decorator 里而不是埋进 dispatch 工具：决策发生在工具调用之前，
  // 挂到工具上一次「决定不派发」的 run 就没有这个事件了。
  const annotator: TraceSink = {
    export(trace) {
      const root = trace.spans.find((sp) => sp.spanId === trace.rootSpanId);
      root?.events.push({
        time: Date.now(),
        name: 'intent.route',
        body: {
          // dispatch 工具一返回就写进 `routed`，而 export 发生在 run 收尾之后 ——
          // 顺序天然正确，不需要额外同步。没派发时如实说「未派发」，不再用占位措辞
          chosen: routed.agentId ?? '(未派发)',
          ...(routed.taskId !== undefined ? { taskId: routed.taskId } : {}),
          candidates: capabilities.map((c) => c.id),
          reason: 'intent',
        },
      });
    },
  };

  // 意图层的 system：外置文件优先（随 `/admin/reload` 一起换，见 Registry.intentPrompt）。
  // 每请求重读一次内存里的这份字符串 —— 文件本身只在重载时读盘
  const intentPrompt = ctx.registry.intentPrompt(variant);
  const app = createRouterApp({
    deps,
    maxClarifyTurns: maxClarifyTurns(ctx.config),
    ...(intentPrompt !== undefined ? { system: intentPrompt.text } : {}),
    // 顺序有意义：decorator 先跑，后续 sink 拿到的才是带 `intent.route` 的同一份 trace
    sinks: [annotator, ...ctx.sinks],
  });

  // 走服务级在飞账本：意图层是同步 `app.run`，不经过 runner，停机时 `runner.drain()`
  // 不知道它存在 —— 不登记就会被进程退出掐断（还会被日志里的「引擎已排空」掩盖）。
  const outcome = await ctx.trackRun(() =>
    app.run([{ role: 'user', content: text }], {
      /**
       * 意图层自己的会话历史。
       *
       * 不传的话 router 每轮都是「第一次见你」：一句「我刚才让你记住的是什么」会被它
       * 当成孤立闲聊，然后**自己回答**（不进 dispatch）—— 2026-11-28 真机实测到这一幕：
       * 直连模式下第二轮正确答出「成本控制」，走意图层却回「这是我们这段对话的第一句」。
       *
       * 会话 id 加 `#intent-router` 后缀，与子 agent 的 `${contextId}#${agentId}` 同构：
       * 两者共用 contextId 但历史分开，否则 router 的调度推理会混进业务对话。
       */
      session: { store: ctx.stores.sessionStore, id: subSessionIdOf(contextId, 'intent-router') },
      labels: {
        tenant: principal.tenant,
        agent: 'intent-router',
        turnSeq: String(turnSeq),
        via: principal.via,
      },
      // 调度本身也是这个租户的花费，同样受配额约束（而不是只有子任务受约束）
      ...quotaOptions(quotaFromConfig(ctx.config, principal.tenant)),
    }),
  );

  /**
   * 被派单任务的读数（usage / toolCalls / iterations）。
   *
   * 意图入口返回的是 `Message` 而不是 `Task`，但评测与计费要看的是「这一单派出去之后
   * 花了多少、调了哪些能力」，不是「调度器自己花了多少」。此前 metadata.usage 只报
   * router 自己那一份、`toolCalls` 完全没有 —— harness 的远程成本门与技能归因因此
   * 系统性失真，而报告看起来完全正常。
   */
  const dispatched =
    routed.agentId !== undefined && routed.taskId !== undefined
      ? { agentId: routed.agentId, taskId: routed.taskId }
      : undefined;
  const readings: Partial<ReturnType<typeof taskReadings>> =
    dispatched === undefined
      ? {}
      : await (async () => {
          const entry = ctx.registry.get(dispatched.agentId, variant);
          if (entry === undefined) return {};
          const rec = await entry.runner.poll(dispatched.taskId);
          return rec === undefined ? {} : taskReadings(rec);
        })();
  const routerUsage = (() => {
    const u = outcome.result.trace.totalUsage;
    return {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheCreationTokens: u.cacheCreationTokens,
      totalTokens: u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens,
      ...(u.costEstimate !== undefined ? { costUsd: u.costEstimate } : {}),
    };
  })();

  // 意图层不产生 task：它产出的是一次派发的结果，作为 Message 返回（A2A 允许）
  const replyMsg: A2AMessage = agentMessage(outcome.result.finalText || '（调度器没有产出内容）', {
    contextId,
    // 结构化地告诉客户端「谁答的」+「花了多少」。正文里也常提到 agent 名字，
    // 但那是措辞，拿它做评测读数会在模型换个说法时静默失真
    metadata: {
      ...(routed.agentId !== undefined ? { routedTo: routed.agentId, taskId: routed.taskId } : {}),
      // 意图层自己用的模型（与 agent 的 model 同源，都是引擎的缺省解析）
      model: resolveDefaultModel(),
      // 派单三态：客户端据此判「能不能直接用」（而不是从模型的措辞里猜）
      ...(routed.status !== undefined
        ? {
            dispatch: {
              status: routed.status,
              ...(routed.agentId !== undefined ? { agentId: routed.agentId } : {}),
              ...(routed.taskId !== undefined ? { taskId: routed.taskId } : {}),
              ...(routed.reason !== undefined ? { reason: routed.reason } : {}),
            },
          }
        : {}),
      // 轮次与用量：**被派单任务**的优先。没有任务（没派出去 / 查询失败）才退回
      // 调度器自己那份，并用 `usageSource` 明确说是哪一份 —— 两种成本混在一起，
      // 「这条用例贵了」就永远归因不到「是模型变贵了还是调度层在烧钱」。
      iterations: readings.iterations ?? outcome.result.iterations,
      usage: readings.usage ?? routerUsage,
      usageSource: readings.usage !== undefined ? 'task' : 'router',
      ...(readings.toolCalls !== undefined ? { toolCalls: readings.toolCalls } : {}),
      // 工具调用总次数（含普通 @Tool）。上面那份数组只覆盖技能 / 子 agent / MCP 工具，
      // 业务 agent 的查单、算账这类普通工具不会出现在里面
      ...(readings.toolCallCount !== undefined ? { toolCallCount: readings.toolCallCount } : {}),
      // 工具**明细**（名字 + 入参）：远程断言「调的是哪张单、参数对不对」只认这一份，
      // 上面两项一个没有名字、一个没有参数
      ...(readings.toolInvocations !== undefined
        ? { toolInvocations: readings.toolInvocations }
        : {}),
      // 调度成本单独留一份（诊断「意图层的额外开销」时不用再翻 trace）
      routerUsage,
    },
  });
  return {
    result: replyMsg,
    action: `intent:${outcome.result.stopReason}`,
    contextId,
  };
}

export function registerA2ARoutes(app: FastifyInstance, ctx: ServiceContext): void {
  async function rpc(req: FastifyRequest, reply: FastifyReply, explicitAgentId?: string) {
    // 停机中不再接单：503 是「稍后重试」，客户端能据此退避；此前 A2A 会一路走到
    // runner.submit 抛错，回成 JSON-RPC -32603「内部错误」—— 客户端会当成服务坏了，
    // 而真正该做的是重试到别的副本。
    if (ctx.isDraining()) {
      return reply.status(503).send({ error: '服务正在停机，请稍后重试' });
    }
    const body = req.body;
    let rpcId: RpcId = null;
    try {
      const parsed = parseRpcRequest(body);
      rpcId = parsed.id;
      const principal = principalOf(req);

      if (parsed.method === 'message/stream') {
        await handleStream(ctx, reply, principal, parsed.params, explicitAgentId);
        return;
      }

      let result: unknown;
      switch (parsed.method) {
        case 'message/send': {
          if (explicitAgentId) {
            const entry = entryFor(ctx, explicitAgentId, principal);
            const sent = await handleMessageSend(depsOf(ctx, entry, principal), parsed.params);
            result = sent.task;
            req.log.info(
              {
                agent: entry.id,
                action: sent.action,
                tenant: principal.tenant,
                subject: principal.subject,
              },
              'a2a message/send',
            );
          } else {
            const sent = await intentSend(ctx, principal, parsed.params);
            result = sent.result;
            req.log.info(
              { action: sent.action, tenant: principal.tenant, subject: principal.subject },
              'a2a message/send (intent entry)',
            );
          }
          break;
        }
        case 'tasks/get': {
          const args = asObject(parsed.params ?? {}, 'params');
          const id = requireString(args.id, 'params.id');
          if (explicitAgentId) {
            const entry = entryFor(ctx, explicitAgentId, principal);
            result = await handleTasksGet(depsOf(ctx, entry, principal), parsed.params);
          } else {
            const found = await findTask(ctx, id);
            if (!found) throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${id}`);
            result = await handleTasksGet(depsOf(ctx, found.entry, principal), parsed.params);
          }
          break;
        }
        case 'tasks/cancel': {
          const args = asObject(parsed.params ?? {}, 'params');
          const id = requireString(args.id, 'params.id');
          if (explicitAgentId) {
            const entry = entryFor(ctx, explicitAgentId, principal);
            result = await handleTasksCancel(depsOf(ctx, entry, principal), parsed.params);
          } else {
            const found = await findTask(ctx, id);
            if (!found) throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${id}`);
            result = await handleTasksCancel(depsOf(ctx, found.entry, principal), parsed.params);
          }
          break;
        }
        default:
          throw new RpcError(
            RpcErrorCode.METHOD_NOT_FOUND,
            `不支持的方法：${parsed.method}（v1 只有 message/send、message/stream、tasks/get、tasks/cancel）`,
          );
      }

      return reply.send(rpcOk(rpcId, result));
    } catch (err) {
      const e = toRpcError(err);
      if (e.code === RpcErrorCode.INTERNAL_ERROR) req.log.error({ err }, 'a2a 内部错误');
      return reply.status(200).send(rpcErr(rpcId, e.code, e.message, e.data));
    }
  }

  async function handleStream(
    ctx2: ServiceContext,
    reply: FastifyReply,
    principal: Principal,
    params: unknown,
    explicitAgentId: string | undefined,
  ): Promise<void> {
    const p = asObject(params ?? {}, 'params');
    const message = parseMessage(p.message);
    const contextId = message.contextId ?? newId('ctx');

    // 先 head 再写：hijack 之后 Fastify 不再碰这个响应
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // 反代（nginx）会缓冲 SSE：这个头是给它看的
      'x-accel-buffering': 'no',
    });
    const frame = (payload: unknown): void => {
      raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const abort = new AbortController();
    raw.on('close', () => abort.abort());

    try {
      if (!explicitAgentId && intentEnabled(ctx2.config)) {
        // 意图入口的流：调度是一次性动作，没有可订阅的任务 ⇒ 跑完发一帧收口
        const sent = await intentSend(ctx2, principal, params);
        frame(rpcOk(null, { kind: 'artifact-update', ...artifactOf(sent.result) }));
        return;
      }
      const entry = entryFor(ctx2, explicitAgentId, principal);
      const deps = depsOf(ctx2, entry, principal);
      const sent = await handleMessageSend(deps, {
        ...p,
        message: { ...message, contextId },
        configuration: { blocking: false },
      });
      frame(rpcOk(null, sent.task));
      await streamTaskUpdates(
        deps,
        sent.task.id,
        sent.task.contextId,
        (evt) => frame(rpcOk(null, evt)),
        { signal: abort.signal },
      );
    } catch (err) {
      frame(rpcErr(null, ...(Object.values(toRpcError(err)) as [number, string])));
    } finally {
      raw.end();
    }
  }

  app.post('/a2a', (req, reply) => rpc(req, reply));
  app.post('/agents/:id/a2a', (req, reply) => {
    const { id } = req.params as { id: string };
    return rpc(req, reply, id);
  });
}

function artifactOf(result: unknown): Record<string, unknown> {
  if (result !== null && typeof result === 'object' && 'parts' in result) {
    const msg = result as A2AMessage;
    const text = messageText(msg);
    return {
      taskId: 'intent',
      contextId: msg.contextId ?? 'unknown',
      artifact: { artifactId: 'intent-final', name: 'final', parts: [{ kind: 'text', text }] },
      lastChunk: true,
    };
  }
  return {
    taskId: 'intent',
    contextId: 'unknown',
    artifact: {
      artifactId: 'intent-final',
      name: 'final',
      parts: [{ kind: 'text', text: JSON.stringify(result) }],
    },
    lastChunk: true,
  };
}
