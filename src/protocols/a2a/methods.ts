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
import { type TaskRecord, TOOL_OUTPUT_EVENT, type TraceRecordEvent } from '@migor/agentia';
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

/** `streamTask` 的帧类型没从包里导出；从方法签名上取，避免抄一份形状 */
type StreamFrame = Parameters<Parameters<AgentEntry['runner']['streamTask']>[1]>[0];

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
  /**
   * 租户预算（`resolveQuota` 的唯一出口）。
   *
   * A2A 是业务主入口，此前 `runner.submit` 完全没带 `maxCostUsd/maxTotalTokens` ——
   * 于是 `limits.tenantQuotas` 与 `eval-` 默认配额只对引擎原生 `/run` `/tasks` 生效，
   * 对真正的业务流量不生效（配置写着有顶、账单上没有顶）。
   */
  quota?: { maxCostUsd?: number; maxTotalTokens?: number };
  /** 提交时写进 trace 的提示词版本（digest）；与引擎 handler 同一口径 */
  promptVersion: string;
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
    await assertOwnership(deps, message.taskId);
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
            task: toA2ATask(settled, {
              contextId,
              model: deps.entry.model,
              suspendedHint: suspendHint(settled),
            }),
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
        task: toA2ATask(settled, {
          contextId,
          model: deps.entry.model,
          suspendedHint: suspendHint(settled),
        }),
        action: 'signaled',
      };
    }

    if (state === 'working' || state === 'submitted') {
      // 在跑：不接受「插话」（引擎只对挂起态生效），如实回当前状态
      return {
        task: toA2ATask(existing, {
          contextId,
          model: deps.entry.model,
          suspendedHint: suspendHint(existing),
        }),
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
      task: toA2ATask(settled, {
        contextId,
        model: deps.entry.model,
        suspendedHint: suspendHint(settled),
      }),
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
          promptVersion: deps.promptVersion,
          turnSeq: String(turnSeq),
          via: deps.principal.via,
        },
        ...(deps.quota?.maxCostUsd !== undefined ? { maxCostUsd: deps.quota.maxCostUsd } : {}),
        ...(deps.quota?.maxTotalTokens !== undefined
          ? { maxTotalTokens: deps.quota.maxTotalTokens }
          : {}),
      },
    },
  );

  await deps.stores.intentStore.touch(contextId, { lastTaskId: submitted.taskId, turnSeq });
  // 任务 → 上下文的归属按任务记一份：`tasks/get` 允许客户端拿**任何时刻**的 taskId
  // 回来问，而绑定表的 `lastTaskId` 只有一格（见 `rememberTask` 的注释）
  await deps.stores.intentStore.rememberTask({
    taskId: submitted.taskId,
    contextId,
    agentId,
    tenant: deps.principal.tenant,
  });

  const settled = blocking
    ? await waitForSettle(submitted, (id) => deps.entry.runner.poll(id), {
        timeoutMs: deps.waitTimeoutMs,
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      })
    : submitted;

  return {
    task: toA2ATask(settled, {
      contextId,
      model: deps.entry.model,
      suspendedHint: suspendHint(settled),
    }),
    action: 'submitted',
  };
}

