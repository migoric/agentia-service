/**
 * 意图层的两个工具，以及 `dispatch` 的全部机制。
 *
 * 它是「superagent 的派发环节」，但有三处刻意与教科书不同（都是 ADR §5.5 的决定）：
 *
 * ① **先拿 taskId，再等**。不是 `blocking:true` 一把等到底 —— 那样一旦超时，连接断了，
 *    我们**连 taskId 都没拿到**，用户没法续、也没法查。所以：`blocking:false` 提交 →
 *    自己轮询 `tasks/get` → 超时就返回 `accepted` + taskId（主动降级，不是被强杀）。
 * ② **失败不换人**。子 agent 报错就报错。换人会让回答来自一个不该被问的 agent，
 *    而且这次重试在 trace 上只是本工具的内部逻辑，事后无法归因。
 * ③ **追问原样转**。`input-required` 时把对方的问题原封不动交出去 —— 参数名只有它知道，
 *    改写会让用户答非所问，然后回到同一格，形成循环。
 *
 * 幂等：`(contextId, turnSeq, agentId, taskDigest)` 四元组算一个 key，重复派发命中同一条。
 */

import { createHash } from 'node:crypto';
import { Tool } from '@migor/agentia';
import type { CapabilityItem } from './capability.js';
import type { ContextQueue } from './queue.js';

export type DispatchStatus = 'done' | 'needs_input' | 'accepted' | 'failed';

export interface DispatchResult {
  status: DispatchStatus;
  agentId: string;
  taskId?: string;
  /** status=done 时的最终文本 */
  output?: string;
  /** status=needs_input 时对方提的问题（原样） */
  question?: string;
  /** status=failed / accepted 时的说明 */
  reason?: string;
}

export interface DispatchDeps {
  /** 自己这一层的基地址（loopback 也走真实 HTTP，跨机器部署不用改代码） */
  baseUrl: string;
  /** 内部凭据：dispatch 用它调对端，不转发用户的 token */
  internalToken: string;
  /** 原租户：内部调用要记在原租户头上，否则配额与 trace 标签都会漂 */
  tenant: string;
  /** 当前会话上下文 */
  contextId: string;
  turnSeq: number;
  /** 可派发的 agent 清单（也是 `agentId` 枚举的真值来源） */
  capabilities: CapabilityItem[];
  /** 等子任务落地的最长时长；到点返回 accepted */
  timeoutMs: number;
  pollMs?: number;
  queue: ContextQueue;
  /** 结算后的绑定写入（把 lastTaskId 记下来，下一轮才能「继续那个任务」） */
  onDispatched?: (info: { agentId: string; taskId: string }) => void | Promise<void>;
  /**
   * 派单**最终结果**（三态 + failed 之一）。
   *
   * `onDispatched` 只覆盖「已经提交成功」那一刻（它拿得到 taskId，但那时还不知道
   * 子任务是跑完了、还是等着审批、还是超时降级）。而这三种结局对调用方意味着完全
   * 不同的事：done 可以直接用，needs_input 要人补信息，accepted 得让用户过会儿再来。
   * 没有一个结构化出口时，客户端只能从**模型复述的自然语言**里猜 —— 那是措辞，不是读数。
   */
  onResult?: (result: DispatchResult) => void;
}

function digest(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 16);
}

interface RpcTask {
  id?: string;
  status?: { state?: string; message?: { parts?: Array<{ kind?: string; text?: string }> } };
  artifacts?: Array<{ parts?: Array<{ kind?: string; text?: string }> }>;
  metadata?: Record<string, unknown>;
}

function textOf(parts: Array<{ kind?: string; text?: string }> | undefined): string {
  if (!parts) return '';
  return parts
    .filter((p) => p.kind === 'text')
    .map((p) => String(p.text ?? ''))
    .join('\n');
}

function taskOutput(task: RpcTask): string {
  if (!task.artifacts) return '';
  return task.artifacts
    .map((a) => textOf(a.parts))
    .filter(Boolean)
    .join('\n');
}

/**
 * 工具工厂（不是裸 class）。
 *
 * 为什么必须是工厂：`@Tool` 的 `schema` 在**类定义阶段**求值，那时 `this` 还不存在，
 * 写 `this.deps.capabilities` 会直接炸。放进函数体就能用闭包拿到本次请求的依赖 ——
 * 顺带解决「工具怎么知道自己属于哪个 context」这个更根本的问题
 * （`@Tool` 只收 input，拿不到 run 上下文）。
 */
