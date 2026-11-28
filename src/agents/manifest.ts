/**
 * 业务 agent 的装配清单 —— **代码，不是配置**。
 *
 * 「通用框架」的边界（ADR D8）：`service.json` 只说「装哪个、用哪个模型、配额多严」，
 * 而「这个 agent 的提示词是什么、有哪些工具」写在这里。
 *
 * 加一个 agent = 加一个文件（`export const xxx: AgentDefinition`）+ 在本文件注册。
 * 注册表是 `service.json` 里 `agents[].id` 的唯一真值来源：配置里写了一个没注册的 id ⇒
 * 启动期失败（`registry/build.ts` 校验），不会拖到第一次请求。
 */

import type { AgentApp, ModelClient, TraceSink } from '@migor/agentia';
import { billingAgent } from './billing.js';
import { reportAgent } from './report.js';

export interface AgentSkill {
  /** A2A agent-card 里的 skill id，同一 agent 内唯一 */
  id: string;
  name: string;
  description: string;
  tags?: string[];
  /** 示例输入，写进 card 供调用方参考 */
  examples?: string[];
}

export interface BuildContext {
  /** 假模型（零 key 验证用）；给了就覆盖真实 client */
  client?: ModelClient;
  sinks?: TraceSink[];
  maxCostUsd?: number;
  maxTotalTokens?: number;
  /**
   * 覆盖内联 system（来自 `agents[].prompt` 指向的文件）。
   *
   * 用「覆盖」而不是「取代」：没有 `prompt` 配置的部署行为逐字节不变，
   * 而那份内联文案仍然是**文档与兜底** —— 它是「这个 agent 该干什么」的最后一份说明。
   */
  system?: string;
}

export interface AgentDefinition {
  id: string;
  name: string;
  /** 一句话能力描述 —— 会进 agent-card，也是意图层选人的依据 */
  description: string;
  skills: AgentSkill[];
  /** 缺省模型名；`service.json` 的 `agents[].model` 可覆盖 */
  defaultModel?: string;
  build(ctx: BuildContext): AgentApp;
}

export const AGENTS: Record<string, AgentDefinition> = {
  [reportAgent.id]: reportAgent,
  [billingAgent.id]: billingAgent,
};

export function getAgentDefinition(id: string): AgentDefinition | undefined {
  return AGENTS[id];
}

export function listAgentIds(): string[] {
  return Object.keys(AGENTS);
}
