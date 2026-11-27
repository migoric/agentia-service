/**
 * 判定阶梯：哪些请求**不该**为意图层付一次 LLM 调用。
 *
 * 三级短路，越前越便宜（也越确定）：
 *
 * | 顺序 | 条件 | 结果 | 为什么 |
 * |---|---|---|---|
 * | ① | 路径带 `/agents/<id>/` | 直连 | 显式指定被模型改写 = 行为不可预期 |
 * | ② | 对外只有一个 agent | 直连 | 没有可路由的东西，进意图层是纯成本 |
 * | ③ | context 已绑定 agent | 直连 | 多轮的第 2..N 轮不该再花一次 LLM（也让成本 O(1)） |
 * | ④ | 其余 | 进意图层 | 唯一一次额外调用 |
 *
 * 第 ③ 条还有一个**语义**作用，不只是省钱：`input-required` 之后用户补的信息
 * 必须回到原子 agent 手上。绑定优先于重新路由，才让「继续那个任务」成立。
 */

import type { AgentEntry } from '../agents/registry.js';
import type { IntentSessionStore } from './session.js';

export type RouteDecision =
  | {
      kind: 'direct';
      entry: AgentEntry;
      reason: 'explicit' | 'single' | 'bound';
      /** bound 时把上一个 taskId 带出来：它可能正挂起等人 */
      lastTaskId?: string;
    }
  | { kind: 'intent'; candidates: AgentEntry[]; maxClarifyTurns: number };

export interface GateOptions {
  /** 对外可路由的 agent（不含意图层自己） */
  candidates: AgentEntry[];
  store: IntentSessionStore;
  maxClarifyTurns: number;
  /** 绑定多久算过期；过期只意味着「重新路由」，不是错误 */
  bindingTtlMs?: number;
}

export async function decideRoute(
  opts: GateOptions,
  input: { explicitAgentId?: string; contextId?: string },
): Promise<RouteDecision> {
  if (input.explicitAgentId) {
    const entry = opts.candidates.find((e) => e.id === input.explicitAgentId);
    if (entry) return { kind: 'direct', entry, reason: 'explicit' };
    // 显式指定了一个不存在的 agent：交给调用方回 404（不要悄悄改派）
    throw new Error(`未知 agent：${input.explicitAgentId}`);
  }

  if (opts.candidates.length === 1) {
    const only = opts.candidates[0];
    if (only) return { kind: 'direct', entry: only, reason: 'single' };
  }

  if (input.contextId) {
    const binding = await opts.store.get(input.contextId);
    if (binding) {
      const ttl = opts.bindingTtlMs ?? 12 * 60 * 60_000;
      const fresh = Date.now() - binding.updatedAt <= ttl;
      const entry = opts.candidates.find((e) => e.id === binding.agentId);
      if (fresh && entry) {
        return {
          kind: 'direct',
          entry,
          reason: 'bound',
          ...(binding.lastTaskId ? { lastTaskId: binding.lastTaskId } : {}),
        };
      }
      if (!fresh) {
        // 过期的绑定顺手清掉：这里就是「惰性 TTL」的落点，不需要定时任务
        await opts.store.delete(binding.contextId);
      }
    }
  }

  return { kind: 'intent', candidates: opts.candidates, maxClarifyTurns: opts.maxClarifyTurns };
}
