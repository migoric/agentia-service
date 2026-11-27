/**
 * 租户 / 身份 / 配额注入 —— 引擎原生路由（`/run` `/tasks`）的可信通道。
 *
 * 引擎把「客户端能设什么」收得很窄（`CLIENT_RUN_OPTION_KEYS` 只有
 * `traceContext` / `maxCostUsd` / `maxTotalTokens`），身份**只能**从这里进。
 * 这是好事：`POST /tasks` 的 body 里永远没有 `tenant`，也就没有「自填别人租户」的洞。
 *
 * 三条口径照引擎的约定：
 * - `blackboard` **整体替换**（客户端本来就设不了它）；
 * - `labels` **按键盘合并**，服务端键胜出；
 * - 预算与客户端值取**更严者** —— 上限不能由叫价方抬高。
 *
 * 注意 `labels` 只进 trace、不进 `/metrics`：按 tenant 打指标会让时间序列基数爆炸。
 */

import type { IncomingMessage } from 'node:http';
import type { TaskControlAction } from '@migor/agentia';
import { HttpException } from '@migor/agentia';
import type { Principal } from '../auth/principal.js';
import { principalCanAccess } from '../auth/principal.js';

export interface TenantContext {
  /** 引擎原生路由绑的 agent（`serve` 一个 handler 只能一个 app） */
  defaultAgentId: string;
  defaultPromptVersion: string;
  /** 租户级预算上限（缺省值；`service.json` 的 agent 项可再压） */
  quota?: { maxCostUsd?: number; maxTotalTokens?: number };
}

function stricter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function makeResolveRunOptions(ctx: TenantContext) {
  return async (_req: IncomingMessage, info: { route: 'run' | 'tasks'; principal: unknown }) => {
    const principal = info.principal as Principal | undefined;
    if (!principal) {
      // 没有身份就没有租户 —— 不该发生（authenticate 一定先跑），但别静默继续
      throw new HttpException(401, { error: '缺少身份' });
    }
    if (!principalCanAccess(principal, ctx.defaultAgentId)) {
      throw new HttpException(403, { error: `该凭据无权访问 agent "${ctx.defaultAgentId}"` });
    }
    return {
      blackboard: { principal },
      labels: {
        tenant: principal.tenant,
        agent: ctx.defaultAgentId,
        promptVersion: ctx.defaultPromptVersion,
        via: principal.via,
      },
      ...(ctx.quota?.maxCostUsd !== undefined ? { maxCostUsd: ctx.quota.maxCostUsd } : {}),
      ...(ctx.quota?.maxTotalTokens !== undefined
        ? { maxTotalTokens: ctx.quota.maxTotalTokens }
        : {}),
    };
  };
}

/**
 * 对象级授权：这个 task 归不归这个租户。
 *
 * 判据是 `TaskRecord.spec.options.blackboard.principal.tenant` —— 建单时写进去的那个，
 * 不是请求里带来的（后者可以伪造）。读不到就拒：**默认拒绝**，不是默认放行。
 */
export function makeAuthorizeTask() {
  return async (
    _req: IncomingMessage,
    info: {
      action: TaskControlAction;
      taskId: string;
      task: { spec?: unknown };
      principal: unknown;
    },
  ): Promise<boolean> => {
    const principal = info.principal as Principal | undefined;
    if (!principal) return false;
    const spec = info.task.spec as { options?: { blackboard?: unknown } } | undefined;
    const bb = spec?.options?.blackboard as { principal?: Principal } | undefined;
    const owner = bb?.principal;
    if (!owner) return false;
    return owner.tenant === principal.tenant;
  };
}

/** 审批人记谁：优先 principal.subject，退到 tenant */
export function makeApprovalActor() {
  return (_req: IncomingMessage, principal: unknown): string | undefined => {
    const p = principal as Principal | undefined;
    return p ? `${p.via}:${p.subject}` : undefined;
  };
}

/** 给链路加一处「预算取更严者」的自检（测试与 ops 都用得上） */
export function stricterBudget(
  tenant: { maxCostUsd?: number; maxTotalTokens?: number } | undefined,
  agent: { maxCostUsd?: number; maxTotalTokens?: number } | undefined,
): { maxCostUsd?: number; maxTotalTokens?: number } {
  return {
    ...(stricter(tenant?.maxCostUsd, agent?.maxCostUsd) !== undefined
      ? { maxCostUsd: stricter(tenant?.maxCostUsd, agent?.maxCostUsd) }
      : {}),
    ...(stricter(tenant?.maxTotalTokens, agent?.maxTotalTokens) !== undefined
      ? { maxTotalTokens: stricter(tenant?.maxTotalTokens, agent?.maxTotalTokens) }
      : {}),
  };
}
