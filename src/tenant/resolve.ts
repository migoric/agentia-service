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
import type { ServiceConfig } from '../config.js';

export interface TenantQuota {
  maxCostUsd?: number;
  maxTotalTokens?: number;
}

export interface TenantContext {
  /** 引擎原生路由绑的 agent（`serve` 一个 handler 只能一个 app） */
  defaultAgentId: string;
  defaultPromptVersion: string;
  /** 租户级预算上限（缺省值；`service.json` 的 agent 项可再压） */
  quota?: TenantQuota;
  /** 按租户名覆盖配额（`limits.tenantQuotas`）。命中优先于 `quota` */
  tenantQuotas?: Readonly<Record<string, TenantQuota>>;
  /** 评测租户前缀（缺省 `eval-`）。命中它的租户走 `evalQuota` */
  evalTenantPrefix?: string;
  /** 评测租户的默认预算 —— 见 `EVAL_QUOTA` 的注释 */
  evalQuota?: TenantQuota;
}

/**
 * 评测租户的默认预算。
 *
 * 为什么评测要单独一档：评测是**批量的、可重跑的**，一次评测套几十条用例，
 * 跑飞了就是几十倍的账单；而它的产出不进线上指标，出问题也没人第一时间发现。
 * 线上租户跑飞了有告警，评测租户跑飞了只有账单。
 *
 * 0.5 美元 / 200k token 是「够跑几十条用例、但烧不了多少」的量级；要跑大规模
 * 评测就显式配 `limits.tenantQuotas`，让"这条评测被允许花多少"变成一份可 review 的配置。
 */
const EVAL_QUOTA: TenantQuota = { maxCostUsd: 0.5, maxTotalTokens: 200_000 };

function stricter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/**
 * 这个租户能用多少预算。三条来源按优先级：显式按租户配 > 评测租户默认 > 全局缺省。
 *
 * 取**更严者**是刻意的（与 `stricter` 同一口径）：配额是多处配的，任何一处配小了
 * 都该生效 —— 否则「评测库的配额」会被一条更宽松的全局配置悄悄盖掉。
 *
 * **这是配额解析的唯一入口。** 四个业务入口（引擎原生 `/run` `/tasks`、A2A 直连、
 * 意图层派发、OpenAI 兼容）都必须走它：分别实现就会长出「这条路径忘了传预算」，
 * 而症状是「配置写着有顶、账单上没有顶」，没有任何报错。`tests/tenant-quota.test.ts`
 * 的端到端用例钉住的就是这条纪律。
 */
export interface QuotaSources {
  /** 全局缺省（`TenantContext.quota`；service 当前不配） */
  quota?: TenantQuota;
  /** 按租户名覆盖（`limits.tenantQuotas`） */
  tenantQuotas?: Readonly<Record<string, TenantQuota>>;
  /** 评测租户前缀（缺省 `eval-`） */
  evalTenantPrefix?: string;
  /** 评测租户的默认预算（缺省 `EVAL_QUOTA`） */
  evalQuota?: TenantQuota;
}

export function resolveQuota(src: QuotaSources, tenant: string): TenantQuota | undefined {
  const explicit = src.tenantQuotas?.[tenant];
  const prefix = src.evalTenantPrefix ?? 'eval-';
  const isEval = tenant.startsWith(prefix);
  const fallback = isEval ? (src.evalQuota ?? EVAL_QUOTA) : src.quota;
  if (explicit === undefined) return fallback;
  if (fallback === undefined) return explicit;
  return {
    ...(stricter(explicit.maxCostUsd, fallback.maxCostUsd) !== undefined
      ? { maxCostUsd: stricter(explicit.maxCostUsd, fallback.maxCostUsd) }
      : {}),
    ...(stricter(explicit.maxTotalTokens, fallback.maxTotalTokens) !== undefined
      ? { maxTotalTokens: stricter(explicit.maxTotalTokens, fallback.maxTotalTokens) }
      : {}),
  };
}

/** 从服务配置解析某个租户的配额（A2A / OpenAI / dispatch 用的就是这个）。 */
export function quotaFromConfig(config: ServiceConfig, tenant: string): TenantQuota | undefined {
  return resolveQuota(
    {
      ...(config.limits?.tenantQuotas !== undefined
        ? { tenantQuotas: config.limits.tenantQuotas }
        : {}),
      ...(config.limits?.evalTenantPrefix !== undefined
        ? { evalTenantPrefix: config.limits.evalTenantPrefix }
        : {}),
    },
    tenant,
  );
}

/** 把配额展开成 run options 的预算键（不传 = 不设上限，与引擎口径一致） */
export function quotaOptions(quota: TenantQuota | undefined): {
  maxCostUsd?: number;
  maxTotalTokens?: number;
} {
  if (quota === undefined) return {};
  return {
    ...(quota.maxCostUsd !== undefined ? { maxCostUsd: quota.maxCostUsd } : {}),
    ...(quota.maxTotalTokens !== undefined ? { maxTotalTokens: quota.maxTotalTokens } : {}),
  };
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
    const quota = resolveQuota(ctx, principal.tenant);
    return {
      blackboard: { principal },
      labels: {
        tenant: principal.tenant,
        agent: ctx.defaultAgentId,
        promptVersion: ctx.defaultPromptVersion,
        via: principal.via,
      },
      ...quotaOptions(quota),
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
