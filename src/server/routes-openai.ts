/**
 * OpenAI 兼容端点：让现成客户端（LibreChat / LobeChat / 各种 SDK）零改造接入。
 *
 * 三个真实的语义差异，都显式处理而不是糊过去：
 *
 * 1. **它是有状态的**（`messages[]` 全量），而 agentia 的 `run` 也接受全量消息 ——
 *    所以直接换算过去即可，**不用 sessionId**。反过来「用 sessionId 接多轮」会与
 *    客户端自己带的历史打架（两边各记一半）。
 * 2. **客户端的 `system` 消息无处安放**：agent 的 system 是应用级的（`createApp` 时定死）。
 *    这里把它前置到第一条 user 消息里，而不是静默丢弃 —— 丢弃会让「你按我说的角色回答」
 *    这类指令凭空消失，用户只会觉得「模型不听话」。已知粗糙处写在 docs/decisions.md。
 * 3. **`stream: true` 目前是单块**：跑完一次性发 `delta` + `[DONE]`。对客户端合法
 *    （它只是拿不到逐字效果），换来的是一条不会因为流管理出错而挂住的路径。
 */

import type { MessageParam } from '@migor/agentia';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Principal } from '../auth/principal.js';
import { quotaFromConfig, quotaOptions } from '../tenant/resolve.js';
import type { ServiceContext } from './context.js';
import { dispatchTimeoutMs } from './context.js';

interface OpenAIMessage {
  role?: string;
  content?: string | Array<{ type?: string; text?: string }>;
}

interface ChatBody {
  model?: string;
  messages?: OpenAIMessage[];
  stream?: boolean;
}

function flatten(content: OpenAIMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p.type === 'text' ? String(p.text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * OpenAI messages → agentia messages。
 *
 * 客户端 `system` 会被并进第一条 user（用 `【背景】` 标出来）。中间出现多条连续同角色
 * 的消息时合并 —— 模型厂商的角色交替校验会拒绝 `user, user`。
 */
export function toAgentMessages(raw: readonly OpenAIMessage[]): MessageParam[] {
  const systemParts: string[] = [];
  const out: MessageParam[] = [];
  for (const m of raw) {
    const role = m.role;
    const text = flatten(m.content);
    if (text.length === 0) continue;
    if (role === 'system' || role === 'developer') {
      systemParts.push(text);
      continue;
    }
    const targetRole: 'user' | 'assistant' = role === 'assistant' ? 'assistant' : 'user';
    const last = out[out.length - 1];
    if (last && last.role === targetRole) {
      out[out.length - 1] = { role: targetRole, content: `${flatten(last.content)}\n${text}` };
      continue;
    }
    out.push({ role: targetRole, content: text });
  }
  if (systemParts.length > 0) {
    const prefix = `【背景】${systemParts.join('\n')}`;
    const first = out[0];
    if (first && first.role === 'user') {
      out[0] = { role: 'user', content: `${prefix}\n\n${flatten(first.content)}` };
    } else {
      out.unshift({ role: 'user', content: prefix });
    }
  }
  return out;
}

/** `model` 字段既能选 agent，也能只是占位（OpenAI 客户端必填这个字段） */
function resolveAgent(ctx: ServiceContext, model: string | undefined): string {
  if (model && ctx.registry.has(model)) return model;
  return ctx.registry.defaultId;
}

export function registerOpenAIRoutes(app: FastifyInstance, ctx: ServiceContext): void {
  /** 很多客户端启动时会先拉模型列表，没有它就直接报「无可用模型」 */
  app.get('/v1/models', async (req) => {
    const principal = req.principal as Principal | undefined;
    // 与 A2A 的 `agentIds` 授权同一口径：列表只报这把凭据能访问的 agent。
    // 不过滤时，一个只能碰 billing 的 key 也能枚举出所有 agent 的名字与描述。
    const visible = ctx.registry
      .list()
      .filter((e) => principal?.agentIds === undefined || principal.agentIds.includes(e.id));
    return {
      object: 'list',
      data: visible.map((e) => ({
        id: e.id,
        object: 'model',
        created: 0,
        owned_by: e.card.name,
      })),
    };
  });

  app.post('/v1/chat/completions', async (req: FastifyRequest, reply: FastifyReply) => {
    // 与 A2A 同一条停机语义：draining 时回 503（可重试），客户端据此退避到别的副本
    if (ctx.isDraining()) {
      return reply.status(503).send({ error: { message: '服务正在停机，请稍后重试' } });
    }
    const body = (req.body ?? {}) as ChatBody;
    const principal = req.principal as Principal | undefined;
    if (!principal) return reply.status(401).send({ error: { message: '缺少身份' } });
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return reply.status(400).send({ error: { message: 'messages 必须是非空数组' } });
    }

    const agentId = resolveAgent(ctx, body.model);
    const entry = ctx.registry.require(agentId);
    if (principal.agentIds && !principal.agentIds.includes(agentId)) {
      return reply.status(404).send({ error: { message: `model ${agentId} 不存在` } });
    }

    const messages = toAgentMessages(body.messages);
    const labels = {
      tenant: principal.tenant,
      agent: agentId,
      via: principal.via,
      protocol: 'openai',
    };
    // 租户预算：OpenAI 端点也是业务主入口，不能只有引擎原生路由受配额约束
    const quota = quotaOptions(quotaFromConfig(ctx.config, principal.tenant));

    let outcome: Awaited<ReturnType<typeof entry.app.run>>;
    try {
      // `trackRun`：这条是同步 `app.run`，不经过 runner —— 不登记的话停机会掐断它
      outcome = await ctx.trackRun(() => entry.app.run(messages, { labels, ...quota }));
    } catch (err) {
      req.log.error(
        { err, agentId, tenant: principal.tenant, subject: principal.subject },
        'openai 兼容端点执行失败',
      );
      return reply.status(500).send({ error: { message: '执行失败', type: 'server_error' } });
    }

    const text = outcome.result.finalText ?? '';
    const usage = outcome.result.trace.totalUsage;
    const id = `chatcmpl-${outcome.run.runId.slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (body.stream === true) {
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: agentId,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      };
      raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
      raw.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: agentId,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      raw.write('data: [DONE]\n\n');
      raw.end();
      return undefined;
    }

    return reply.send({
      id,
      object: 'chat.completion',
      created,
      model: agentId,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens,
      },
      // 非标准字段：把引擎侧读数带出来，便于对账（客户端会忽略它）
      agentia: {
        runId: outcome.run.runId,
        stopReason: outcome.result.stopReason,
        timeoutMs: dispatchTimeoutMs(ctx.config),
      },
    });
  });
}
