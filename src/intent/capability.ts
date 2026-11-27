/**
 * 能力清单：**从各 agent 的 card 生成**，不另维护一份描述（ADR D12）。
 *
 * 少维护一份就少一次漂移，而漂移的方向恰好是最坏的那个：
 * card 说能做、路由不知道 —— 外面发现得到，里面派不过去。
 */

import type { AgentEntry } from '../agents/registry.js';

export interface CapabilityItem {
  id: string;
  name: string;
  description: string;
  skills: Array<{ id: string; name: string; description: string }>;
}

export function buildCapabilities(entries: readonly AgentEntry[]): CapabilityItem[] {
  return entries.map((e) => ({
    id: e.id,
    name: e.card.name,
    description: e.card.description,
    skills: e.card.skills.map((s) => ({ id: s.id, name: s.name, description: s.description })),
  }));
}
