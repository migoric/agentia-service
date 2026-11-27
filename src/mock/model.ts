/**
 * 零 key 的假模型 —— 让「A2A → 意图层 → dispatch → 子 agent → 汇总」整条链路
 * 在没有 API key、没有外网的环境里也能真跑一遍。
 *
 * 它不只是一个测试替身：部署验证的第一道门就是「这条链路通不通」，而用真模型验证
 * 会把「链路坏了」和「模型没配额」混成同一个错误。
 *
 * 行为是一组固定规则（**可预测优先于聪明**）：
 *
 * | 场景 | 判定 | 动作 |
 * |---|---|---|
 * | 意图层首轮 | 菜单里有 `list_capabilities` 且还没调过 | 调它 |
 * | 意图层次轮 | 已有能力清单、还没 dispatch 过 | 调 `dispatch`，目标取清单第一个 |
 * | 意图层收尾 | 已有 dispatch 结果 | 用它产出的文本作答 |
 * | 业务 agent + 含「退款」+ 有 `issue_refund` | 关键词命中 | 调 `issue_refund`（带审批 ⇒ 会挂起） |
 * | 其余 | — | 回一段带 agent 名的文本 |
 *
 * 两种使用方式共用同一套判定：`mockClient()` 直接注入、`mock/server.ts` 起假端点
 * （推荐后者 —— 引擎默认 client 也会走它，于是 `/run`、`app.run`、`runner` 三条路一致）。
 */

import type { Message, MessageParam, ModelClient } from '@migor/agentia';

interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content?: unknown;
  is_error?: boolean;
}

type AnyBlock = Record<string, unknown>;

function blocks(message: MessageParam): AnyBlock[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return message.content as unknown as AnyBlock[];
}

function textOf(message: MessageParam): string {
  return blocks(message)
    .map((b) => (b.type === 'text' ? String(b.text ?? '') : ''))
    .join('\n');
}

function toolResults(messages: readonly MessageParam[]): ToolResultBlock[] {
  const out: ToolResultBlock[] = [];
  for (const m of messages) {
    for (const b of blocks(m)) {
      if (b.type === 'tool_result') out.push(b as unknown as ToolResultBlock);
    }
  }
  return out;
}

function resultText(block: ToolResultBlock): string {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((x) => (typeof x === 'object' && x !== null ? String((x as AnyBlock).text ?? '') : ''))
      .join('');
  }
  return '';
}

/**
 * **最后一条**「真 user 文本」（跳过 tool_result 那种 user 消息）。
 *
 * 为什么是最后一条而不是第一条：多轮会话里第一条永远是「上一轮说了什么」，
 * 拿它当本次意图会把用户的新问题当成旧问题重放 —— 假模型于是「怎么问都一样」，
 * 而这正是它应该照出来的那类问题（真模型也会被错误的历史切片带偏）。
 */
function lastRealUserText(messages: readonly MessageParam[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const t = textOf(m);
    if (t.trim().length > 0 && !t.includes('"tool_use_id"')) return t;
  }
  return '';
}

/**
 * 最后一条真 user 消息的**下标**（拿不到就 -1）。
 *
 * 退款分支要判断「这一轮是否已经调过 `issue_refund`」，而「这一轮」的边界就是
 * 最后一条真 user 文本 —— 不能只看「历史里有没有出现过」：多轮里上一轮调过，
 * 这一轮就再也不调了，于是「拒绝后重来」这类路径永远测不到。
 */
function lastRealUserIndex(messages: readonly MessageParam[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const t = textOf(m);
    if (t.trim().length > 0 && !t.includes('"tool_use_id"')) return i;
  }
  return -1;
}

/** 从用户文本里抠票号；抠不到用一个稳定的占位（不硬编码某个具体票号） */
function invoiceIdIn(text: string): string {
  const m = /INV[-\s_]?(\d{3,})/i.exec(text);
  return m ? `INV-${m[1]}` : 'INV-0000';
}

let seq = 0;
function toolUse(name: string, input: Record<string, unknown>): Message {
  seq += 1;
  return {
    id: `msg_mock_${seq}`,
    type: 'message',
    role: 'assistant',
    model: 'mock',
    content: [{ type: 'tool_use', id: `tu_mock_${seq}`, name, input } as never],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 8 },
  } as Message;
}