export function createDispatchTools(deps: DispatchDeps) {
  class DispatchTools {
    @Tool({
      name: 'list_capabilities',
      description:
        '列出当前可派发的 agent 及各自技能。**先调它，再决定派给谁** —— ' +
        '不要在没看清单的情况下猜 agentId。',
      schema: { type: 'object', properties: {}, additionalProperties: false },
      strict: true,
    })
    listCapabilities(): string {
      return JSON.stringify({ agents: deps.capabilities });
    }

    @Tool({
      name: 'dispatch',
      description:
        '把一件具体的任务派给某个 agent 去办。agentId 必须来自 list_capabilities 的结果。' +
        'task 要写成一份**自包含的任务说明**：对方看不到这段对话，只说「帮我处理一下」它会反问。' +
        '返回值有四种 status：done（拿到结果）/ needs_input（对方在问问题，原样转给用户）' +
        ' / accepted（已受理但还没跑完，把 taskId 告诉用户）/ failed（失败，如实转述）。',
      schema: {
        type: 'object',
        properties: {
          agentId: {
            type: 'string',
            enum: deps.capabilities.map((c: CapabilityItem) => c.id),
            description: '目标 agent id（来自 list_capabilities）',
          },
          task: { type: 'string', description: '自包含的任务说明，含必要参数' },
        },
        required: ['agentId', 'task'],
        additionalProperties: false,
      },
      strict: true,
    })
    async dispatch(input: { agentId: string; task: string }): Promise<string> {
      const result = await this.run(input);
      return JSON.stringify(result);
    }

    /** 拆出来便于单测（工具方法只负责序列化） */
    async run(input: { agentId: string; task: string }): Promise<DispatchResult> {
      const { capabilities, contextId, queue } = deps;
      const target = capabilities.find((c) => c.id === input.agentId);
      if (!target) {
        // 模型编造 agentId 时**不产生网络请求**：清单是唯一真值
        return {
          status: 'failed',
          agentId: input.agentId,
          reason: `没有 id 为 ${input.agentId} 的 agent（可用：${capabilities.map((c) => c.id).join(', ')}）`,
        };
      }

      // 同一 context 串行：并发两条会让子 agent 的会话历史交错成「连续两条 user」
      const result = await queue.run(contextId, () => this.dispatchOnce(input.agentId, input.task));
      deps.onResult?.(result);
      return result;
    }

    async dispatchOnce(agentId: string, task: string): Promise<DispatchResult> {
      const { contextId, turnSeq, timeoutMs } = deps;
      const idempotencyHint = digest(`${contextId}|${turnSeq}|${agentId}|${task}`);

      let taskId: string;
      try {
        const submitted = await this.rpc(agentId, 'message/send', {
          message: {
            role: 'user',
            parts: [{ kind: 'text', text: task }],
            // messageId 同时充当幂等键：崩溃重跑同一 turn 时不会派两次
            messageId: `intent-${idempotencyHint}`,
            contextId,
          },
          configuration: { blocking: false },
        });
        const id = submitted.id;
        if (!id) {
          return { status: 'failed', agentId, reason: '对端没有返回 taskId' };
        }
        taskId = id;
        await deps.onDispatched?.({ agentId, taskId });
      } catch (err) {
        return {
          status: 'failed',
          agentId,
          reason: `派发失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // —— 自己轮询：这样超时的时候 taskId 已经在手上 ——
      const deadline = Date.now() + timeoutMs;
      const interval = deps.pollMs ?? 120;
      for (;;) {
        const state = await this.pollState(agentId, taskId);
        if (state === 'completed') {
          const task_ = await this.getTask(agentId, taskId);
          return { status: 'done', agentId, taskId, output: taskOutput(task_) };
        }
        if (state === 'input-required') {
          const task_ = await this.getTask(agentId, taskId);
          const question = textOf(task_.status?.message?.parts) || '对方需要补充信息才能继续';
          return { status: 'needs_input', agentId, taskId, question };
        }
        if (state === 'failed' || state === 'canceled') {
          const task_ = await this.getTask(agentId, taskId);
          return {
            status: 'failed',
            agentId,
            taskId,
            reason: taskOutput(task_) || `子任务结束于 ${state}`,
          };
        }
        if (Date.now() >= deadline) {
          // 主动降级：不是错误，是「还没跑完」。taskId 给了，用户能继续查。
          return {
            status: 'accepted',
            agentId,
            taskId,
            reason: `已受理，超过 ${Math.round(timeoutMs / 1000)}s 仍在执行`,
          };
        }
        await new Promise((r) => setTimeout(r, interval));
      }
    }

    async pollState(agentId: string, taskId: string): Promise<string> {
      try {
        const task = await this.rpc(agentId, 'tasks/get', { id: taskId });
        return task.status?.state ?? 'unknown';
      } catch {
        // 查不到不等于失败：可能刚好在落库。继续轮询，由截止时间兜底。
        return 'unknown';
      }
    }

    async getTask(agentId: string, taskId: string): Promise<RpcTask> {
      return this.rpc(agentId, 'tasks/get', { id: taskId });
    }

    async rpc(agentId: string, method: string, params: unknown): Promise<RpcTask> {
      const url = `${deps.baseUrl.replace(/\/+$/, '')}/agents/${encodeURIComponent(agentId)}/a2a`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-token': deps.internalToken,
          'x-internal-tenant': deps.tenant,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: '1', method, params }),
        signal: AbortSignal.timeout(Math.max(5_000, deps.timeoutMs)),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        result?: RpcTask;
        error?: { code?: number; message?: string };
      };
      if (body.error) {
        throw new Error(body.error.message ?? `RPC 错误 ${body.error.code ?? ''}`);
      }
      if (!body.result) throw new Error('响应里既没有 result 也没有 error');
      return body.result;
    }
  }

  return new DispatchTools();
}
