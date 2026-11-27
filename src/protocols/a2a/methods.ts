/**
 * A2A 五法：`message/send` / `message/stream` / `tasks/get` / `tasks/cancel`（+ card 在 routes 层）。
 *
 * 三条设计约束，都来自「引擎已有语义，别造第二份」：
 *
 * 1. **多轮 = 同一个 `sessionId` 下的新 task**，不是「同一个 task 反复答疑」。
 *    引擎的 `SessionStore` 按 `sessionId` 存历史，`options.sessionId` 是正式通道
 *    （`AsyncRunner` 构造时配 `sessionStore`）。所以 A2A 的 `contextId` 映射到
 *    `sessionId = contextId#agentId`，一次 `message/send` = 一次 `runner.submit`。
 * 2. **`input-required` → 回消息不是新任务**。任务挂着时回消息必须落到**那个 task** 上：
 *    挂起原因是审批就走 `approve`，是时间挂起就走 `signalTask`。做成新 task 会让
 *    子 agent 丢掉已收集的参数，把同一个问题再问一遍——而日志里一切正常。
 * 3. **`suspended` 不是终态**。引擎的注释写得很清楚（批了会接着跑），所以
 *    `waitForSettle` 只认 `succeeded`/`failed`/`cancelled`，加一个「挂起也返回」的出口。
 */

import { createHash } from 'node:crypto';
import type { TaskRecord } from '@migor/agentia';
import type { AgentEntry } from '../../agents/registry.js';
import type { Principal } from '../../auth/principal.js';
import { subSessionIdOf } from '../../intent/session.js';
import type { Stores } from '../../store/index.js';
import type { A2AMessage, A2ATask, A2ATaskState } from './map.js';
import {
  agentMessage,
  isTerminal,
  messageText,
  statusUpdate,
  toA2ATask,
  toTaskState,
} from './map.js';
import { asObject, RpcError, RpcErrorCode, requireString } from './rpc.js';

/** 终态集合 —— `suspended` 刻意不在里面 */
const SETTLED = new Set(['succeeded', 'failed', 'cancelled']);

export interface A2ADeps {
  entry: AgentEntry;
  stores: Stores;
  principal: Principal;
  /** 一次 `message/send` 最多等多久（毫秒）—— 超了返回当前状态，不是错误 */
  waitTimeoutMs: number;
  /** 轮询间隔 */
  pollMs?: number;
}

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 从 `message` 里读并校验必要字段；只受理 text part */
export function parseMessage(raw: unknown): A2AMessage {
  const m = asObject(raw, 'params.message');
  const role = m.role;
  if (role !== 'user' && role !== 'agent') {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, 'message.role 必须是 user 或 agent');
  }
  if (!Array.isArray(m.parts) || m.parts.length === 0) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, 'message.parts 必须是非空数组');
  }
  const parts = m.parts.map((p, i) => {
    const part = asObject(p, `message.parts[${i}]`);
    if (typeof part.kind !== 'string') {
      throw new RpcError(RpcErrorCode.INVALID_PARAMS, `message.parts[${i}].kind 必须是字符串`);
    }
    return part as { kind: string; [k: string]: unknown };
  });
  if (!parts.some((p) => p.kind === 'text')) {
    // v1 只受理文本：静默忽略非文本 part 会让客户端以为「发出去了」，不如响亮拒绝
    throw new RpcError(
      RpcErrorCode.CONTENT_TYPE_NOT_SUPPORTED,
      'v1 只受理 text part（收到的最小实现不含多模态）',
    );
  }
  return {
    role,
    parts: parts as A2AMessage['parts'],
    ...(typeof m.messageId === 'string' ? { messageId: m.messageId } : {}),
    ...(typeof m.taskId === 'string' ? { taskId: m.taskId } : {}),
    ...(typeof m.contextId === 'string' ? { contextId: m.contextId } : {}),
  };
}

