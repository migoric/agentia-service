/**
 * 存储装配：任务、会话、意图绑定三件。
 *
 * `dsn: "memory"` 是不落库模式：**只用于本地跑通链路**，重启即丢任务、会话与绑定。
 * 生产必须给 PG —— 否则「重启后 resumePending 接管未完成任务」这条能力根本不存在。
 *
 * 三个 store **共用一个连接池**（同一实例）。ADR 要求「评测库与线上库分离」，
 * 那是两个**部署单元**各自一份 DSN 的事，不是进程内要开两个池。
 */

import type { MessageParam, SessionStore, TaskStore } from '@migor/agentia';
import { InMemoryTaskStore } from '@migor/agentia';
import { PgSessionStore, PgTaskStore } from '@migor/agentia-pg';
import pg from 'pg';
import type { ServiceConfig } from '../config.js';
import type { IntentSessionStore } from '../intent/session.js';
import { MemoryIntentSessionStore, PgIntentSessionStore } from '../intent/session.js';

/** 内存会话历史（`dsn: "memory"` 用）。append-only，语义与 `PgSessionStore` 对齐。 */
export class MemorySessionStore implements SessionStore {
  readonly #map = new Map<string, MessageParam[]>();

  load(sessionId: string): MessageParam[] {
    return [...(this.#map.get(sessionId) ?? [])];
  }

  append(sessionId: string, messages: MessageParam[]): void {
    const cur = this.#map.get(sessionId) ?? [];
    this.#map.set(sessionId, [...cur, ...messages]);
  }
}

export interface Stores {
  taskStore: TaskStore;
  sessionStore: SessionStore;
  intentStore: IntentSessionStore;
  /** false = 内存模式，重启丢数据 */
  durable: boolean;
  /** `/readyz` 用：连不上就抛 */
  ping(): Promise<void>;
  /**
   * 清掉早于阈值未更新的意图绑定与任务归属（`intent_session` / `task_context`）。
   *
   * 这两张表原来只有 `prune()` 实现、没有任何调用者 —— 运行几个月后只增不减。
   * 现在由 assemble 的保留期巡检按 `AGENTIA_RETENTION_DAYS` 周期调用；没配就永不调用。
   */
  pruneIntent(olderThanMs: number): Promise<number>;
  /**
   * 清掉老的会话历史。返回删掉的**会话数**；store 没有 prune 能力时返回 0。
   *
   * 引擎的 `SessionStore` 接口刻意只有 load/append（append-only 是它的语义），
   * 只有具体实现（`PgSessionStore`）额外提供 prune —— 所以这里用能力探测而不是
   * 往公共接口上加方法。
   */
  pruneSessions(olderThanMs: number): Promise<number>;
  close(): Promise<void>;
}

/** 引擎 `SessionStore` 只保证 load/append；`PgSessionStore.prune` 是可选的额外能力 */
function sessionPruner(
  store: SessionStore,
): ((olderThanMs: number) => Promise<number>) | undefined {
  const maybe = (store as { prune?: unknown }).prune;
  return typeof maybe === 'function'
    ? (olderThanMs: number) => (maybe as (ms: number) => Promise<number>).call(store, olderThanMs)
    : undefined;
}

export async function createStores(config: ServiceConfig): Promise<Stores> {
  if (config.store.dsn === 'memory') {
    const intentStore = new MemoryIntentSessionStore();
    return {
      taskStore: new InMemoryTaskStore(),
      sessionStore: new MemorySessionStore(),
      intentStore,
      durable: false,
      async ping() {},
      pruneIntent: (ms) => intentStore.prune(ms),
      // 内存会话没有时间戳：删不了，也不该假装删了（返回 0 而不是抛错）
      async pruneSessions() {
        return 0;
      },
      async close() {},
    };
  }

  const pool = new pg.Pool({
    connectionString: config.store.dsn,
    max: 10,
    // 启动阶段连不上就早点炸，不要挂在默认的无限等待上
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });

  const [taskStore, sessionStore] = await Promise.all([
    PgTaskStore.create(pool),
    PgSessionStore.create(pool, {
      ...(config.store.sessionTable ? { table: config.store.sessionTable } : {}),
      // 保留最近 40 轮：够长到能接住「昨天那个话题」，又不至于把上下文撑爆
      maxTurns: 40,
    }),
  ]);
  const intentStore = await PgIntentSessionStore.create(pool);
  const pruneSessions = sessionPruner(sessionStore);

  return {
    taskStore,
    sessionStore,
    intentStore,
    durable: true,
    async ping() {
      await pool.query('SELECT 1');
    },
    pruneIntent: (ms) => intentStore.prune(ms),
    async pruneSessions(ms) {
      return pruneSessions === undefined ? 0 : pruneSessions(ms);
    },
    async close() {
      await pool.end();
    },
  };
}
