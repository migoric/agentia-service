/**
 * 意图层的会话绑定表：`contextId → (agentId, subSessionId, lastTaskId, turnSeq)`。
 *
 * 为什么不能放引擎的 `blackboard`：它是 **per-run** 的（`run({ blackboard })` 种子、
 * `RunContext.get/set`），run 结束就没了。而这里要记的是「用户昨天问过账单，今天
 * 接着问」——跨天、跨请求。所以必须落 service 自己的表。
 *
 * 为什么不硬编码 `sessionId = contextId`：显式路由（`/agents/<id>/`）与意图路由会
 * 共用同一个客户端会话。共用 sessionId 会让两个 agent 的 system prompt 与对话写进
 * 同一条历史条目，下一轮 `load` 出来是两套人设交替——错误信息完全指不到根因。
 * 加一个 `#agentId` 是零成本，防的是最难查的一类 bug。
 */

import type { PgClient } from '@migor/agentia-pg';

export interface IntentBinding {
  contextId: string;
  /** 该上下文绑定到哪个 agent */
  agentId: string;
  /** 派生会话 id：`${contextId}#${agentId}` */
  subSessionId: string;
  /** 最近一次派发产生的子任务 id；`input-required` 之后再回消息要投给它 */
  lastTaskId?: string;
  /** 已经推进到第几轮（从 1 开始）。评测靠它定位「第几轮错了」 */
  turnSeq: number;
  updatedAt: number;
}

export interface IntentSessionStore {
  get(contextId: string): Promise<IntentBinding | undefined>;
  put(binding: IntentBinding): Promise<void>;
  /** 只更新 `lastTaskId` / `turnSeq` / `updatedAt`（不重写 agentId） */
  touch(contextId: string, patch: { lastTaskId?: string; turnSeq: number }): Promise<void>;
  delete(contextId: string): Promise<void>;
  /** 删掉早于 `olderThanMs` 未更新的行；返回删除条数 */
  prune(olderThanMs: number): Promise<number>;

  /**
   * 记下「这个子任务属于哪个上下文」。
   *
   * 为什么不能只靠 `lastTaskId` 反查：绑定表每个上下文只有**一格** `lastTaskId`，
   * 上下文推进到第 3 轮之后，第 1 轮那个任务就再也查不到自己的上下文了。而
   * `tasks/get` 是协议里**可以随时拿旧 id 来问**的方法（A2A 客户端会把 taskId
   * 存起来，几小时后回来查），所以归属必须按任务记，不能按上下文记「最近一个」。
   *
   * 引擎的 `TaskRecord` 里没有这个字段，也不该有 —— 它是协议概念（A2A 的 contextId），
   * 引擎不认识。宿主记在宿主这边。
   */
  rememberTask(binding: {
    taskId: string;
    contextId: string;
    agentId: string;
    tenant: string;
  }): Promise<void>;

  /** 反查任务归属；查不到返回 undefined（老数据、或记录已被 prune 掉） */
  findContextOfTask(
    taskId: string,
  ): Promise<{ contextId: string; agentId: string; tenant: string } | undefined>;
}

export function subSessionIdOf(contextId: string, agentId: string): string {
  return `${contextId}#${agentId}`;
}

export class MemoryIntentSessionStore implements IntentSessionStore {
  readonly #map = new Map<string, IntentBinding>();
  /** taskId → 归属。与 `#map` 分开存：一张表按上下文索引，一张按任务索引 */
  readonly #tasks = new Map<
    string,
    { contextId: string; agentId: string; tenant: string; createdAt: number }
  >();

  async get(contextId: string): Promise<IntentBinding | undefined> {
    return this.#map.get(contextId);
  }

  async rememberTask(binding: {
    taskId: string;
    contextId: string;
    agentId: string;
    tenant: string;
  }): Promise<void> {
    this.#tasks.set(binding.taskId, {
      contextId: binding.contextId,
      agentId: binding.agentId,
      tenant: binding.tenant,
      createdAt: Date.now(),
    });
  }

  async findContextOfTask(
    taskId: string,
  ): Promise<{ contextId: string; agentId: string; tenant: string } | undefined> {
    return this.#tasks.get(taskId);
  }

  async put(binding: IntentBinding): Promise<void> {
    this.#map.set(binding.contextId, { ...binding });
  }

  async touch(contextId: string, patch: { lastTaskId?: string; turnSeq: number }): Promise<void> {
    const cur = this.#map.get(contextId);
    if (!cur) return;
    this.#map.set(contextId, {
      ...cur,
      ...(patch.lastTaskId !== undefined ? { lastTaskId: patch.lastTaskId } : {}),
      turnSeq: patch.turnSeq,
      updatedAt: Date.now(),
    });
  }

  async delete(contextId: string): Promise<void> {
    this.#map.delete(contextId);
  }

  async prune(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs;
    let n = 0;
    for (const [k, v] of this.#map) {
      if (v.updatedAt < cutoff) {
        this.#map.delete(k);
        n += 1;
      }
    }
    // `task_context` 是同一功能的第二张表（按任务记归属，`tasks/get` 用），
    // 同样只增不减 —— 只清绑定表会让它单独长成最大的那张。
    for (const [k, v] of this.#tasks) {
      if (v.createdAt < cutoff) {
        this.#tasks.delete(k);
        n += 1;
      }
    }
    return n;
  }
}