export async function handleTasksGet(deps: A2ADeps, rawParams: unknown): Promise<A2ATask> {
  const params = asObject(rawParams ?? {}, 'params');
  const id = requireString(params.id, 'params.id');
  await assertOwnership(deps, id);
  const rec = await deps.entry.runner.poll(id);
  if (!rec) throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${id}`);
  return toA2ATask(rec, {
    contextId: await contextOf(deps, id),
    model: deps.entry.model,
    suspendedHint: suspendHint(rec),
  });
}

export async function handleTasksCancel(deps: A2ADeps, rawParams: unknown): Promise<A2ATask> {
  const params = asObject(rawParams ?? {}, 'params');
  const id = requireString(params.id, 'params.id');
  await assertOwnership(deps, id);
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
      model: deps.entry.model,
      suspendedHint: suspendHint(rec),
    });
  } catch (err) {
    throw new RpcError(
      RpcErrorCode.TASK_NOT_CANCELABLE,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * 这个 task 属于哪个 context。
 *
 * 读 `task_context` 归属表（`message/send` 派发时写入）。查不到时给一个**稳定**占位
 * `unknown#<agentId>`：显式路由直投（`POST /agents/<id>/tasks`）本来就没有 A2A 上下文，
 * 老数据也可能被 prune 掉。绝不每次生成新 UUID —— 那会让客户端以为「同一个任务换了
 * 上下文」，比诚实地说「不知道」更糟。
 */
async function contextOf(deps: A2ADeps, taskId: string): Promise<string> {
  const found = await deps.stores.intentStore.findContextOfTask(taskId);
  return found?.contextId ?? `unknown#${deps.entry.id}`;
}

/**
 * 任务归属校验 —— 租户隔离里**唯一不可省**的那条。
 *
 * `taskId` 是 UUID，猜不到，但「猜不到」不是隔离：一个租户只要拿到过一次 id
 * （日志、报错信息、别人的截图），`tasks/get` 就能读出完整的 finalText。所以每个
 * 按 id 进来的方法都要过这一关。
 *
 * 两条刻意的选择：
 * - **查不到就放行**。显式路由直投（`POST /agents/<id>/tasks`）没有 A2A 上下文，
 *   归属表里没有它；一律拒绝会让这条老路径整体失效。不对称是有意的：能证明
 *   「属于别人」才拒绝，证明不了就当成自己的（那条路径本来就没有跨租户的可能）。
 * - **拒绝的话术与「不存在」完全一致**（都回 -32001）。差别话术等于把 taskId
 *   变成一个可探测的租户线索：攻击者能从「不存在」与「无权」的差别里确认某个 id 存在。
 */
async function assertOwnership(deps: A2ADeps, taskId: string): Promise<void> {
  const found = await deps.stores.intentStore.findContextOfTask(taskId);
  if (found === undefined) return;
  // 空串 = 老数据（加 tenant 列之前写的），按「未知」放行，理由同上
  if (found.tenant === '') return;
  if (found.tenant !== deps.principal.tenant) {
    throw new RpcError(RpcErrorCode.TASK_NOT_FOUND, `任务不存在：${taskId}`);
  }
}

/**
 * 流式：事件驱动（引擎的 `streamTask`）+ 终态以记录为准。
 *
 * 之前是 250ms 轮询 `poll`。短任务看不出差别，长任务里客户端三十秒只收到一句
 * 「working」—— 中间调了哪些工具、哪一步失败了，全落在轮询的缝里。引擎本来就有
 * `streamTask`（先重放后实时、终态发 `end`、跨进程发 `unavailable`），自己再轮一遍
 * 是重复实现，而且实现得更差。
 *
 * 四条纪律：
 * 1. **不转发 trace 帧原文**。客户端不该看到子 agent 的每次 span（那是内部形状，
 *    与 A2A 的 update 完全两套）。只把 `tool.output` 翻成一句人话挂到 `status-update`。
 * 2. **终态以 `end` 带的记录为准**，不自己拼状态。
 * 3. **`input-required` 提前收流**：状态已经送到了，客户端接下来会另发 `message/send`；
 *    流挂着只会让连接白等（引擎那边也不把 suspended 算终态）。
 * 4. **跨进程不回退成轮询**：`unavailable` 之后引擎会补 `end` 或 `closed`，照它收尾。
 *    自己再轮一遍等于开第二条真相，两条一有分歧就没法判断该信谁。
 */
export async function streamTaskUpdates(
  deps: A2ADeps,
  taskId: string,
  contextId: string,
  emit: (payload: Record<string, unknown>) => void,
  opts: { signal?: AbortSignal; maxDurationMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (opts.maxDurationMs ?? 5 * 60_000);
  let lastState: A2ATaskState | undefined;

  const sendState = (rec: TaskRecord): boolean => {
    const update = statusUpdate(rec, contextId, suspendHint(rec));
    if (update.status.state !== lastState) {
      emit(update as unknown as Record<string, unknown>);
      lastState = update.status.state;
    }
    return isTerminal(update.status.state);
  };

  const sendArtifact = (rec: TaskRecord): void => {
    const text = rec.result?.finalText;
    if (text === undefined || text === '') return;
    emit({
      kind: 'artifact-update',
      taskId,
      contextId,
      artifact: {
        artifactId: `${taskId}-final`,
        name: 'final',
        parts: [{ kind: 'text', text }],
      },
      lastChunk: true,
    });
  };

  // 首帧：立刻把当前状态送出去。`streamTask` 的第一帧要等它自己的 poll 周期，
  // 而「客户端刚连上就连一句 working 都没有」是最容易被当成挂死的体验
  const initial = await deps.entry.runner.poll(taskId);
  if (initial === undefined) {
    emit({
      kind: 'status-update',
      taskId,
      contextId,
      status: { state: 'unknown', timestamp: new Date().toISOString() },
      final: true,
    });
    return;
  }
  if (sendState(initial)) {
    sendArtifact(initial);
    return;
  }
  if (lastState === 'input-required') return;

  /**
   * 帧队列 + 唤醒：`streamTask` 的 listener 是**同步**调用的，所以 emit 天然串行
   * （不需要额外的锁）；主循环 await 队列，等待时靠 ping 提前醒来。
   */
  const queue: StreamFrame[] = [];
  let wake: (() => void) | undefined;
  const ping = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  const unsubscribe = await deps.entry.runner.streamTask(taskId, (f) => {
    queue.push(f);
    ping();
  });

  try {
    for (;;) {
      if (opts.signal?.aborted === true) return;
      if (Date.now() > deadline) return;

      const frame = queue.shift();
      if (frame === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          // 兜底：没有新帧时也要定期醒来检查 deadline / abort
          setTimeout(resolve, 500);
        });
        continue;
      }

      if (frame.type === 'end') {
        if (sendState(frame.record)) sendArtifact(frame.record);
        return;
      }
      if (frame.type === 'closed') return;
      if (frame.type === 'unavailable') continue; // 随后会补 end / closed
      if (frame.type === 'trace') {
        const note = progressNote(frame.event);
        if (note !== undefined) {
          emit({
            kind: 'status-update',
            taskId,
            contextId,
            status: {
              state: lastState ?? 'working',
              timestamp: new Date().toISOString(),
              message: agentMessage(note, { taskId, contextId }),
            },
            final: false,
          });
        }
      }
      // `truncated`：重放缓冲被裁了前面一段，不影响状态，忽略即可
    }
  } finally {
    unsubscribe();
  }
}

/**
 * 把一条记账事件翻成一句进度；其余事件一律不翻译。
 *
 * 只有 `tool.output` 值得说：它是「这一步做完了」的唯一边界（llm.turn 的粒度是模型
 * 往返，一次 run 里可能几十次，翻出来是噪声）。名字用导出的常量而不是字面量 ——
 * 那个名字是跨层契约，改名时编译要能报错。
 *
 * 导出是为了能单独测这张翻译表：走完整流的路径需要「一个有工具、又不需要审批」的
 * 任务，而 mock 模型里只有带审批的 `issue_refund` 会真的调工具 —— 那种测试会因为
 * 一个与翻译无关的原因（审批流程变了）而红。
 */
export function progressNote(e: TraceRecordEvent): string | undefined {
  if (e.type !== 'span.event' || e.event.name !== TOOL_OUTPUT_EVENT) return undefined;
  const body = e.event.body as { tool?: unknown; ok?: unknown } | null;
  const tool = typeof body?.tool === 'string' ? body.tool : undefined;
  if (tool === undefined) return undefined;
  return body?.ok === false ? `调用 ${tool} 失败` : `已调用 ${tool}`;
}

export { agentMessage };
