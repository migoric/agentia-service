/**
 * 测试脚手架：真端口、真 socket、进程内装配。
 *
 * 三条刻意的选择：
 *
 * 1. **真端口而不是 `app.inject()`** —— 判据 4/5 要测的是「鉴权在读完 body 之前就拒绝」，
 *    inject 会把 body 全读进内存再交给 handler，机制上测不出这一点。
 * 2. **`assembleService` 与生产同一个函数** —— 钩子顺序、路由集合、鉴权装配完全一致，
 *    不是「测试里另拼一个近似环境」。
 * 3. **`mock: true`** —— 零 key 跑通整条链路。用真模型测会把握手失败和链路失败混成
 *    同一个错误的（而且不可复现）。
 */

import type { Trace, TraceSink } from '@migor/agentia';
import type { FastifyInstance } from 'fastify';
import type { Assembled } from '../src/assemble.js';
import { assembleService } from '../src/assemble.js';
import type { ServiceConfig } from '../src/config.js';
import { parseConfig } from '../src/config.js';

export const TEST_API_KEY = 'test-key-0123456789';

/** 最小可用服务配置（mock 友好、内存存储） */
export function baseConfig(port = 8080): ServiceConfig {
  return parseConfig({
    server: { port, host: '127.0.0.1', maxBodyBytes: 2 * 1024 * 1024 },
    auth: { mode: 'none' },
    store: { dsn: 'memory' },
    agents: [{ id: 'report', default: true }, { id: 'billing' }],
    intent: { enabled: true, maxClarifyTurns: 3, dispatchTimeoutMs: 8_000 },
  });
}

export interface Started {
  svc: Assembled;
  /** 装配产物的依赖容器（省掉 `started.svc.ctx` 这层绕路，避免与局部变量名撞车） */
  ctx: Assembled['ctx'];
  app: FastifyInstance;
  base: string;
  port: number;
  close(): Promise<void>;
}

export interface StartOptions {
  /** 改配置（拿到可变对象直接改，简单起见不搞 deep merge） */
  config?: (c: ServiceConfig) => void;
  /** 用 apikey 鉴权（会给一把 `TEST_API_KEY`） */
  apikey?: boolean;
  /** 额外 trace 出口（判「拒绝后工具真的没跑」这类事要靠它） */
  sinks?: TraceSink[];
}

export async function startService(opts: StartOptions = {}): Promise<Started> {
  const config = baseConfig();
  if (opts.apikey === true) {
    config.auth = {
      mode: 'apikey',
      apiKeys: [
        { key: TEST_API_KEY, tenant: 'acme' },
        // 只允许碰 billing 的 key：验证「越权与不存在回同一个码」
        { key: 'billing-only-key-123', tenant: 'beta', agentIds: ['billing'] },
      ],
    };
  }
  opts.config?.(config);

  const svc = await assembleService({
    config,
    mock: true,
    ...(opts.sinks ? { sinks: opts.sinks } : {}),
  });
  await svc.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = svc.app.server.address();
  if (addr === null || typeof addr === 'string') throw new Error('拿不到监听端口');
  const port = addr.port;
  const base = `http://127.0.0.1:${port}`;
  // dispatch 走真实 HTTP 回打自己：publicUrl 必须等于真实地址
  svc.ctx.config.server.publicUrl = base;

  return { svc, ctx: svc.ctx, app: svc.app, base, port, close: () => svc.close() };
}

let rpcSeq = 0;
export interface RpcCall {
  base: string;
  path?: string;
  method: string;
  params?: unknown;
  headers?: Record<string, string>;
}

export interface RpcReply {
  status: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  raw: string;
}

/** 发一条 JSON-RPC 到 A2A 端点；返回 status + result/error */
export async function rpc(call: RpcCall): Promise<RpcReply> {
  rpcSeq += 1;
  const res = await fetch(`${call.base}${call.path ?? '/a2a'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(call.headers ?? {}) },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `t${rpcSeq}`,
      method: call.method,
      ...(call.params !== undefined ? { params: call.params } : {}),
    }),
  });
  const raw = await res.text();
  let body: { result?: Record<string, unknown>; error?: { code: number; message: string } } = {};
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    // 非 JSON（不该发生）：把原文交给断言
  }
  return {
    status: res.status,
    ...(body.result !== undefined ? { result: body.result } : {}),
    ...(body.error !== undefined ? { error: body.error } : {}),
    raw,
  };
}

/** 一条 A2A 文本消息的 params 形状 */
export function textParams(
  text: string,
  extra: { contextId?: string; taskId?: string; messageId?: string } = {},
): { message: Record<string, unknown> } {
  return {
    message: {
      role: 'user',
      parts: [{ kind: 'text', text }],
      ...(extra.contextId ? { contextId: extra.contextId } : {}),
      ...(extra.taskId ? { taskId: extra.taskId } : {}),
      ...(extra.messageId ? { messageId: extra.messageId } : {}),
    },
  };
}

/** A2A task 的状态字符串 */
export function stateOf(task: Record<string, unknown> | undefined): string {
  const status = task?.status as { state?: string } | undefined;
  return status?.state ?? '<none>';
}

/** A2A task 的第一个 artifact 文本 */
export function artifactText(task: Record<string, unknown> | undefined): string {
  const arts = task?.artifacts as Array<{ parts?: Array<{ text?: string }> }> | undefined;
  if (!arts || arts.length === 0) return '';
  return arts.map((a) => (a.parts ?? []).map((p) => String(p.text ?? '')).join('')).join('\n');
}

/** 收集全部 trace，供断言「哪些工具真的跑成功了」 */
export function collectingSink(): { sink: TraceSink; traces: Trace[] } {
  const traces: Trace[] = [];
  return {
    traces,
    sink: {
      export(t: Trace) {
        traces.push(t);
      },
    },
  };
}

/**
 * 从收集到的 trace 里取工具执行结果（`tool.output` 事件）。
 *
 * 载荷形状来自引擎（`otlp.ts` 的投影按同一批字段读）：`{ tool_use_id, tool, ok, errorKind? }`。
 */
export function toolOutcomes(traces: readonly Trace[]): Array<{ tool: string; ok: boolean }> {
  const out: Array<{ tool: string; ok: boolean }> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.events)) {
      for (const e of o.events as Array<{ name?: string; body?: unknown }>) {
        if (e.name !== 'tool.output') continue;
        const b = (e.body ?? {}) as Record<string, unknown>;
        if (typeof b.tool !== 'string' || typeof b.ok !== 'boolean') continue;
        out.push({ tool: b.tool, ok: b.ok });
      }
    }
    for (const v of Object.values(o)) {
      if (v !== null && typeof v === 'object') walk(v);
    }
  };
  walk(traces as unknown);
  return out;
}

export function messageTextOf(result: Record<string, unknown> | undefined): string {
  const parts = result?.parts as Array<{ text?: string }> | undefined;
  if (!parts) return '';
  return parts.map((p) => String(p.text ?? '')).join('');
}