/**
 * 把「用户回的一句話」解释成审批决定。
 *
 * 规则刻意写死、可测，且**默认拒绝**：不可逆动作在语义不清时不该被执行。
 * 顺序是先判拒绝 —— 「不同意批准」同时含两个词，先判批准就错了。
 *
 * v1 的已知粗糙处：这是在猜自然语言。需要精确审批的客户端应当走引擎原生
 * `POST /tasks/:id/approve`（它收结构化的逐 tool_use_id 决定），A2A 这条只是
 * 「让 A2A 客户端也能把流程走完」的兜底。
 */
export function parseApprovalReply(text: string): { approved: boolean; reason: string } {
  const t = text.toLowerCase();
  const reject = ['拒绝', '不批', '不同意', '不要', '取消', 'reject', 'deny', 'no', 'cancel'];
  const approve = ['批准', '同意', '通过', '可以', '确认', 'approve', 'yes', 'ok'];
  if (reject.some((w) => t.includes(w))) {
    return { approved: false, reason: `用户在 A2A 通道拒绝：${text.slice(0, 200)}` };
  }
  if (approve.some((w) => t.includes(w))) {
    return { approved: true, reason: `用户在 A2A 通道批准：${text.slice(0, 200)}` };
  }
  return { approved: false, reason: `无法判定为批准（默认拒绝）：${text.slice(0, 200)}` };
}

/** 挂起时给客户端看的一句话 */
function suspendHint(rec: TaskRecord): string {
  if (rec.suspendedReason === 'approval') {
    const pending = rec.pendingApprovals ?? [];
    return `需要审批：${pending.length} 个动作待决（回「批准」或「拒绝」继续）`;
  }
  if (rec.suspendedReason === 'timer') {
    return '任务在等待一个时刻，到点会自动继续';
  }
  return '任务在等待输入';
}

async function readBinding(deps: A2ADeps, contextId: string) {
  return deps.stores.intentStore.get(contextId);
}

async function bumpTurn(deps: A2ADeps, contextId: string, agentId: string, taskId?: string) {
  const cur = await readBinding(deps, contextId);
  const nextSeq = (cur?.turnSeq ?? 0) + 1;
  await deps.stores.intentStore.put({
    contextId,
    agentId,
    subSessionId: subSessionIdOf(contextId, agentId),
    ...(taskId ? { lastTaskId: taskId } : cur?.lastTaskId ? { lastTaskId: cur.lastTaskId } : {}),
    turnSeq: nextSeq,
    updatedAt: Date.now(),
  });
  return nextSeq;
}

/**
 * 等任务到「可以回话」的状态：
 * - 终态 → 返回
 * - `suspended` → 返回（它在等人，继续等只会等到超时）
 * - 超时 → 返回当前状态（调用方据此回「已受理」）
 */
export async function waitForSettle(
  rec0: TaskRecord,
  poll: (id: string) => Promise<TaskRecord | undefined> | TaskRecord | undefined,
  opts: { timeoutMs: number; pollMs?: number },
): Promise<TaskRecord> {
  const interval = opts.pollMs ?? 150;
  const deadline = Date.now() + opts.timeoutMs;
  let rec = rec0;
  for (;;) {
    if (SETTLED.has(rec.status) || rec.status === 'suspended') return rec;
    if (Date.now() >= deadline) return rec;
    await new Promise((r) => setTimeout(r, interval));
    const next = await poll(rec.taskId);
    if (!next) return rec; // 记录消失（store 抖动）时不要死循环
    rec = next;
  }
}

export interface SendResult {
  task: A2ATask;
  /** 这次 `message/send` 实际做了什么 —— 路由层用它写日志与 trace */
  action: 'submitted' | 'approved' | 'rejected' | 'signaled' | 'returned-existing';
}

