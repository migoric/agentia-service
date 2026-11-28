/**
 * P0-1：重启收敛 —— `resumePending()` 必须**有人调**。
 *
 * 这个文件钉两件事：
 * 1. 启动时会把 store 里属于「已死进程」的 `running` 记录认领并续跑；
 * 2. `AGENTIA_RESUME_SCAN_MS` 打开后，周期扫描还会再捡（不等下一次重启）。
 *
 * 为什么用注入 stores：CI 没有 PG，而「重启后任务卡住」正是 `dsn=memory` 时测不出来的
 * 那类行为（内存模式本来就不能跨重启）。注入 InMemoryTaskStore 后可以手工造一条
 * 「上一个进程留下的」记录，再走真实的 `assembleService`。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { TaskRecord } from '@migor/agentia';
import { InMemoryTaskStore } from '@migor/agentia';
import { assembleService } from '../src/assemble.js';
import { MemoryIntentSessionStore } from '../src/intent/session.js';
import { MemorySessionStore } from '../src/store/index.js';
import { baseConfig } from './helpers.js';

function storesWith(records: TaskRecord[]) {
  const taskStore = new InMemoryTaskStore();
  for (const rec of records) taskStore.save(rec);
  const sessionStore = new MemorySessionStore();
  const intentStore = new MemoryIntentSessionStore();
  return {
    taskStore,
    sessionStore,
    intentStore,
    durable: false,
    async ping() {},
    pruneIntent: (ms: number) => intentStore.prune(ms),
    async pruneSessions() {
      return 0;
    },
    async close() {},
  };
}

/** 上一个进程留下的、认领者已死的记录（`ownerId` 指向别的主机） */
function orphan(taskId: string, prompt: string): TaskRecord {
  return {
    taskId,
    status: 'running',
    createdAt: Date.now() - 5_000,
    ownerId: 'p999999@some-other-host-deadbeef',
    spec: { messages: [{ role: 'user', content: prompt }] },
  };
}

async function waitSettled(
  poll: () => Promise<TaskRecord | undefined> | TaskRecord | undefined,
  timeoutMs: number,
): Promise<TaskRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rec = await poll();
    if (
      rec &&
      (rec.status === 'succeeded' || rec.status === 'failed' || rec.status === 'cancelled')
    ) {
      return rec;
    }
    if (Date.now() > deadline)
      throw new Error(`等任务收口超时（${timeoutMs}ms），最后状态 ${rec?.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const saved = process.env.AGENTIA_RESUME_SCAN_MS;
after(() => {
  if (saved === undefined) delete process.env.AGENTIA_RESUME_SCAN_MS;
  else process.env.AGENTIA_RESUME_SCAN_MS = saved;
});

test('启动时认领上一个进程留下的 running 记录并续跑', async () => {
  delete process.env.AGENTIA_RESUME_SCAN_MS;
  const stores = storesWith([orphan('orphan-startup', '帮我看看这张发票')]);
  const svc = await assembleService({ config: baseConfig(8080), mock: true, stores });
  try {
    const entry = svc.ctx.registry.get('report');
    assert.ok(entry, 'report 应已注册');
    const rec = await waitSettled(() => entry.runner.poll('orphan-startup'), 5_000);
    assert.equal(
      rec.status,
      'succeeded',
      `续跑应成功，实际 ${rec.status} ${rec.error?.message ?? ''}`,
    );
    // 认领后 ownerId 应换成本进程（"p<pid>@<host>-<hex>"），不再是他进程的 id
    assert.notEqual(rec.ownerId, 'p999999@some-other-host-deadbeef');
  } finally {
    await svc.close();
  }
});

test('周期扫描：装配之后再落一条孤儿记录，也会在下一拍被捡起来', async () => {
  process.env.AGENTIA_RESUME_SCAN_MS = '40';
  const stores = storesWith([]);
  const svc = await assembleService({ config: baseConfig(8080), mock: true, stores });
  try {
    const entry = svc.ctx.registry.get('report');
    assert.ok(entry);
    // 模拟「本进程活着时，另一个进程崩了」——它的记录出现在共享 store 里
    await stores.taskStore.save(orphan('orphan-late', '帮我看看这张发票'));
    const rec = await waitSettled(() => entry.runner.poll('orphan-late'), 5_000);
    assert.equal(rec.status, 'succeeded');
  } finally {
    await svc.close();
  }
});
