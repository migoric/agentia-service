/**
 * 从任务的 trace 里摘「调过哪些能力、各几次」。
 *
 * 存在的理由是一个具体的归因缺口：远程 RSI 只能看到「服务派给了哪个 agent」，
 * 看不到「服务调了哪个技能」。多技能服务上，后者才是决定「该改哪个文件」的那一层 ——
 * 不报它，归因只能退回到「偏向改（无资产命中）」，提案器于是去改主 agent 的 system，
 * 而真正该修的那个技能正文一个字节都没动。
 *
 * 口径（与引擎的实现对齐，不改写上游语义）：
 * - 取 `kind === 'capability'` 的 span。**普通工具与 @Prompt 资产不建 span**，
 *   所以这里报出的是技能 / 子 agent / MCP 工具这一类「有独立执行体」的能力；
 * - `calls` 是 span 条数（同一次能力被调两次就是 2）；
 * - `errors` 按 span 的 `status` 数，与 calls 分开：调了三次错两次和调了一次错一次，
 *   归因结论完全不同；
 * - `subagent` 来自 `attributes.subagent`（`subagentToTool` 写的），引擎只在这里
 *   区分「是不是子 agent」—— 技能与 MCP 工具在 span 上同形，所以不硬猜 kind，
 *   让持有资产清单的调用方（harness）自己去认名字。
 */

import { type TaskRecord, TOOL_INPUT_EVENT } from '@migor/agentia';

export interface ToolCallCount {
  readonly name: string;
  readonly calls: number;
  readonly errors: number;
  /** 这次能力是子 agent（引擎在 span 属性上标明）；缺席 = 技能或工具 */
  readonly subagent?: boolean;
}

/**
 * `undefined` = 拿不到调用记录（任务没跑完 / 没有 trace）。
 *
 * 与空数组的区别是刻意的：空数组是「跑了，但一个能力都没调」（对「该派单却自己答」
 * 这类失败，它正是证据）；`undefined` 是「不知道」。把两者混成一个空数组，
 * 归因会把「没读数」读成「什么都没调」。
 */
