/**
 * 服务级依赖容器。所有路由拿它，而不是各自去读 env / 建连接。
 *
 * 这里刻意不做 DI 容器（没有反射、没有装饰器、没有 token）：一个接口 + 一个字面量对象，
 * 读代码的人一眼能看全它有什么。
 */

import type { TraceSink } from '@migor/agentia';
import type { Registry, ReloadSummary } from '../agents/registry.js';
import type { Authenticate } from '../auth/index.js';
import type { ServiceConfig } from '../config.js';
import type { ContextQueue } from '../intent/queue.js';
import type { Stores } from '../store/index.js';

export interface ServiceContext {
  config: ServiceConfig;
  registry: Registry;
  stores: Stores;
  authenticate: Authenticate;
  /** 内部凭据：dispatch 调对端用，不转发用户 token。只在内存里，不落盘不打日志 */
  internalToken: string;
  queue: ContextQueue;
  /** `/readyz` 的口径：能不能接单（不是「进程活着」） */
  readiness(): Promise<{ ok: boolean; detail?: string }>;
  /** 优雅停机状态（hijack 后引擎自己会看 draining，这里只是给 /readyz 用） */
  isDraining(): boolean;
  /**
   * 重读提示词文件并换表，返回谁改了。
   *
   * 放在 ctx 而不是直接调 `registry.reload()`：换表之后**引擎 handler 也得跟着换**
   * （它绑的是默认 agent 的 app/runner）。只换 registry 不换 handler 的话，`/v1/run`
   * 会继续用旧提示词，而 `/agents/<id>/a2a` 已经是新的 —— 同一个服务两套行为，
   * 排查时几乎不可能想到。
   */
  reload(): ReloadSummary;
  /**
   * 把一次**同步 run**（不走 runner 的那些：OpenAI 兼容端点、意图层 router）登记进
   * 服务级在飞账本，`drain()` 会等它们收口。
   *
   * 为什么必须有：这两条路径直接 `app.run()`，不经过 `AsyncRunner` —— `runner.drain()`
   * 根本不知道它们存在。停机时它们会被进程退出直接掐断，而日志只会写「引擎已排空」。
   * 走这个包装不改变任何执行语义（只是记一笔），成本是一次 Map 增删。
   */
  trackRun<T>(fn: () => Promise<T>): Promise<T>;
  /** 本进程此刻有多少条同步 run 在飞（`/admin/health` 的可读出口） */
  readonly syncInFlight: number;
  /**
   * 全局 trace 出口。意图层的 router app 是**每请求新建**的（工具要闭包本次 context），
   * 它不在 registry 里，所以拿不到 registry 构造时那批 sinks —— 必须在这里显式带上，
   * 否则「意图层的 run 在 trace 里根本不存在」（判据 25 就无从查起）。
   */
  sinks: TraceSink[];
}

/** 一次 `message/send` 最多等多久；也决定 dispatch 什么时候降级成 accepted */
export function dispatchTimeoutMs(config: ServiceConfig): number {
  return config.intent?.dispatchTimeoutMs ?? 20_000;
}

export function intentEnabled(config: ServiceConfig): boolean {
  return config.intent?.enabled !== false;
}

export function maxClarifyTurns(config: ServiceConfig): number {
  return config.intent?.maxClarifyTurns ?? 3;
}
