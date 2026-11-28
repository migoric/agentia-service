/**
 * 示例业务 agent：报告助手。
 *
 * 它存在有两个作用：① 让新仓开箱能跑；② 演示「一个 agent 长什么样」——
 * 一个 system 提示词 + 一到两个无副作用的工具。真实业务把工具换掉即可。
 */

import { createApp, Tool } from '@migor/agentia';
import type { AgentDefinition } from './manifest.js';

class ReportTools {
  @Tool({
    name: 'draft_report',
    description: '按主题生成一份报告大纲（三级标题 + 每节一句话要点）。只生成结构，不写正文。',
    schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '报告主题' },
        audience: { type: 'string', description: '读者，例如「管理层」「工程团队」' },
        sections: { type: 'number', description: '期望的章节数，缺省 4' },
      },
      required: ['topic'],
      additionalProperties: false,
    },
    strict: true,
  })
  draftReport(input: { topic: string; audience?: string; sections?: number }): string {
    const n = Math.min(Math.max(input.sections ?? 4, 2), 8);
    const audience = input.audience ?? '通用读者';
    const outline = Array.from({ length: n }, (_, i) => ({
      heading: `第 ${i + 1} 节：${['背景与目标', '现状与数据', '关键问题', '方案与取舍', '落地计划', '风险', '成本', '结论'][i] ?? `要点 ${i + 1}`}`,
      point: `面向${audience}，用一句话说清这一节要回答什么。`,
    }));
    return JSON.stringify({ topic: input.topic, audience, outline }, null, 2);
  }
}

export const reportAgent: AgentDefinition = {
  id: 'report',
  name: '报告助手',
  description: '起草报告结构、整理要点、把零散材料组织成可读的章节',
  defaultModel: 'claude-sonnet-4-5',
  skills: [
    {
      id: 'draft-outline',
      name: '起草大纲',
      description: '给一个主题，产出可编辑的报告大纲（章节 + 每节要点）',
      tags: ['writing', 'structure'],
      examples: ['帮我给「Q4 成本复盘」列一个面向管理层的五节大纲'],
    },
  ],
  build(ctx) {
    return createApp({
      name: 'report',
      providers: [{ provide: 'report-tools', useClass: ReportTools }],
      system:
        // 提示词文件优先（`agents[].prompt`）；没有就用手写默认
        ctx.system ??
        '你是报告助手。用户要写报告、列大纲、整理材料结构时，用 draft_report 生成结构，' +
          '再基于它写正文。不要凭空编造数据；缺数据就明说缺什么。',
      ...(ctx.sinks ? { sinks: ctx.sinks } : {}),
      ...(ctx.maxCostUsd !== undefined ? { maxCostUsd: ctx.maxCostUsd } : {}),
      ...(ctx.maxTotalTokens !== undefined ? { maxTotalTokens: ctx.maxTotalTokens } : {}),
      maxIterations: 8,
    });
  },
};
