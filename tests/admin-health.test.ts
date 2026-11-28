/**
 * 管理面：`/admin/health` 给出**每个** agent 的在飞 / 挂起读数。
 *
 * 之前只有 `/healthz`，而它由引擎 handler 提供、只报默认 agent —— HITL 是这服务的
 * 主打场景，「谁在等我批」在运维面里看不到，只能翻库。
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Started, startService, TEST_API_KEY } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService({
    config: (c) => {
      c.auth = {
        mode: 'apikey',
        apiKeys: [
          { key: TEST_API_KEY, tenant: 'acme', roles: ['admin'] },
          // 没有 admin 角色的普通 key
          { key: 'billing-only-key-123', tenant: 'beta', agentIds: ['billing'] },
        ],
      };
    },
  });
});

after(async () => {
  await svc.close();
});

test('admin 能看到每个 agent 的在飞/挂起读数', async () => {
  const res = await fetch(`${svc.base}/admin/health`, {
    headers: { authorization: `Bearer ${TEST_API_KEY}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    draining: boolean;
    syncInFlight: number;
    agents: Array<{
      id: string;
      default: boolean;
      inFlight: number;
      suspended: { approval: number; timer: number; nextWakeAt: number | null };
    }>;
  };
  assert.equal(body.draining, false);
  assert.equal(body.syncInFlight, 0);
  const ids = body.agents.map((a) => a.id).sort();
  assert.deepEqual(ids, ['billing', 'report']);
  const report = body.agents.find((a) => a.id === 'report');
  assert.equal(report?.default, true);
  assert.equal(report?.inFlight, 0);
  assert.deepEqual(report?.suspended, { approval: 0, timer: 0, nextWakeAt: null });
});

test('非 admin 角色回 403（管理面不是鉴权后门）', async () => {
  const res = await fetch(`${svc.base}/admin/health`, {
    headers: { authorization: 'Bearer billing-only-key-123' },
  });
  assert.equal(res.status, 403);
});