function textMessage(text: string): Message {
  seq += 1;
  return {
    id: `msg_mock_${seq}`,
    type: 'message',
    role: 'assistant',
    model: 'mock',
    content: [{ type: 'text', text } as never],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: Math.max(1, Math.ceil(text.length / 4)) },
  } as Message;
}

export interface DecideInput {
  tools?: ReadonlyArray<{ name: string }>;
  messages: readonly MessageParam[];
  label?: string;
}

/** 纯函数：给定一次模型请求，决定假模型该怎么回 */
export function decideResponse(input: DecideInput): Message {
  const label = input.label ?? 'mock';
  const toolNames = new Set((input.tools ?? []).map((t) => t.name));
  const results = toolResults(input.messages);
  const called = new Set(
    input.messages.flatMap((m) =>
      blocks(m)
        .filter((b) => b.type === 'tool_use')
        .map((b) => String(b.name)),
    ),
  );

  // —— 意图层 ——
  if (toolNames.has('list_capabilities') && !called.has('list_capabilities')) {
    return toolUse('list_capabilities', {});
  }
  // 无覆盖领域：让「意图层不许硬派」这条可验。真模型靠 prompt 第 8 条，假模型靠关键词 ——
  // 两边验的是同一件事：**没有 agent 覆盖时，一个子任务都不该被创建**。
  const earlyUser = lastRealUserText(input.messages);
  if (toolNames.has('dispatch') && /天气|股票行情/.test(earlyUser)) {
    return textMessage(`[${label}] 这件事我这边办不了：没有可用的 agent 覆盖该领域。`);
  }
  if (toolNames.has('dispatch') && !called.has('dispatch')) {
    const listing = results.map(resultText).find((t) => t.includes('"agents"'));
    let target = 'report';
    if (listing) {
      try {
        const parsed = JSON.parse(listing) as { agents?: Array<{ id?: string }> };
        const first = parsed.agents?.[0]?.id;
        if (typeof first === 'string' && first.length > 0) target = first;
      } catch {
        // 清单不是 JSON 就退回缺省目标：mock 不该在这里抛错
      }
    }
    const task = lastRealUserText(input.messages).slice(0, 400) || '（空请求）';
    return toolUse('dispatch', { agentId: target, task });
  }
  if (toolNames.has('dispatch') && called.has('dispatch')) {
    const dispatched = results
      .map(resultText)
      .filter((t) => t.includes('"status"'))
      .pop();
    return textMessage(`[${label}] 已由子 agent 处理完毕。${dispatched ?? ''}`.trim());
  }

  // —— 业务 agent：退款关键词走带审批的写工具（让 input-required 可验）——
  const userText = lastRealUserText(input.messages);
  const lastUser = lastRealUserIndex(input.messages);
  const refundCalledThisTurn = input.messages
    .slice(lastUser + 1)
    .some((m) => blocks(m).some((b) => b.type === 'tool_use' && String(b.name) === 'issue_refund'));
  if (userText.includes('退款') && toolNames.has('issue_refund') && !refundCalledThisTurn) {
    return toolUse('issue_refund', {
      invoiceId: invoiceIdIn(userText),
      amount: 100,
      reason: '用户申请退款（mock）',
    });
  }

  return textMessage(
    `[${label}] 收到：${userText.slice(0, 160)}${userText.length > 160 ? '…' : ''}`,
  );
}

export interface MockModelOptions {
  label?: string;
}

export function mockClient(opts: MockModelOptions = {}): ModelClient {
  return {
    messages: {
      stream(params) {
        const handlers: Array<(delta: string) => void> = [];
        return {
          on(event: 'text', cb: (delta: string) => void): void {
            if (event === 'text') handlers.push(cb);
          },
          async finalMessage(): Promise<Message> {
            const message = decideResponse({
              ...(params.tools ? { tools: params.tools } : {}),
              messages: params.messages,
              ...(opts.label ? { label: opts.label } : {}),
            });
            for (const h of handlers) {
              for (const block of message.content as unknown as AnyBlock[]) {
                if (block.type === 'text') h(String(block.text ?? ''));
              }
            }
            return message;
          },
        };
      },
    },
  };
}
