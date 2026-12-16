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

import { existsSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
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
  /**
   * 这条 entry 属于哪个变体（`undefined` = 已发布那一份）。
   *
   * 同一个 agent 在两个变体里是**两个 entry**（各自的 app / runner / digest）：
   * 提示词在 `build()` 时就烤进 app 了，共用一个 entry 就不可能有两套 system。
   */
  variant?: string;
}

/** 一个变体的快照（名字、命中它的租户前缀、以及和已发布那份同构的两张表） */
interface VariantTable {
  readonly name: string;
  readonly tenants: readonly string[];
  /** 金丝雀比例（未命中前缀的租户按稳定分桶命中）；缺席 = 不参与比例分流 */
  readonly percent?: number;
  readonly description?: string;
  byId: Map<string, AgentEntry>;
  intent: IntentPrompt | undefined;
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
    /** 变体名；`undefined` = 已发布那一份 */
    variant?: string;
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

/**
 * 租户名的稳定桶（0–99）：FNV-1a 32 位取模。
 *
 * 金丝雀分流必须**按租户确定**而不是按请求随机：同一会话在两版之间抖动会让指标
 * 无法归因（一次对话前半段旧版、后半段新版）。同一租户永远落在同一桶。
 */
export function variantBucket(tenant: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < tenant.length; i++) {
    h ^= tenant.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100;
}

export class RegistryError extends Error {
  override readonly name = 'RegistryError';
}

export class Registry {
  #byId: Map<string, AgentEntry>;
  /** 意图层提示词（`intent.prompt`）；`undefined` = 用内联默认 */
  #intent: IntentPrompt | undefined;
  /** 变体表（影子租户）；键是变体名。空 Map = 没配 `variants`（现行为） */
  #variants: Map<string, VariantTable>;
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
    this.#variants = this.#buildVariants(configured);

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
    // all-or-nothing 的口径要覆盖变体：先全部建好，任何一步抛错就一张表都不换。
    // 只换一半（已发布换了、影子没换）比整体失败更糟 —— 它与「这一轮验的就是这份组合」
    // 的前提直接矛盾，而且没有任何报错。
    const next = this.#buildEntries(configured);
    const nextIntent = this.#loadIntentPrompt();
    const nextVariants = this.#buildVariants(configured);

