/**
 * A2A ↔ 引擎的**唯一**翻译点。
 *
 * 纪律（ADR D11）：状态映射只在这一个文件里。升级 A2A 草案时只改这里与 `card.ts` 两处，
 * 别的文件不该出现 `'input-required'` 这种字面量。
 *
 * 映射表（引擎 `RunStatus` → A2A `TaskState`）：
 *
 * | 引擎 | A2A | 说明 |
 * |---|---|---|
 * | `queued` | `submitted` | 已受理，没开始跑 |
 * | `running` | `working` | 在跑 |
 * | `suspended` | `input-required` | **唯一需要翻译的语义**：引擎的「等审批 / 等时刻」在 A2A 里是「等你给输入」 |
 * | `succeeded` | `completed` | 终态 |
 * | `failed` | `failed` | 终态 |
 * | `cancelled` | `canceled` | 终态（注意 A2A 拼写是单个 l） |
 *
 * 反过来的方向只在两处用：`tasks/cancel` 与「客户端带了 taskId 要继续」，都落到引擎的
 * 既有动作上，不需要把 A2A 状态写回引擎。
 */

import type { TaskRecord } from '@migor/agentia';

export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'rejected'
  | 'auth-required'
  | 'unknown';

const ENGINE_TO_A2A: Record<string, A2ATaskState> = {
  queued: 'submitted',
  running: 'working',
  suspended: 'input-required',
  succeeded: 'completed',
  failed: 'failed',
  cancelled: 'canceled',
};

export function toTaskState(status: string): A2ATaskState {
  return ENGINE_TO_A2A[status] ?? 'unknown';
}

export const TERMINAL_STATES: ReadonlySet<A2ATaskState> = new Set([
  'completed',
  'canceled',
  'failed',
  'rejected',
]);

export function isTerminal(state: A2ATaskState): boolean {
  return TERMINAL_STATES.has(state);
}

export interface TextPart {
  kind: 'text';
  text: string;
}

export interface A2AMessage {
  role: 'user' | 'agent';
  parts: Array<TextPart | { kind: string; [k: string]: unknown }>;
  messageId?: string;
  taskId?: string;
  contextId?: string;
  kind?: 'message';
  /**
   * 协议允许的扩展位（A2A 0.3.0 的 `Message.metadata`）。
   *
   * 意图层用它带 `routedTo`：客户端（与 harness）据此知道「这句话其实是哪个 agent 说的」。
   * 正文里也可能提到，但那是**模型措辞**，不能当读数用 —— 评测要的是确定值。
   */
  metadata?: Record<string, unknown>;
}

export interface A2AArtifact {
  artifactId: string;
  name?: string;
  parts: TextPart[];
}

export interface A2ATaskStatus {
  state: A2ATaskState;
  timestamp: string;
  message?: A2AMessage;
}

export interface A2ATask {
  kind: 'task';
  id: string;
  contextId: string;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

/** 从 A2A message 里抽纯文本。非 text part 直接忽略（v1 只受理 text/plain）。 */
export function messageText(message: A2AMessage | undefined): string {
  if (!message) return '';
  return message.parts
    .map((p) => (p.kind === 'text' ? String((p as TextPart).text ?? '') : ''))
    .filter((s) => s.length > 0)
    .join('\n');
}

export function agentMessage(
  text: string,
  refs: { taskId?: string; contextId?: string; metadata?: Record<string, unknown> } = {},
): A2AMessage {
  return {
    kind: 'message',
    role: 'agent',
    parts: [{ kind: 'text', text }],
    ...(refs.taskId ? { taskId: refs.taskId } : {}),
    ...(refs.contextId ? { contextId: refs.contextId } : {}),
    ...(refs.metadata !== undefined ? { metadata: refs.metadata } : {}),
  };
}

export interface ToTaskOptions {
  contextId: string;
  /** 挂起时把「待批的是什么」带出去，客户端才知道要 ask 什么 */
  suspendedHint?: string;
}

/**
 * `TaskRecord` → A2A `Task`。
 *
 * `artifacts` 只在终态（且成功）时给：中途把半截文本当 artifact 发出去，客户端会当成
 * 「结果已出」，而实际还在跑。流式增量走 `message/stream` 的 status-update，不走这里。
 */
export function toA2ATask(rec: TaskRecord, opts: ToTaskOptions): A2ATask {
  const state = toTaskState(rec.status);
  const timestamp = new Date(rec.finishedAt ?? rec.startedAt ?? rec.createdAt).toISOString();

  const statusMessage =
    state === 'input-required' && opts.suspendedHint
      ? agentMessage(opts.suspendedHint, { taskId: rec.taskId, contextId: opts.contextId })
      : undefined;

  const task: A2ATask = {
    kind: 'task',
    id: rec.taskId,
    contextId: opts.contextId,
    status: {
      state,
      timestamp,
      ...(statusMessage ? { message: statusMessage } : {}),
    },
    metadata: {
      // 引擎侧读数原样带出去：客户端（与 harness）能据此算排队/执行时长
      status: rec.status,
      ...(rec.runId ? { runId: rec.runId } : {}),
      ...(rec.suspendedReason ? { suspendedReason: rec.suspendedReason } : {}),
      ...(rec.pendingApprovals && rec.pendingApprovals.length > 0
        ? { pendingApprovals: rec.pendingApprovals }
        : {}),
    },
  };

  if (state === 'completed' && rec.result?.finalText) {
    task.artifacts = [
      {
        artifactId: `${rec.taskId}-final`,
        name: 'final',
        parts: [{ kind: 'text', text: rec.result.finalText }],
      },
    ];
  }
  if (state === 'failed' && rec.error) {
    task.artifacts = [
      {
        artifactId: `${rec.taskId}-error`,
        name: 'error',
        parts: [{ kind: 'text', text: rec.error.message }],
      },
    ];
  }

  return task;
}

/** 流式事件：A2A 的两种 update 形状 */
export interface TaskStatusUpdateEvent {
  kind: 'status-update';
  taskId: string;
  contextId: string;
  status: A2ATaskStatus;
  final: boolean;
}

export interface TaskArtifactUpdateEvent {
  kind: 'artifact-update';
  taskId: string;
  contextId: string;
  artifact: A2AArtifact;
  append?: boolean;
  lastChunk?: boolean;
}

export function statusUpdate(
  rec: TaskRecord,
  contextId: string,
  hint?: string,
): TaskStatusUpdateEvent {
  const state = toTaskState(rec.status);
  return {
    kind: 'status-update',
    taskId: rec.taskId,
    contextId,
    status: {
      state,
      timestamp: new Date().toISOString(),
      ...(state === 'input-required' && hint
        ? { message: agentMessage(hint, { taskId: rec.taskId, contextId }) }
        : {}),
    },
    final: isTerminal(state),
  };
}
