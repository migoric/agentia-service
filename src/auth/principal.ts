/**
 * 身份的**唯一形状**。
 *
 * `authenticate` 返回它，`resolveRunOptions` / `authorizeTask` 消费它。
 * 三档鉴权（api key / JWT / 无）最后都归一到这里 —— 下游代码不该知道用的是哪档。
 */

export interface Principal {
  /** 谁：用户 sub 或服务名 */
  subject: string;
  /** 租户（配额与 trace 标签的记账单位） */
  tenant: string;
  /** 能访问哪些 agent；`undefined` = 全部（受租户配额约束） */
  agentIds?: string[];
  roles: string[];
  /** 怎么证明的 —— 只进日志与 trace，不参与授权判断 */
  via: 'apikey' | 'jwt' | 'none';
}

export function principalCanAccess(principal: Principal, agentId: string): boolean {
  if (principal.agentIds === undefined) return true;
  return principal.agentIds.includes(agentId);
}

/** 匿名 principal（`auth.mode=none` 时用）；租户固定成 `local`，免得下游到处判空 */
export const ANONYMOUS: Principal = {
  subject: 'anonymous',
  tenant: 'local',
  roles: ['admin'],
  via: 'none',
};
