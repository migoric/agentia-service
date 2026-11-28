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

import { isAbsolute, resolve } from 'node:path';
import type { AgentApp, SessionStore, TaskStore, TraceSink } from '@migor/agentia';
import { AsyncRunner, resolveDefaultModel } from '@migor/agentia';
import type { AgentDefinition } from '../agents/manifest.js';
import { getAgentDefinition, listAgentIds } from '../agents/manifest.js';
import type { AgentSelection, ServiceConfig } from '../config.js';
import type { AgentCard } from './card.js';
import { buildAgentCard } from './card.js';
import { loadPromptFile } from './prompt-file.js';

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
  /**
   * 这个 agent 的 system 从哪来。
   *
   * 全部字段都可选：没有 `agents[].prompt` 时用代码里的内联默认，那也是一种合法状态
   * （新仓开箱即跑靠它）。`digest` 是「这一版提示词」的身份 —— `/admin/prompts` 与
   * trace 的 `promptVersion` 标签都用它，重载前后比它就知道有没有真的换掉。
   */
  prompt: AgentPromptInfo;
}

export interface AgentPromptInfo {
  /** 来源文件（绝对路径）；缺席 = 内联默认 */
  readonly source?: string;
  /** 正文 sha256 前 12 位 */
  readonly digest?: string;
  readonly bytes?: number;
  /** frontmatter 里声明的 name（与 agentId 不一致通常是挂错了文件） */
  readonly declaredName?: string;
  readonly nameMismatch?: boolean;
}

/**
 * 意图层的提示词（`intent.prompt`）；`undefined` = 用 `intent/router.ts` 里的内联版本。
 *
 * 与 agent 提示词放在同一张注册表里，是因为它们共享同一个生命周期：启动期加载、
 * `/admin/reload` 原子换掉。分成两套加载路径的话，重载只换了一半是最难查的一种状态 ——
 * 表现是「改了 router.md，业务 agent 变了、router 没变」，而两边的 digest 都正常。
 */
/** 意图层在 `/admin/prompts` 与重载回执里的 id（它不在 `agents[]` 里，得有个固定名字） */
export const INTENT_ID = 'intent-router';

export interface IntentPrompt {
  /** 渲染后的正文（`{{maxClarifyTurns}}` 已替换） */
  readonly text: string;
  readonly info: AgentPromptInfo;
}

/** 一次重载的结果：谁变了、谁没变。**没有「失败」这一项** —— 失败会抛，旧表不动 */
export interface ReloadSummary {
  readonly changed: Array<{
    agent: string;
    /** 重载前的 digest（缺席 = 之前是内联默认） */
    before?: string;
    after?: string;
    source?: string;
    bytes?: number;
  }>;
  readonly unchanged: string[];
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
  #byId: Map<string, AgentEntry>;
  /** 意图层提示词（`intent.prompt`）；`undefined` = 用内联默认 */
  #intent: IntentPrompt | undefined;
  readonly #defaultId: string;

  readonly #opts: RegistryOptions;

  constructor(opts: RegistryOptions) {
    this.#opts = opts;
    const configured = opts.config.agents.filter((a) => a.enabled !== false);
    if (configured.length === 0) {
      throw new RegistryError('service.json 里所有 agent 都是 enabled:false —— 没有可服务的 agent');
    }
    this.#byId = this.#buildEntries(configured);
    this.#intent = this.#loadIntentPrompt();

    const declared = configured.find((a) => a.default === true);
    this.#defaultId = declared?.id ?? configured[0]?.id ?? '';
    if (this.#defaultId === '') {
      throw new RegistryError('无法确定默认 agent（agents 数组为空？）');
    }
  }

  /**
   * 重载提示词文件 —— **先建新表，再整体换**。
   *
   * 不用「就地改每个 entry」的理由是原子性：逐个替换时，如果第 3 个 agent 的文件坏了，
   * 前 2 个已经生效、后 1 个还是旧的 —— 那是一个既不是旧版也不是新版的中间态，而它
   * 会一直服务下去，直到有人发现某个 agent 的话术不对。这里抛错 ⇒ `#byId` 一次都没动。
   *
   * 换表之后**在飞的任务照常**：`AsyncRunner.poll` 读的是共享 `TaskStore`（按 id），
   * 新 runner 查得到旧任务；旧的 app/runner 只是不再被新请求引用，跑完自然回收。
   */
  reload(): ReloadSummary {
    const configured = this.#opts.config.agents.filter((a) => a.enabled !== false);
    const next = this.#buildEntries(configured);
    const changed: ReloadSummary['changed'] = [];
    const unchanged: string[] = [];
    for (const [id, entry] of next) {
      const before = this.#byId.get(id)?.prompt;
      if (before?.digest === entry.prompt.digest) {
        unchanged.push(id);
        continue;
      }
      changed.push({
        agent: id,
        ...(before?.digest !== undefined ? { before: before.digest } : {}),
        ...(entry.prompt.digest !== undefined ? { after: entry.prompt.digest } : {}),
        ...(entry.prompt.source !== undefined ? { source: entry.prompt.source } : {}),
        ...(entry.prompt.bytes !== undefined ? { bytes: entry.prompt.bytes } : {}),
      });
    }
    // 意图层与业务 agent **同一批换**：只换一半时，router 会把活派给一个刚换了提示词的
    // agent，而它自己的规则还是旧的 —— 两边都不算错，合起来却是一份没被验证过的组合
    const nextIntent = this.#loadIntentPrompt();
    const beforeIntent = this.#intent?.info.digest;
    const afterIntent = nextIntent?.info.digest;
    if (beforeIntent !== afterIntent) {
      changed.push({
        agent: INTENT_ID,
        ...(beforeIntent !== undefined ? { before: beforeIntent } : {}),
        ...(afterIntent !== undefined ? { after: afterIntent } : {}),
        ...(nextIntent?.info.source !== undefined ? { source: nextIntent.info.source } : {}),
        ...(nextIntent?.info.bytes !== undefined ? { bytes: nextIntent.info.bytes } : {}),
      });
    }
    this.#byId = next;
    this.#intent = nextIntent;
    return { changed, unchanged };
  }

