/**
 * 澄清轮数的**硬上限**：`intent.maxClarifyTurns` 不能只是提示词里的一句话。
 *
 * 背景（2026-11-29 审计）：`config.ts` 把 `maxClarifyTurns` 注释成「澄清硬上限；
 * 超过就给候选列表不再猜」，但实现只是把数字拼进 system prompt（`router.ts`）——
 * 模型想多问几轮就多问几轮，代码里没有任何计数与拦截。一个「配置说了另一件事」的典型。
 *
 * 这里用**路由会话的历史**当计数器，而不是新加一张表/一列：
 * - 每轮澄清都是一次 router run，收尾把 `[user, assistant]` 追加进
 *   `${contextId}#intent-router` 的会话历史（`routes-a2a.ts` 每请求都传 session）；
 * - 真派单成功时绑定表会写 agentId，下一轮走 gate 的直接分支，根本不会回到这里 ——
 *   所以「历史里有几轮用户输入」就是「已经追问了几次」，与是否重启无关。
 *
 * 只数**文本型** user 消息：工具结果也是 user 角色（`tool_result` 块），把它算进轮次
 * 会让上限提前触发 —— 那是一个只在开了工具时出现的假阳性。
 */

import type { SessionStore } from '@migor/agentia';
import type { CapabilityItem } from './capability.js';

/** 该 context 的意图层已经问过用户几轮 */
export async function clarifyTurns(store: SessionStore, sessionId: string): Promise<number> {
  const history = await store.load(sessionId);
  return history.filter((m) => m.role === 'user' && typeof m.content === 'string').length;
}

/**
 * 超过上限时的确定性回复：把候选列出来让用户挑，**不再调模型**。
 *
 * 文本里带 id（机器可读）与 name/description（人可读）：用户下一轮直接回 id 即可命中
 * `dispatch` 工具的枚举，而不用再猜「它是不是又派错了」。
 */
export function candidateList(capabilities: readonly CapabilityItem[], maxTurns: number): string {
  const lines = capabilities.map((c) => `- ${c.id}：${c.name} —— ${c.description}`);
  return [
    `已经问了 ${maxTurns} 轮，还没确定该派给谁。请直接指定一个 agent（回它的 id 即可）：`,
    ...lines,
  ].join('\n');
}
