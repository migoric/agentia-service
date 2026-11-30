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

import { runSummary, type TaskRecord } from '@migor/agentia';
import { pendingInvocationCount, toolCallsOf, toolInvocationsOf } from './tool-calls.js';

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
  /** 实际生效的模型（客户端与 harness 用它判「两次跑分可比吗」） */
  model: string;
  /** 挂起时把「待批的是什么」带出去，客户端才知道要 ask 什么 */
  suspendedHint?: string;
}

/**
 * 任务的 token 用量（四类 + 合计 + 成本，成本可能缺席）。
 *
 * `costEstimate` 缺席有两种原因，都与「0 元」不同：模型不在价格表里、或端点没报计量。
 * 所以它**不写 0** —— 客户端据此判断「这条成本能不能用于比较」。
 */
export function usageOf(rec: TaskRecord):
  | {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalTokens: number;
      costUsd?: number;
    }
  | undefined {
  // `trace` 也要 `?.`：任务没跑完 / trace 没落盘时 `result` 在、`trace` 不在，
  // 写成 `result?.trace.x` 会在那里抛 —— 而这只该让用量「不知道」，不该让整个
  // metadata 装配失败（读者的第一反应会是「服务挂了」，实际只是缺一份 trace）
  const u = rec.usageTotal ?? rec.result?.trace?.totalUsage;
  if (u === undefined) return undefined;
  const total = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens;
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheCreationTokens: u.cacheCreationTokens,
    totalTokens: total,
    ...(u.costEstimate !== undefined ? { costUsd: u.costEstimate } : {}),
  };
}

/**
 * 意图入口回给客户端（与 harness）的**被派单任务读数**。
 *
 * 为什么单独抽出来：意图入口的响应是 `Message` 而不是 `Task`，它的 metadata 由
 * `routes-a2a.ts` 手工拼 —— 此前只放了 router 自己那次 run 的 `usage`，被派单子任务的
 * 用量与 `toolCalls` 一个都没带。于是远程评测（`eval --remote` 走意图入口时）的
 * 成本只记调度成本、技能归因恒为空，报告看起来完全正常。
 *
 * 四项都是「拿不到就不写」：`usage` 缺席 = 不知道花了多少（不是 0 元），
 * `toolCalls` 缺席 = 拿不到调用记录（不是「什么都没调」），`toolCallCount` 同理。
 */
export function taskReadings(rec: TaskRecord): {
  usage?: NonNullable<ReturnType<typeof usageOf>>;
  toolCalls?: import('./tool-calls.js').ToolCallCount[];
  toolCallCount?: number;
  toolInvocations?: import('./tool-calls.js').ToolInvocationReading[];
  iterations?: number;
} {
  const usage = usageOf(rec);
  const toolCalls = toolCallsOf(rec);
  const toolCallCount = toolCallCountOf(rec);
  const toolInvocations = toolInvocationsOf(rec);
  const iterations = rec.result?.iterations;
  return {
    ...(usage !== undefined ? { usage } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(toolInvocations !== undefined ? { toolInvocations } : {}),
    ...(iterations !== undefined ? { iterations } : {}),
  };
}

/**
 * 工具调用**总次数**（含普通 `@Tool`）—— 与 `toolCalls` 数组是两个口径，别混用。
 *
 * `toolCallsOf` 数的是 capability span，只覆盖技能 / 子 agent / MCP 工具：引擎的
 * `SpanKind` 只有 `run | capability | llm.turn`，普通工具与 @Prompt 资产【不建 span】，
 * 它们只记在回合 span 的 `tool.output` 事件上（口径见引擎 `core/trace.ts` 与
 * `integrations/report.ts` 的 `runSummary`）。
 *
 * 业务 agent 里最常见的恰恰是普通工具（查单、算账、发消息），所以只报数组会让
 * 「工具调用」这个读数在业务场景下恒为 0 —— 而 0 在人眼里是「一次都没调」，
 * 那是把「这个口径数不到」读成了「没发生」。
 *
 * 三态：`undefined` = 没有 trace（不知道）；`0` = 跑了且确实一次没调。
 */
function toolCallCountOf(rec: TaskRecord): number | undefined {
  const trace = rec.result?.trace;
  if (trace === undefined) return undefined;
  // 只能数到**执行过**的（`tool.output` 事件）。挂起时审批闸整回合不执行，于是
  // 模型发的退款单在这里是 0 —— 与 `toolInvocations` 的「请求过」相加，才是
  // 「模型动了几次手」。不相加的话，看板会在「它在等人批退款」时印出「0 工具」
  return runSummary(trace).toolCalls + pendingInvocationCount(rec);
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
  const usage = usageOf(rec);
  const toolCalls = toolCallsOf(rec);
  const toolCallCount = toolCallCountOf(rec);
  const toolInvocations = toolInvocationsOf(rec);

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
      model: opts.model,
      ...(rec.runId ? { runId: rec.runId } : {}),
      /**
       * 这次任务的 token 用量。
       *
       * 为什么必须带：harness 侧做「跨服务评测」时，回归门要靠 token 判「没变好还更贵」。
       * 不回报的话每条的 tokens 只能是 0 —— 那让 token 判据静默失效，只剩通过率能比，
       * 而「通过率一样但贵了一倍」恰恰是 RSI 最该拦住的一种退化。
       *
       * 优先 `usageTotal`（多段恢复任务的累计），它缺席时才退回本次 run 的 trace 用量：
       * 一个任务可能被审批挂起过、跑了两段，只看最后一段会漏掉前半段的钱。
       */
      ...(usage !== undefined ? { usage } : {}),
      // 轮次：harness 报告里「跑了几轮」的读数。不报的话远程用例一律显示 0 轮，
      // 而那在人眼里像「什么都没跑」
      ...(rec.result?.iterations !== undefined ? { iterations: rec.result.iterations } : {}),
      /**
       * 这次调过哪些能力（技能 / 子 agent / MCP 工具），各几次、错几次。
       *
       * 不给它，远程 RSI 的归因就只能到「派给了哪个 agent」为止；多技能服务上
       * 那一层不足以定位该改哪个文件（改主 system 是最省事也最没用的一步）。
       * 缺席 = 拿不到（没 trace），不是「什么都没调」—— 空数组才是后者。
       */
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      /**
       * 工具调用**总次数**，含普通 `@Tool`（数组那份只覆盖技能 / 子 agent / MCP 工具）。
       *
       * 两个口径并存是刻意的：数组回答「该改哪个文件」（归因要名字），次数回答
       * 「到底有没有动手」（业务工具几乎都是普通 `@Tool`）。只有数组时，远程报告里
       * 的「工具调用」在普通工具场景下恒为 0 —— 那是把「数不到」当成「没调」。
       */
      ...(toolCallCount !== undefined ? { toolCallCount } : {}),
      /**
       * 工具调用**明细**（名字 + 入参，按真实顺序）。
       *
       * 与上面两项互补：`toolCalls` 给能力名（capability span 口径），`toolCallCount`
       * 给次数（含普通 `@Tool`），这一份才带**入参**。远程断言「它退的是哪张单、
       * 金额对不对」「该拒绝时是不是真的没发退款单」都要读它 —— 前两项都给不了参数，
       * 于是「答案正确但过程脏」在远程评测里是满分。
       *
       * 缺席 = 没有 trace（不知道）；`[]` = 跑了但确实一次没调（这本身是证据）。
       */
      ...(toolInvocations !== undefined ? { toolInvocations } : {}),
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