export async function handleMessageSend(deps: A2ADeps, rawParams: unknown): Promise<SendResult> {
  const params = asObject(rawParams ?? {}, 'params');
  const message = parseMessage(params.message);
  const text = messageText(message);
  if (text.trim().length === 0) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, 'message 里没有文本内容');
  }
  const cfg = asObject(params.configuration ?? {}, 'params.configuration');
  const blocking = cfg.blocking !== false;

  const agentId = deps.entry.id;
  const contextId = message.contextId ?? newId('ctx');

  // —— 路径 A：带 taskId ⇒ 这是「继续那个任务」，不是新任务 ——
  if (message.taskId) {
    const existing = await deps.entry.runner.poll(message.taskId);
    if (!existing) {
      throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${message.taskId}`);
    }
    const state = toTaskState(existing.status);

    if (state === 'input-required') {
      if (existing.suspendedReason === 'approval') {
        const decision = parseApprovalReply(text);
        const pending = existing.pendingApprovals ?? [];
        if (pending.length === 0) {
          throw new RpcError(
            RpcErrorCode.UNSUPPORTED_OPERATION,
            '任务挂起但没有待决动作，无法按审批处理',
          );
        }
        try {
          const rec = await deps.entry.runner.approve(
            existing.taskId,
            Object.fromEntries(
              pending.map((id) => [id, { approved: decision.approved, reason: decision.reason }]),
            ),
            { decidedBy: `${deps.principal.via}:${deps.principal.subject}` },
          );
          const settled = blocking
            ? await waitForSettle(rec, (id) => deps.entry.runner.poll(id), {
                timeoutMs: deps.waitTimeoutMs,
                ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
              })
            : rec;
          return {
            task: toA2ATask(settled, { contextId, suspendedHint: suspendHint(settled) }),
            action: decision.approved ? 'approved' : 'rejected',
          };
        } catch (err) {
          // 状态已经变了（别人批过 / 已终态 / 决定不齐）：如实说，不静默成功
          throw new RpcError(
            RpcErrorCode.UNSUPPORTED_OPERATION,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      // 时间挂起：投一个事件让它把这条输入注入历史并继续
      const rec = await deps.entry.runner.signalTask(existing.taskId, {
        ...(message.messageId ? { eventId: message.messageId } : {}),
        type: 'user.input',
        payload: text,
      });
      const settled = blocking
        ? await waitForSettle(rec, (id) => deps.entry.runner.poll(id), {
            timeoutMs: deps.waitTimeoutMs,
            ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
          })
        : rec;
      return {
        task: toA2ATask(settled, { contextId, suspendedHint: suspendHint(settled) }),
        action: 'signaled',
      };
    }

    if (state === 'working' || state === 'submitted') {
      // 在跑：不接受「插话」（引擎只对挂起态生效），如实回当前状态
      return {
        task: toA2ATask(existing, { contextId, suspendedHint: suspendHint(existing) }),
        action: 'returned-existing',
      };
    }
    // 终态：同 context 的新一轮，落到下面的「新任务」路径
  }

  // —— 路径 B：新任务（可能同 context 的追问）——
  const turnSeq = await bumpTurn(deps, contextId, agentId);
  const idempotencyKey = message.messageId
    ? `${agentId}:${message.messageId}`
    : `${agentId}:${sha1(`${contextId}|${turnSeq}|${text}`)}`;

  // 幂等：同一条 messageId 重投时不要开第二个任务
  const prior = await deps.entry.runner.byIdempotency(idempotencyKey);
  if (prior) {
    const settled = blocking
      ? await waitForSettle(prior, (id) => deps.entry.runner.poll(id), {
          timeoutMs: deps.waitTimeoutMs,
          ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
        })
      : prior;
    return {
      task: toA2ATask(settled, { contextId, suspendedHint: suspendHint(settled) }),
      action: 'returned-existing',
    };
  }

  const submitted = deps.entry.runner.submit(
    { prompt: text },
    {
      idempotencyKey,
      options: {
        sessionId: subSessionIdOf(contextId, agentId),
        labels: {
          tenant: deps.principal.tenant,
          agent: agentId,
          promptVersion: deps.entry.selection.model ?? deps.entry.def.defaultModel ?? 'default',
          turnSeq: String(turnSeq),
          via: deps.principal.via,
        },
      },
    },
  );

  await deps.stores.intentStore.touch(contextId, { lastTaskId: submitted.taskId, turnSeq });

  const settled = blocking
    ? await waitForSettle(submitted, (id) => deps.entry.runner.poll(id), {
        timeoutMs: deps.waitTimeoutMs,
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      })
    : submitted;

  return {
    task: toA2ATask(settled, { contextId, suspendedHint: suspendHint(settled) }),
    action: 'submitted',
  };
}

export async function handleTasksGet(deps: A2ADeps, rawParams: unknown): Promise<A2ATask> {
  const params = asObject(rawParams ?? {}, 'params');
  const id = requireString(params.id, 'params.id');
  const rec = await deps.entry.runner.poll(id);
  if (!rec) throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${id}`);
  return toA2ATask(rec, { contextId: await contextOf(deps, id), suspendedHint: suspendHint(rec) });
}

