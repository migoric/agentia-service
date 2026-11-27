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
  close(): Promise<void>;
}

export async function createStores(config: ServiceConfig): Promise<Stores> {
  if (config.store.dsn === 'memory') {
    return {
      taskStore: new InMemoryTaskStore(),
      sessionStore: new MemorySessionStore(),
      intentStore: new MemoryIntentSessionStore(),
      durable: false,
      async ping() {},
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

  return {
    taskStore,
    sessionStore,
    intentStore,
    durable: true,
    async ping() {
      await pool.query('SELECT 1');
    },
    async close() {
      await pool.end();
    },
  };
}