    const changed: ReloadSummary['changed'] = [];
    const unchanged: string[] = [];
    collectChanges(this.#byId, next, undefined, changed, unchanged);
    if (this.#intent?.info.digest !== nextIntent?.info.digest) {
      changed.push({
        agent: INTENT_ID,
        ...(this.#intent?.info.digest !== undefined ? { before: this.#intent.info.digest } : {}),
        ...(nextIntent?.info.digest !== undefined ? { after: nextIntent.info.digest } : {}),
        ...(nextIntent?.info.source !== undefined ? { source: nextIntent.info.source } : {}),
        ...(nextIntent?.info.bytes !== undefined ? { bytes: nextIntent.info.bytes } : {}),
      });
    }
    for (const [name, table] of nextVariants) {
      const prev = this.#variants.get(name);
      collectChanges(prev?.byId, table.byId, name, changed, unchanged);
      if (prev?.intent?.info.digest !== table.intent?.info.digest) {
        changed.push({
          agent: INTENT_ID,
          variant: name,
          ...(prev?.intent?.info.digest !== undefined ? { before: prev.intent.info.digest } : {}),
          ...(table.intent?.info.digest !== undefined ? { after: table.intent.info.digest } : {}),
          ...(table.intent?.info.source !== undefined ? { source: table.intent.info.source } : {}),
        });
      }
    }

    this.#byId = next;
    this.#intent = nextIntent;
    this.#variants = nextVariants;
    return { changed, unchanged };
  }

  /**
   * 当前每个 agent 的提示词来源（`/admin/prompts` 的出口）。
   *
   * 意图层排在最前、用固定 id `intent-router` 报出来：harness 的漂移预检按这个 id
   * 就能验证「远端跑的是不是这一份」，而不需要为它单开一个接口。
   *
   * @param variant 变体名；不给 = 已发布那一份
   */
  prompts(variant?: string): Array<{ agent: string; prompt: AgentPromptInfo }> {
    const table = variant === undefined ? undefined : this.#requireVariant(variant);
    const intent = table === undefined ? this.#intent : table.intent;
    const list = table === undefined ? [...this.#byId.values()] : [...table.byId.values()];
    const head = intent === undefined ? [] : [{ agent: INTENT_ID, prompt: intent.info }];
    return [...head, ...list.map((e) => ({ agent: e.id, prompt: e.prompt }))];
  }

  /** 配了几个变体（`/admin/prompts` 的出口，给人看「现在有几套并存的版本」） */
  variantNames(): string[] {
    return [...this.#variants.keys()];
  }

  /** 变体的元信息（不含提示词表）：`/admin/prompts` 用它说明「谁走这个变体」 */
  variantMeta(name: string): {
    name: string;
    tenants: string[];
    percent?: number;
    description?: string;
  } {
    const t = this.#requireVariant(name);
    return {
      name: t.name,
      tenants: [...t.tenants],
      ...(t.percent !== undefined ? { percent: t.percent } : {}),
      ...(t.description !== undefined ? { description: t.description } : {}),
    };
  }

  /**
   * 这个租户该走哪个变体；没有命中返回 `undefined`（= 已发布那一份）。
   *
   * 前缀匹配的歧义在配置解析期就被拒掉了（`config.ts` 的 `parseVariants`），所以这里
   * 可以是「第一个命中就返回」——不存在两个都能命中的情况。
   */
  variantFor(tenant: string | undefined): string | undefined {
    if (tenant === undefined) return undefined;
    for (const t of this.#variants.values()) {
      if (t.tenants.some((p) => tenant.startsWith(p))) return t.name;
    }
    // 金丝雀：没命中任何前缀的租户按租户名稳定分桶（同一租户永远同一桶），
    // 各变体按配置顺序占 [0, p1) / [p1, p1+p2) … 的区间；剩下的是已发布那份
    let cursor = 0;
    for (const t of this.#variants.values()) {
      if (t.percent === undefined) continue;
      cursor += t.percent;
      if (variantBucket(tenant) < cursor) return t.name;
    }
    return undefined;
  }

  /** 意图层提示词（渲染后）；没配 `intent.prompt` 时 `undefined` ⇒ 用内联默认 */
  intentPrompt(variant?: string): IntentPrompt | undefined {
    return variant === undefined ? this.#intent : this.#requireVariant(variant).intent;
  }

  /**
   * 读 `intent.prompt`。
   *
   * 缺文件 / 空文件在**启动期**就抛（与 agent 提示词同一条纪律）：意图层是每个请求的
   * 入口，它带着一个空 system 服务下去，症状是「派单质量突然变差」而不是任何报错。
   */
  #loadIntentPrompt(variant?: string): IntentPrompt | undefined {
    const rel = this.#opts.config.intent?.prompt;
    if (rel === undefined) return undefined;
    const abs = this.#absOf(rel, variant);
    const loaded = loadPromptFile(abs);
    const turns = this.#opts.config.intent?.maxClarifyTurns ?? 3;
    return {
      // 占位符渲染放在读取之后：digest 算的是**文件正文**，不是渲染结果 ——
      // 否则改一下 maxClarifyTurns 就会让「提示词变了吗」误报成变了
      text: loaded.text.replaceAll('{{maxClarifyTurns}}', String(turns)),
      info: { source: abs, digest: loaded.digest, bytes: loaded.bytes },
    };
  }

  /**
   * `promptsDir` 里的相对路径 → 绝对路径（agent 与意图层共用一条规则）。
   *
   * 带变体时先试 `<promptsDir>/variants/<variant>/<rel>`，**存在就用它，不存在回落到
   * 已发布那份**。回落是刻意的：变体的语义是「在已发布的基础上换掉某几份」，所以
   * 影子目录里只需要放这一轮真正要改的文件。反过来说，**变体目录里多放一份**就等于
   * 把那份冻结在变体里 —— 已发布那份后来改了，变体读的还是它自己那份旧的。这既是
   * 灵活性也是坑，`/admin/prompts?variant=` 会把每个 agent 的 `source` 报出来，
   * 就是为了让「它到底读的是哪份」能被看见。
   *
   * 绝对路径的 `agents[].prompt` 在变体下只保留文件名（`variants/<v>/<basename>`）：
   * 仓库外的绝对路径没有可映射的相对结构，硬拼会写出 promptsDir 之外的位置。
   */
  #absOf(rel: string, variant?: string): string {
    const base =
      this.#opts.config.promptsDir !== undefined
        ? resolve(this.#opts.config.root ?? '.', this.#opts.config.promptsDir)
        : (this.#opts.config.root ?? '.');
    if (variant !== undefined) {
      const inVariant = isAbsolute(rel)
        ? resolve(base, 'variants', variant, basename(rel))
        : resolve(base, 'variants', variant, rel);
      if (existsSync(inVariant)) return inVariant;
    }
    return isAbsolute(rel) ? rel : resolve(base, rel);
  }

  /** 变体的**写**路径（`PUT /admin/prompts/:agent?variant=` 用；不回落，读不到就新建） */
  variantPath(rel: string, variant: string): string {
    const base =
      this.#opts.config.promptsDir !== undefined
        ? resolve(this.#opts.config.root ?? '.', this.#opts.config.promptsDir)
        : (this.#opts.config.root ?? '.');
    return isAbsolute(rel)
      ? resolve(base, 'variants', variant, basename(rel))
      : resolve(base, 'variants', variant, rel);
  }

  #buildVariants(configured: AgentSelection[]): Map<string, VariantTable> {
    const out = new Map<string, VariantTable>();
    for (const [name, cfg] of Object.entries(this.#opts.config.variants ?? {})) {
      out.set(name, {
        name,
        tenants: cfg.tenants ?? [],
        ...(cfg.percent !== undefined ? { percent: cfg.percent } : {}),
        ...(cfg.description !== undefined ? { description: cfg.description } : {}),
        byId: this.#buildEntries(configured, name),
        intent: this.#loadIntentPrompt(name),
      });
    }
    return out;
  }

  #requireVariant(name: string): VariantTable {
    const t = this.#variants.get(name);
    if (t === undefined) {
      throw new RegistryError(
        `未知变体：${name}（已配：${this.variantNames().join(', ') || '（没有）'}）`,
      );
    }
    return t;
  }

  #buildEntries(configured: AgentSelection[], variant?: string): Map<string, AgentEntry> {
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
      const loaded = this.#loadPrompt(sel, variant);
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
        ...(variant !== undefined ? { variant } : {}),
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
  #loadPrompt(sel: AgentSelection, variant?: string): { info: AgentPromptInfo; text?: string } {
    if (sel.prompt === undefined) return { info: {} };
    const abs = this.#absOf(sel.prompt, variant);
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

  /** 对外暴露的 agent（只含 enabled）；给变体名就返回那一套 */
  list(variant?: string): AgentEntry[] {
    if (variant === undefined) return [...this.#byId.values()];
    return [...this.#requireVariant(variant).byId.values()];
  }

  /** 全部表的 entry（已发布 + 各变体）—— `assemble` 的重载回收与 `findTask` 都要它 */
  allEntries(): AgentEntry[] {
    const out = [...this.#byId.values()];
    for (const t of this.#variants.values()) out.push(...t.byId.values());
    return out;
  }

  has(id: string, variant?: string): boolean {
    return this.get(id, variant) !== undefined;
  }

  get(id: string, variant?: string): AgentEntry | undefined {
    if (variant === undefined) return this.#byId.get(id);
    return this.#variants.get(variant)?.byId.get(id);
  }

  /** 取不到就抛 —— 调用方要么已经校验过，要么就该响亮点失败 */
  require(id: string, variant?: string): AgentEntry {
    const entry = this.get(id, variant);
    if (!entry) {
      const table = variant === undefined ? this.#byId : this.#variants.get(variant)?.byId;
      const keys = table === undefined ? [] : [...table.keys()];
      throw new RegistryError(
        `未知 agent：${variant === undefined ? id : `${variant}/${id}`}（可用：${keys.join(', ')}）`,
      );
    }
    return entry;
  }

  get defaultId(): string {
    return this.#defaultId;
  }

  defaultEntry(variant?: string): AgentEntry {
    return this.require(this.#defaultId, variant);
  }
}

/**
 * 两张表逐 id 比 digest，把差异塞进 `changed` / `unchanged`。
 *
 * 抽出来是因为「已发布」与「每个变体」要走**同一条**比较规则：分别写一遍的话，
 * 变体表那边很容易忘掉「内联默认（没 digest）也要算一次变化」这种边界，
 * 而它的症状是重载回执说「没变」、实际已经换了。
 */
function collectChanges(
  prev: Map<string, AgentEntry> | undefined,
  next: Map<string, AgentEntry>,
  variant: string | undefined,
  changed: ReloadSummary['changed'],
  unchanged: string[],
): void {
  for (const [id, entry] of next) {
    const before = prev?.get(id)?.prompt;
    if (before?.digest === entry.prompt.digest) {
      unchanged.push(variant === undefined ? id : `${variant}/${id}`);
      continue;
    }
    changed.push({
      agent: id,
      ...(variant !== undefined ? { variant } : {}),
      ...(before?.digest !== undefined ? { before: before.digest } : {}),
      ...(entry.prompt.digest !== undefined ? { after: entry.prompt.digest } : {}),
      ...(entry.prompt.source !== undefined ? { source: entry.prompt.source } : {}),
      ...(entry.prompt.bytes !== undefined ? { bytes: entry.prompt.bytes } : {}),
    });
  }
}