export async function handleTasksCancel(deps: A2ADeps, rawParams: unknown): Promise<A2ATask> {
  const params = asObject(rawParams ?? {}, 'params');
  const id = requireString(params.id, 'params.id');
  const before = await deps.entry.runner.poll(id);
  if (!before) throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${id}`);
  if (SETTLED.has(before.status)) {
    throw new RpcError(
      RpcErrorCode.TASK_NOT_CANCELABLE,
      `任务已是终态（${toTaskState(before.status)}），取消不了`,
    );
  }
  try {
    const rec = await deps.entry.runner.cancel(id);
    return toA2ATask(rec, {
      contextId: await contextOf(deps, id),
      suspendedHint: suspendHint(rec),
    });
  } catch (err) {
    throw new RpcError(
      RpcErrorCode.TASK_NOT_CANCELABLE,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** 从绑定表里找这个 task 属于哪个 context（找不到就编一个稳定的占位，不抛） */
async function contextOf(deps: A2ADeps, _taskId: string): Promise<string> {
  // 引擎的 TaskRecord 不存 contextId（它不认识这个协议概念），所以反查不了。
  // v1 的口径：`tasks/get` 返回的 contextId 用 `unknown#<agentId>` —— 诚实标注「不知道」，
  // 而不是每查一次生成一个新 UUID（那会让客户端以为上下文变了）。
  return `unknown#${deps.entry.id}`;
}

/**
 * 流式：把「状态变化」翻成 A2A 的 `status-update` 帧。
 *
 * **不转发引擎的 trace 事件** —— 客户端不该看到子 agent 的每次工具调用，
 * 而且那是内部形状（与 A2A 的 update 完全两套）。只转发：状态变化、最终 artifact。
 *
 * 用轮询而不是 `streamTask`：我们要的是「状态变了没有」，而 trace 帧的粒度太细
 * （一次 run 可能几百帧），直接转发会让客户端收到大量无关事件。
 */
export async function streamTaskUpdates(
  deps: A2ADeps,
  taskId: string,
  contextId: string,
  emit: (payload: Record<string, unknown>) => void,
  opts: { signal?: AbortSignal; maxDurationMs?: number } = {},
): Promise<void> {
  const interval = deps.pollMs ?? 250;
  const deadline = Date.now() + (opts.maxDurationMs ?? 5 * 60_000);
  let lastState: A2ATaskState | undefined;

  for (;;) {
    if (opts.signal?.aborted) return;
    if (Date.now() > deadline) return;

    const rec = await deps.entry.runner.poll(taskId);
    if (!rec) {
      emit({
        kind: 'status-update',
        taskId,
        contextId,
        status: { state: 'unknown', timestamp: new Date().toISOString() },
        final: true,
      });
      return;
    }
    const update = statusUpdate(rec, contextId, suspendHint(rec));
    if (update.status.state !== lastState) {
      emit(update as unknown as Record<string, unknown>);
      lastState = update.status.state;
    }
    if (isTerminal(update.status.state)) {
      if (update.status.state === 'completed' && rec.result?.finalText) {
        emit({
          kind: 'artifact-update',
          taskId,
          contextId,
          artifact: {
            artifactId: `${taskId}-final`,
            name: 'final',
            parts: [{ kind: 'text', text: rec.result.finalText }],
          },
          lastChunk: true,
        });
      }
      return;
    }
    // `input-required` 之后流可以继续挂着（客户端会另发 message/send），
    // 但为了不吊死连接，这里**结束这一轮流**：状态已经送到了。
    if (update.status.state === 'input-required') return;

    await new Promise((r) => setTimeout(r, interval));
  }
}

export { agentMessage };