  /**
   * 当前每个 agent 的提示词来源（`/admin/prompts` 的出口）。
   *
   * 意图层排在最前、用固定 id `intent-router` 报出来：harness 的漂移预检按这个 id
   * 就能验证「远端跑的是不是这一份」，而不需要为它单开一个接口。
   */
  prompts(): Array<{ agent: string; prompt: AgentPromptInfo }> {
    const intent =
      this.#intent === undefined ? [] : [{ agent: INTENT_ID, prompt: this.#intent.info }];
    return [...intent, ...this.list().map((e) => ({ agent: e.id, prompt: e.prompt }))];
  }

  /** 意图层提示词（渲染后）；没配 `intent.prompt` 时 `undefined` ⇒ 用内联默认 */
  intentPrompt(): IntentPrompt | undefined {
    return this.#intent;
  }

  /**
   * 读 `intent.prompt`。
   *
   * 缺文件 / 空文件在**启动期**就抛（与 agent 提示词同一条纪律）：意图层是每个请求的
   * 入口，它带着一个空 system 服务下去，症状是「派单质量突然变差」而不是任何报错。
   */
  #loadIntentPrompt(): IntentPrompt | undefined {
    const rel = this.#opts.config.intent?.prompt;
    if (rel === undefined) return undefined;
    const abs = this.#absOf(rel);
    const loaded = loadPromptFile(abs);
    const turns = this.#opts.config.intent?.maxClarifyTurns ?? 3;
    return {
      // 占位符渲染放在读取之后：digest 算的是**文件正文**，不是渲染结果 ——
      // 否则改一下 maxClarifyTurns 就会让「提示词变了吗」误报成变了
      text: loaded.text.replaceAll('{{maxClarifyTurns}}', String(turns)),
      info: { source: abs, digest: loaded.digest, bytes: loaded.bytes },
    };
  }

  /** `promptsDir` 里的相对路径 → 绝对路径（agent 与意图层共用一条规则） */
  #absOf(rel: string): string {
    const base =
      this.#opts.config.promptsDir !== undefined
        ? resolve(this.#opts.config.root ?? '.', this.#opts.config.promptsDir)
        : (this.#opts.config.root ?? '.');
    return isAbsolute(rel) ? rel : resolve(base, rel);
  }

  #buildEntries(configured: AgentSelection[]): Map<string, AgentEntry> {
    const byId = new Map<string, AgentEntry>();
    for (const sel of configured) {
      const def = getAgentDefinition(sel.id);
      if (!def) {
        throw new RegistryError(
          `service.json 里的 agent "${sel.id}" 没有在 src/agents/manifest.ts 注册。` +
            `已注册：${listAgentIds().join(', ') || '（空）'}`,
        );
      }
      const client = this.#opts.clientFactory?.(sel.id);
      const loaded = this.#loadPrompt(sel);
      const app = def.build({
        ...(client ? { client } : {}),
        ...(loaded.text !== undefined ? { system: loaded.text } : {}),
        ...(this.#opts.sinks ? { sinks: this.#opts.sinks } : {}),
        ...(sel.maxCostUsd !== undefined ? { maxCostUsd: sel.maxCostUsd } : {}),
        ...(sel.maxTotalTokens !== undefined ? { maxTotalTokens: sel.maxTotalTokens } : {}),
      });
      // 与 store 同源：重载后新 runner 仍读同一个 store，所以旧任务照常可查
      const runner = new AsyncRunner(app, {
        store: this.#opts.store,
        sessionStore: this.#opts.sessionStore,
        ...(client ? { client } : {}),
        ...(this.#opts.config.limits?.concurrency !== undefined
          ? { concurrency: this.#opts.config.limits.concurrency }
          : {}),
        ...(this.#opts.config.limits?.maxQueued !== undefined
          ? { maxQueued: this.#opts.config.limits.maxQueued }
          : {}),
      });
      byId.set(sel.id, {
        id: sel.id,
        def,
        selection: sel,
        app,
        model: resolveDefaultModel(),
        prompt: loaded.info,
        card: buildAgentCard({
          def,
          agentId: sel.id,
          publicUrl: this.#opts.config.server.publicUrl,
          model: sel.model ?? def.defaultModel,
        }),
        runner,
      });
    }
    return byId;
  }

  /**
   * 解析 `agents[].prompt`。相对路径相对 `promptsDir`（没配就是配置文件所在目录）。
   *
   * 缺文件**在启动期就抛**：拖到第一次请求才炸的话，那个 agent 会在「能收单、跑就错」
   * 的状态下待很久，而错误落在用户请求上。
   */
  #loadPrompt(sel: AgentSelection): { info: AgentPromptInfo; text?: string } {
    if (sel.prompt === undefined) return { info: {} };
    const abs = this.#absOf(sel.prompt);
    const loaded = loadPromptFile(abs);
    return {
      text: loaded.text,
      info: {
        source: abs,
        digest: loaded.digest,
        bytes: loaded.bytes,
        ...(loaded.declaredName !== undefined ? { declaredName: loaded.declaredName } : {}),
        ...(loaded.declaredName !== undefined && loaded.declaredName !== sel.id
          ? { nameMismatch: true }
          : {}),
      },
    };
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