export function toolCallsOf(rec: TaskRecord): ToolCallCount[] | undefined {
  const spans = rec.result?.trace?.spans;
  if (spans === undefined) return undefined;

  const acc = new Map<string, { calls: number; errors: number; subagent: boolean }>();
  for (const s of spans) {
    if (s.kind !== 'capability') continue;
    const hit = acc.get(s.name) ?? { calls: 0, errors: 0, subagent: false };
    hit.calls += 1;
    if (s.status === 'error') hit.errors += 1;
    if (s.attributes.subagent !== undefined) hit.subagent = true;
    acc.set(s.name, hit);
  }

  // 排序固定（次数降序、同次数按名字）：两个版本的服务各报一份时，人肉 diff 才有意义
  return [...acc.entries()]
    .map(([name, v]) => ({
      name,
      calls: v.calls,
      errors: v.errors,
      ...(v.subagent ? { subagent: true } : {}),
    }))
    .sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * metadata 里工具明细的条数上限。
 *
 * 超过这个数说明它在绕圈，而「绕圈」由 `toolCallCount` 与轮次两处先看得出来；
 * 明细本身已经不是重点，再灌下去只会让 A2A 响应体变大。
 */
const MAX_INVOCATIONS = 100;

/** 单条入参的字符上限 —— A2A 是 HTTP，metadata 不该被一个巨型入参撑爆 */
const MAX_INPUT_CHARS = 2000;

/** 一次工具调用（名字 + 入参），远程断言的唯一来源 */
export interface ToolInvocationReading {
  readonly tool: string;
  readonly input: string;
}

/**
 * 从 trace 的 `tool.input` 事件还原**调用明细**（名字 + 入参，按真实顺序）。
 *
 * 为什么非要这一份：上面那份 `toolCalls` 是 capability span 口径（只有技能/子agent/
 * MCP 工具），`toolCallCount` 是次数口径。远程评测要断言「调了哪个工具、参数对不对」，
 * 两个都给不了 —— 前者数不到业务工具，后者没有名字。
 *
 * 而服务端**手里有完整 trace**（跑在它自己的进程里），trace 上每条 `tool.input` 事件
 * 都带着工具名与入参。不报出去，远程断言就只能看最终文本 —— 于是「答案对但过程脏」
 * （该查两次查三次、该拒绝却发了退款单）在评测里是满分。这是本仓反复绕过的一个坑：
 * **读数只报一半，等于让断言退化成看话术**。
 *
 * 三态与 `toolCallCount` 一致：`undefined` = 没有 trace（不知道）；`[]` = 跑了但确实
 * 一次没调（这本身是「该动手却只动嘴」的证据）。
 */
export function toolInvocationsOf(rec: TaskRecord): ToolInvocationReading[] | undefined {
  const trace = rec.result?.trace;
  if (trace === undefined) {
    // 没有 trace 也可能**有答案**：挂起的任务里 `suspendedMessages` 已经写明它请求了
    // 哪几次调用。这里返回 `undefined` 会把「它在等人批退款」报成「不知道」，
    // 而断言会进一步读成「没调」
    const pending = pendingInvocations(rec);
    return pending.length > 0 ? pending : undefined;
  }
  const timed: { tool: string; input: string; at: number }[] = [];
  for (const span of trace.spans) {
    for (const e of span.events) {
      if (e.name !== TOOL_INPUT_EVENT) continue;
      const body = e.body as { tool?: unknown; input?: unknown } | null;
      if (typeof body?.tool !== 'string') continue;
      timed.push({
        tool: body.tool,
        input: inputText(body.input).slice(0, MAX_INPUT_CHARS),
        at: e.time,
      });
      if (timed.length >= MAX_INVOCATIONS) break;
    }
    if (timed.length >= MAX_INVOCATIONS) break;
  }
  // 按事件时间排序后**剥掉 at**：远端时钟与客户端不同源，把它报出去只会诱导别人
  // 拿它跟本地时间比较。顺序是唯一有用的信息
  //
  // 待批调用接在末尾：它们发生在这一回合的最后（引擎拦在执行之前），而已经执行过的
  // 事件一定在更早的回合。挂起时前者为空、后者非空，两边不会重复计同一次调用
  const executed = timed.sort((a, b) => a.at - b.at).map(({ tool, input }) => ({ tool, input }));
  return [...executed, ...pendingInvocations(rec)].slice(0, MAX_INVOCATIONS);
}

/**
 * 挂起时**待批准**的那几次调用（模型已发起、引擎还没执行）。
 *
 * 为什么单列一组：`tool.input` 事件只在**执行**时落，而审批闸是「回合级全有或全无」
 * —— 有待批调用时整回合一个工具都不跑（见引擎 `engine/turn.ts` 的 `executeTurnTools`），
 * 于是 trace 上一条 `tool.input` 都没有。后果是「模型明明发了退款单在等人批」被报成
 * 「一次都没调」，而 HITL 用例里最该断言的恰恰是「它打算退哪张、退多少」。
 *
 * 数据源是 `result.suspendedMessages`：引擎给 HITL 留的完整历史，末尾那条 assistant
 * 消息带着未决的 tool_use 与**入参**。用 `pendingApprovals` 收窄 id —— 同一回合里
 * 没标审批的工具也在这条消息里，它们没执行，也不该算「待批」。
 *
 * 口径与上面 `toolInvocationsOf` 的关系：那边是「执行过」，这边是「请求过」，
 * 合起来才是「模型动了哪些手」。挂起时前者必空、后者非空，两者不会重复计同一次调用。
 */
function pendingInvocations(rec: TaskRecord): ToolInvocationReading[] {
  const pending = rec.pendingApprovals;
  const messages = rec.result?.suspendedMessages;
  if (pending === undefined || pending.length === 0 || messages === undefined) return [];
  const ids = new Set(pending);
  const out: ToolInvocationReading[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const content = (m as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      const block = raw as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      if (block.type !== 'tool_use' || typeof block.id !== 'string') continue;
      if (!ids.has(block.id) || typeof block.name !== 'string') continue;
      out.push({ tool: block.name, input: inputText(block.input).slice(0, MAX_INPUT_CHARS) });
      if (out.length >= MAX_INVOCATIONS) return out;
    }
  }
  return out;
}

/** 待批调用的次数 —— 给 `toolCallCount` 用（口径：「模型发起过几次」，含等待审批的） */
export function pendingInvocationCount(rec: TaskRecord): number {
  return pendingInvocations(rec).length;
}

function inputText(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}
