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

import type { TaskRecord } from '@migor/agentia';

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
