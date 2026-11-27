/**
 * JSON-RPC 2.0 的最小子集 + A2A 的错误码。
 *
 * 只做 A2A 用得到的部分：单请求、单响应。批量请求（数组）**不支持** ——
 * A2A 规范不要求它，而支持它意味着每条 method 都要考虑「部分成功」，没有收益。
 *
 * 错误码数值来自 A2A 规范（-32001 起是协议级业务错误，不是 JSON-RPC 基础错误）。
 * 客户端靠这些数区分「任务不存在」与「参数写错了」，所以不能自创。
 */

export const RpcErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** A2A：没有这个任务 */
  TASK_NOT_FOUND: -32001,
  /** A2A：任务已终态，取消不了 */
  TASK_NOT_CANCELABLE: -32002,
  /** A2A：不支持该操作（例如 pushNotification） */
  UNSUPPORTED_OPERATION: -32004,
  /** A2A：内容类型不支持（v1 只受理 text part） */
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
} as const;

export class RpcError extends Error {
  override readonly name = 'RpcError';
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface RpcRequest {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: unknown;
}

export type RpcId = string | number | null;

export function parseRpcRequest(body: unknown): RpcRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RpcError(
      RpcErrorCode.INVALID_REQUEST,
      '请求体必须是单个 JSON-RPC 对象（不支持批量）',
    );
  }
  const o = body as Record<string, unknown>;
  if (o.jsonrpc !== '2.0') {
    throw new RpcError(RpcErrorCode.INVALID_REQUEST, 'jsonrpc 必须是 "2.0"');
  }
  if (typeof o.method !== 'string' || o.method.length === 0) {
    throw new RpcError(RpcErrorCode.INVALID_REQUEST, 'method 必须是非空字符串');
  }
  const id = o.id;
  if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') {
    throw new RpcError(RpcErrorCode.INVALID_REQUEST, 'id 必须是字符串、数字或 null');
  }
  return {
    jsonrpc: '2.0',
    id: (id ?? null) as RpcId,
    method: o.method,
    ...(o.params !== undefined ? { params: o.params } : {}),
  };
}

export function rpcOk(id: RpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

export function rpcErr(
  id: RpcId,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

/** 把任意异常转成 JSON-RPC 错误（未知异常按内部错误，不吐栈） */
export function toRpcError(err: unknown): { code: number; message: string; data?: unknown } {
  if (err instanceof RpcError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.data !== undefined ? { data: err.data } : {}),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: RpcErrorCode.INTERNAL_ERROR, message };
}

export function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, `${what} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

export function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError(RpcErrorCode.INVALID_PARAMS, `${what} 必须是非空字符串`);
  }
  return value;
}
