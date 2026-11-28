/**
 * agent 运行时注册表：`agentId → { app, runner, card }`。
 *
 * **一个 agent 一个 `AsyncRunner`，共用同一个 `TaskStore` 与 `SessionStore`。**
 *
 * 这是引擎**受支持的形状**（`AsyncRunner` 按 `ownerId` 区分任务归属，
 * `examples/super-agent` 就是两个 runner 共用一个 store），而不是「进程内编排图」。
 * 关键区别在**隔离面**：每个 runner 绑一个 app ⇒ 菜单（工具集）隔离、并发槽隔离、
 * 超时与预算隔离都成立；不成立的是「一个 agent 崩了不影响别的」——那需要拆进程。
 *
 * ADR D3 的原话是「一进程一实例」，落地时收窄成「一 agent 一 runner」：
 * 前者是 serve() 只收一个 handler 时代的结论，而 service 本来就要装多个 agent
 * （`service.json` 的 `agents[]` 就是复数）。这个偏离记在 docs/decisions.md。
 */

import type { AgentApp, SessionStore, TaskStore, TraceSink } from '@migor/agentia';
import { AsyncRunner, resolveDefaultModel } from '@migor/agentia';
import type { AgentDefinition } from '../agents/manifest.js';
import { getAgentDefinition, listAgentIds } from '../agents/manifest.js';
import type { AgentSelection, ServiceConfig } from '../config.js';
import type { AgentCard } from './card.js';
import { buildAgentCard } from './card.js';

export interface AgentEntry {
  id: string;
  def: AgentDefinition;
  selection: AgentSelection;
  /** A2A agent-card；`/agents/<id>/.well-known/agent-card.json` 与默认入口都用它 */
  card: AgentCard;
  /** 装配好的 app —— 意图层与 OpenAI 兼容端点直接 `app.run()`（同步语义） */
  app: AgentApp;
  runner: AsyncRunner;
  /**
   * 这个 agent **实际生效**的模型。
   *
   * 必须用引擎的 `resolveDefaultModel()` 而不是 `def.defaultModel` 或
   * `selection.model`：后两个是「声明」，而 agent 的 build 并不传 model —— 真正生效的是
   * `AGENTIA_MODEL` env 或引擎缺省。A2A 把它报给客户端，harness 的评测报告也读它判
   * 「两轮是不是同一个模型」—— 报错等于让人拿换了模型的两次跑分互相比。
   */
  model: string;
}

export interface RegistryOptions {
  config: ServiceConfig;
  store: TaskStore;
  sessionStore: SessionStore;
  sinks?: TraceSink[];
  /** 覆盖模型客户端（零 key 验证）；`label` 是 agent id，便于在回答里认出谁答的 */
  clientFactory?: (agentId: string) => import('@migor/agentia').ModelClient | undefined;
}

export class RegistryError extends Error {
  override readonly name = 'RegistryError';
}

export class Registry {
  readonly #byId = new Map<string, AgentEntry>();
  readonly #defaultId: string;

  constructor(opts: RegistryOptions) {
    const configured = opts.config.agents.filter((a) => a.enabled !== false);
    if (configured.length === 0) {
      throw new RegistryError('service.json 里所有 agent 都是 enabled:false —— 没有可服务的 agent');
    }

    for (const sel of configured) {
      const def = getAgentDefinition(sel.id);
      if (!def) {
        throw new RegistryError(
          `service.json 里的 agent "${sel.id}" 没有在 src/agents/manifest.ts 注册。` +
            `已注册：${listAgentIds().join(', ') || '（空）'}`,
        );
      }
      const client = opts.clientFactory?.(sel.id);
      const app = def.build({
        ...(client ? { client } : {}),
        ...(opts.sinks ? { sinks: opts.sinks } : {}),
        ...(sel.maxCostUsd !== undefined ? { maxCostUsd: sel.maxCostUsd } : {}),
        ...(sel.maxTotalTokens !== undefined ? { maxTotalTokens: sel.maxTotalTokens } : {}),
      });
      const runner = new AsyncRunner(app, {
        store: opts.store,
        sessionStore: opts.sessionStore,
        ...(client ? { client } : {}),
        ...(opts.config.limits?.concurrency !== undefined
          ? { concurrency: opts.config.limits.concurrency }
          : {}),
        ...(opts.config.limits?.maxQueued !== undefined
          ? { maxQueued: opts.config.limits.maxQueued }
          : {}),
      });
      this.#byId.set(sel.id, {
        id: sel.id,
        def,
        selection: sel,
        app,
        model: resolveDefaultModel(),
        card: buildAgentCard({
          def,
          agentId: sel.id,
          publicUrl: opts.config.server.publicUrl,
          model: sel.model ?? def.defaultModel,
        }),
        runner,
      });
    }

    const declared = configured.find((a) => a.default === true);
    this.#defaultId = declared?.id ?? configured[0]?.id ?? '';
    if (this.#defaultId === '') {
      throw new RegistryError('无法确定默认 agent（agents 数组为空？）');
    }
  }

  /** 对外暴露的 agent（只含 enabled） */
  list(): AgentEntry[] {
    return [...this.#byId.values()];
  }

  has(id: string): boolean {
    return this.#byId.has(id);
  }

  get(id: string): AgentEntry | undefined {
    return this.#byId.get(id);
  }

  /** 取不到就抛 —— 调用方要么已经校验过，要么就该响亮点失败 */
  require(id: string): AgentEntry {
    const entry = this.#byId.get(id);
    if (!entry) {
      throw new RegistryError(`未知 agent：${id}（可用：${[...this.#byId.keys()].join(', ')}）`);
    }
    return entry;
  }

  get defaultId(): string {
    return this.#defaultId;
  }

  defaultEntry(): AgentEntry {
    return this.require(this.#defaultId);
  }
}