interface Row {
  context_id: string;
  agent_id: string;
  sub_session_id: string;
  last_task_id: string | null;
  turn_seq: number | string;
  updated_at: number | string;
}

function toBinding(row: Row): IntentBinding {
  return {
    contextId: row.context_id,
    agentId: row.agent_id,
    subSessionId: row.sub_session_id,
    ...(row.last_task_id !== null ? { lastTaskId: row.last_task_id } : {}),
    turnSeq: Number(row.turn_seq),
    updatedAt: Number(row.updated_at),
  };
}

export class PgIntentSessionStore implements IntentSessionStore {
  constructor(private readonly client: PgClient) {}

  /** 建表（幂等）。与 `PgTaskStore.create` 同款：多副本同时首启是正常用法 */
  static async create(client: PgClient): Promise<PgIntentSessionStore> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS intent_session (
        context_id      text PRIMARY KEY,
        agent_id        text NOT NULL,
        sub_session_id  text NOT NULL,
        last_task_id    text,
        turn_seq        integer NOT NULL DEFAULT 1,
        updated_at      bigint NOT NULL
      )
    `);
    // 任务 → 上下文。单独一张表而不是 `intent_session` 的一列：一个上下文有多个任务，
    // 塞进一列就只能记最后一个（见 `rememberTask` 的注释）。
    //
    // `tenant` 是**隔离**用的，不是展示字段：`tasks/get` 拿它判断「这个任务是不是你的」。
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_context (
        task_id     text PRIMARY KEY,
        context_id  text NOT NULL,
        agent_id    text NOT NULL,
        tenant      text NOT NULL DEFAULT '',
        created_at  bigint NOT NULL
      )
    `);
    // 老表（2026-11-28 之前建的）没有 tenant 列。加列而不是重建：那份表里已经有
    // 线上任务的归属，重建等于把它们全丢掉（那些任务的 `tasks/get` 会退化成占位）。
    // 老行的 tenant 落在空串上，语义是「未知」—— 与 `assertOwnership` 的放行分支对齐。
    await client.query(
      `ALTER TABLE task_context ADD COLUMN IF NOT EXISTS tenant text NOT NULL DEFAULT ''`,
    );
    return new PgIntentSessionStore(client);
  }

  async rememberTask(binding: {
    taskId: string;
    contextId: string;
    agentId: string;
    tenant: string;
  }): Promise<void> {
    await this.client.query(
      `INSERT INTO task_context (task_id, context_id, agent_id, tenant, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (task_id) DO UPDATE SET
         context_id = EXCLUDED.context_id,
         agent_id = EXCLUDED.agent_id,
         tenant = EXCLUDED.tenant`,
      [binding.taskId, binding.contextId, binding.agentId, binding.tenant, Date.now()],
    );
  }

  async findContextOfTask(
    taskId: string,
  ): Promise<{ contextId: string; agentId: string; tenant: string } | undefined> {
    const { rows } = await this.client.query(
      'SELECT context_id, agent_id, tenant FROM task_context WHERE task_id = $1',
      [taskId],
    );
    const row = rows[0] as { context_id: string; agent_id: string; tenant: string } | undefined;
    return row
      ? { contextId: row.context_id, agentId: row.agent_id, tenant: row.tenant }
      : undefined;
  }

  async get(contextId: string): Promise<IntentBinding | undefined> {
    const { rows } = await this.client.query(
      `SELECT context_id, agent_id, sub_session_id, last_task_id, turn_seq, updated_at
         FROM intent_session WHERE context_id = $1`,
      [contextId],
    );
    const row = rows[0] as Row | undefined;
    return row ? toBinding(row) : undefined;
  }

  async put(binding: IntentBinding): Promise<void> {
    await this.client.query(
      `INSERT INTO intent_session
         (context_id, agent_id, sub_session_id, last_task_id, turn_seq, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (context_id) DO UPDATE SET
         agent_id = EXCLUDED.agent_id,
         sub_session_id = EXCLUDED.sub_session_id,
         last_task_id = EXCLUDED.last_task_id,
         turn_seq = EXCLUDED.turn_seq,
         updated_at = EXCLUDED.updated_at`,
      [
        binding.contextId,
        binding.agentId,
        binding.subSessionId,
        binding.lastTaskId ?? null,
        binding.turnSeq,
        binding.updatedAt,
      ],
    );
  }

  async touch(contextId: string, patch: { lastTaskId?: string; turnSeq: number }): Promise<void> {
    await this.client.query(
      `UPDATE intent_session
          SET last_task_id = COALESCE($2, last_task_id), turn_seq = $3, updated_at = $4
        WHERE context_id = $1`,
      [contextId, patch.lastTaskId ?? null, patch.turnSeq, Date.now()],
    );
  }

  async delete(contextId: string): Promise<void> {
    await this.client.query('DELETE FROM intent_session WHERE context_id = $1', [contextId]);
  }

  async prune(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs;
    // 两张表一起清：`intent_session`（上下文绑定）与 `task_context`（任务归属）。
    // 它们都在请求路径上写、从来没人删 —— 只清一张等于把另一张留给未来。
    const [bindings, tasks] = await Promise.all([
      this.client.query('DELETE FROM intent_session WHERE updated_at < $1', [cutoff]),
      this.client.query('DELETE FROM task_context WHERE created_at < $1', [cutoff]),
    ]);
    return (bindings.rowCount ?? 0) + (tasks.rowCount ?? 0);
  }
}
