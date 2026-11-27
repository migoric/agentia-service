/**
 * A2A agent-card 的生成。
 *
 * 纪律（ADR D12）：**路由用的能力目录就是这张 card**，不另维护一份描述。
 * 意图层的 `list_capabilities` 读的就是这里的 `skills`；少维护一份，
 * 就少一次「card 说能做、路由不知道」的漂移。
 *
 * 目标规范版本锁在 `docs/a2a.md`：`protocolVersion: "0.3.0"`。
 * 升级时只改这里与 `protocols/a2a/map.ts` 两处。
 */

import type { AgentDefinition } from './manifest.js';

export const A2A_PROTOCOL_VERSION = '0.3.0';

export interface AgentSkillCard {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
}

export interface AgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  /** 该 agent 的 A2A 端点（绝对地址） */
  url: string;
  preferredTransport: string;
  version: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkillCard[];
}

export interface BuildCardOptions {
  def: AgentDefinition;
  agentId: string;
  /** 对外可达基地址，来自 `service.json` 的 `server.publicUrl` */
  publicUrl: string;
  model?: string;
}

export function buildAgentCard(opts: BuildCardOptions): AgentCard {
  const base = opts.publicUrl.replace(/\/+$/, '');
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: opts.def.name,
    description: opts.def.description,
    url: `${base}/agents/${encodeURIComponent(opts.agentId)}/a2a`,
    preferredTransport: 'JSONRPC',
    version: '0.1.0',
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: opts.def.skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      ...(s.tags ? { tags: s.tags } : {}),
      ...(s.examples ? { examples: s.examples } : {}),
    })),
  };
}

/** 意图层用的紧凑清单：只要「能干什么」，不带路由与协议字段 */
export function capabilityListing(cards: ReadonlyArray<{ id: string; card: AgentCard }>): string {
  return JSON.stringify({
    agents: cards.map(({ id, card }) => ({
      id,
      name: card.name,
      description: card.description,
      skills: card.skills.map((s) => ({ id: s.id, name: s.name, description: s.description })),
    })),
  });
}
