/**
 * 示例业务 agent：账单助手。
 *
 * 它比 report 多一样东西：`issue_refund` 带 `approval: 'required'` ——
 * 调用它会挂起等人批，正是这条路径让 A2A 的 `input-required` 状态可以真验证
 * （挂起 → card 侧看到 input-required → 批准 → 恢复 → completed）。
 *
 * 没有带审批的写工具，`input-required` 那条分支永远测不到，因为没有任何东西会挂起。
 */

import { createApp, Tool } from '@migor/agentia';
import type { AgentDefinition } from './manifest.js';

interface Invoice {
  id: string;
  tenant: string;
  amount: number;
  currency: string;
  status: 'open' | 'paid' | 'refunded';
  issuedAt: string;
}

const INVOICES: Invoice[] = [
  {
    id: 'INV-1001',
    tenant: 'acme',
    amount: 12800,
    currency: 'CNY',
    status: 'open',
    issuedAt: '2026-11-01',
  },
  {
    id: 'INV-1002',
    tenant: 'acme',
    amount: 3200,
    currency: 'CNY',
    status: 'paid',
    issuedAt: '2026-10-01',
  },
  {
    id: 'INV-2001',
    tenant: 'globex',
    amount: 990,
    currency: 'USD',
    status: 'open',
    issuedAt: '2026-11-12',
  },
];

class BillingTools {
  @Tool({
    name: 'lookup_invoice',
    description: '按发票号查询金额与状态（只读）。用户问「这张单多少钱」「付了没」时用它。',
    schema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: '发票号，形如 INV-1001' },
      },
      required: ['invoiceId'],
      additionalProperties: false,
    },
    strict: true,
  })
  lookupInvoice(input: { invoiceId: string }): string {
    const found = INVOICES.find((i) => i.id === input.invoiceId.trim().toUpperCase());
    if (!found) return `没有找到发票 ${input.invoiceId}（请确认票号）`;
    return JSON.stringify(found);
  }

  @Tool({
    name: 'issue_refund',
    description:
      '对一张未结发票发起退款。**不可逆**（会真的动账），因此每次调用都要人工审批。' +
      '用户明确要求退款、且已经确认过发票号与金额时才用它。',
    schema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: '要退的发票号' },
        amount: { type: 'number', description: '退款金额（不超过发票金额）' },
        reason: { type: 'string', description: '退款原因，会写进审批单' },
      },
      required: ['invoiceId', 'amount', 'reason'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  issueRefund(input: { invoiceId: string; amount: number; reason: string }): string {
    const target = INVOICES.find((i) => i.id === input.invoiceId.trim().toUpperCase());
    if (!target) return `没有找到发票 ${input.invoiceId}，未退款`;
    if (target.status === 'refunded') return `发票 ${target.id} 已经退过款了`;
    if (input.amount <= 0 || input.amount > target.amount) {
      return `退款金额不合法：要退 ${input.amount}，发票金额 ${target.amount}`;
    }
    target.status = 'refunded';
    return JSON.stringify({ ok: true, invoiceId: target.id, refunded: input.amount });
  }
}

export const billingAgent: AgentDefinition = {
  id: 'billing',
  name: '账单助手',
  description: '查发票金额与状态、发起退款（退款需人工审批）',
  defaultModel: 'claude-sonnet-4-5',
  skills: [
    {
      id: 'lookup-invoice',
      name: '查发票',
      description: '按票号查金额、币种、状态与开票日期',
      tags: ['read'],
      examples: ['INV-1001 多少钱？付了没？'],
    },
    {
      id: 'issue-refund',
      name: '发起退款',
      description: '对未结发票退款；不可逆，走人工审批',
      tags: ['write', 'approval-required'],
      examples: ['把 INV-1001 全额退给我，客户取消订单了'],
    },
  ],
  build(ctx) {
    return createApp({
      name: 'billing',
      providers: [{ provide: 'billing-tools', useClass: BillingTools }],
      system:
        // 提示词文件优先（`agents[].prompt`）；没有就用手写默认
        ctx.system ??
        '你是账单助手。查票用 lookup_invoice；用户要求退款且票号金额都确认过时用 issue_refund。' +
          '退款是不可逆动作，调用前必须复述一遍「退哪张、退多少、为什么」。',
      ...(ctx.sinks ? { sinks: ctx.sinks } : {}),
      ...(ctx.maxCostUsd !== undefined ? { maxCostUsd: ctx.maxCostUsd } : {}),
      ...(ctx.maxTotalTokens !== undefined ? { maxTotalTokens: ctx.maxTotalTokens } : {}),
      maxIterations: 8,
    });
  },
};
