/**
 * 保留期巡检：`prune()` 有实现、没人调 —— 现在由装配层按 env 周期调。
 *
 * 之前 `intent_session` / `task_context` / 会话历史只增不减：`prune()` 两套实现都在，
 * 全仓没有一处调用者。跑几个月后意向绑定与历史会话会把库撑大，而没有任何报错。
 *
 * 这里用注入的 stores + 极短巡检间隔（`AGENTIA_RETENTION_SWEEP_MS=50`）验证：
 * 巡检真的被触发、过期的绑定被删、新鲜的留着、会话清理也被调用。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { InMemoryTaskStore } from '@migor/agentia';
import { assembleService } from '../src/assemble.js';
import { MemoryIntentSessionStore } from '../src/intent/session.js';
import { MemorySessionStore } from '../src/store/index.js';
import { baseConfig } from './helpers.js';

const savedDays = process.env.AGENTIA_RETENTION_DAYS;
const savedSweep = process.env.AGENTIA_RETENTION_SWEEP_MS;
after(() => {
  if (savedDays === undefined) delete process.env.AGENTIA_RETENTION_DAYS;
  else process.env.AGENTIA_RETENTION_DAYS = savedDays;
  if (savedSweep === undefined) delete process.env.AGENTIA_RETENTION_SWEEP_MS;
  else process.env.AGENTIA_RETENTION_SWEEP_MS = savedSweep;
});

test('开启保留期后：过期绑定被清、新鲜绑定保留、会话清理被调用', async () => {
  process.env.AGENTIA_RETENTION_DAYS = '1';
  process.env.AGENTIA_RETENTION_SWEEP_MS = '50';

  const intentStore = new MemoryIntentSessionStore();
  const day = 24 * 60 * 60_000;
  await intentStore.put({
    contextId: 'ctx-old',
    agentId: 'report',
    subSessionId: 'ctx-old#report',
    turnSeq: 1,
    updatedAt: Date.now() - 2 * day,
  });
  await intentStore.put({
    contextId: 'ctx-fresh',
    agentId: 'report',
    subSessionId: 'ctx-fresh#report',
    turnSeq: 1,
    updatedAt: Date.now(),
  });

  let sessionPrunes = 0;
  const stores = {
    taskStore: new InMemoryTaskStore(),
    sessionStore: new MemorySessionStore(),
    intentStore,
    durable: false,
    async ping() {},
    pruneIntent: (ms: number) => intentStore.prune(ms),
    async pruneSessions() {
      sessionPrunes += 1;
      return 0;
    },
    async close() {},
  };

  const svc = await assembleService({ config: baseConfig(8080), mock: true, stores });
  try {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const stale = await intentStore.get('ctx-old');
      if (stale === undefined && sessionPrunes > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(await intentStore.get('ctx-old'), undefined, '过期绑定应被删');
    assert.ok(await intentStore.get('ctx-fresh'), '新鲜绑定不能误删');
    assert.ok(sessionPrunes > 0, '会话清理应被周期调用');
  } finally {
    await svc.close();
  }
});

test('不配 AGENTIA_RETENTION_DAYS 时什么都不删（缺省关闭，不擅自删数据）', async () => {
  delete process.env.AGENTIA_RETENTION_DAYS;
  delete process.env.AGENTIA_RETENTION_SWEEP_MS;

  const intentStore = new MemoryIntentSessionStore();
  await intentStore.put({
    contextId: 'ctx-keep',
    agentId: 'report',
    subSessionId: 'ctx-keep#report',
    turnSeq: 1,
    updatedAt: Date.now() - 30 * 24 * 60 * 60_000,
  });
  const stores = {
    taskStore: new InMemoryTaskStore(),
    sessionStore: new MemorySessionStore(),
    intentStore,
    durable: false,
    async ping() {},
    pruneIntent: (ms: number) => intentStore.prune(ms),
    async pruneSessions() {
      return 0;
    },
    async close() {},
  };

  const svc = await assembleService({ config: baseConfig(8080), mock: true, stores });
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(await intentStore.get('ctx-keep'), '缺省不清理');
  } finally {
    await svc.close();
  }
});
