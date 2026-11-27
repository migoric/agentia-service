/**
 * 判据 11：SIGTERM 要 drain，不能把在飞任务掐掉。
 *
 * 这条只能起真进程测 —— 进程内测不到「信号处理 → 摘流量 → 排空 → 退出码」这条链。
 * 起的是 `src/main.ts`（与生产同一个入口，装配逻辑在 assemble.ts 里共用）。
 *
 * 断言四件事（缺一条这个测试就没意义）：
 * 1. 收到信号后 `/readyz` **立刻** 503（摘流量靠它，不靠连接被重置）；
 * 2. `/healthz` 仍然是 200（活着 ≠ 能接单，两只探针语义不同）；
 * 3. 在飞的那条 run **跑到完**（拿得到 200 + succeeded），不是被掐断；
 * 4. 进程退出码 0，且日志里有「引擎已排空」。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/** 让内核给一个空闲端口（先占再放，避免「选了一个已被用的」） */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close();
        reject(new Error('拿不到空闲端口'));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`等 ${label} 超时（${timeoutMs}ms）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('SIGTERM：先摘流量，再等在飞任务落地，最后 exit 0', async () => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'agentia-shutdown-'));
  const configPath = join(dir, 'service.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      server: { port, host: '127.0.0.1', maxBodyBytes: 2097152 },
      auth: { mode: 'none' },
      store: { dsn: 'memory' },
      agents: [{ id: 'report', default: true }, { id: 'billing' }],
      intent: { enabled: true, dispatchTimeoutMs: 6000 },
    }),
  );

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/main.ts', '--config', configPath],
    {
      cwd: new URL('..', import.meta.url).pathname,
      env: {
        ...process.env,
        AGENTIA_MOCK: '1',
        // 摘流量窗口缩短，否则这条测试要干等 3 秒
        SHUTDOWN_GRACE_MS: '200',
        DRAIN_TIMEOUT_MS: '8000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let out = '';
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString();
  });
  child.stderr.on('data', (d: Buffer) => {
    out += d.toString();
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(
      async () => {
        try {
          return (await fetch(`${base}/healthz`)).ok;
        } catch {
          return false;
        }
      },
      30_000,
      '服务启动',
    );

    // 在飞任务：假模型对含「慢」的文本会睡 3s
    const inFlight = fetch(`${base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '慢 这条要跑完' }),
      signal: AbortSignal.timeout(30_000),
    });

    // 等它真的进到 run 里（否则信号可能先于请求到达，测的就不是 drain）
    await waitFor(
      async () => {
        const h = (await (await fetch(`${base}/healthz`)).json()) as { inFlight?: number };
        return (h.inFlight ?? 0) > 0;
      },
      5_000,
      '任务进入在飞',
    );

    child.kill('SIGTERM');

    // ① 摘流量要快（就在窗口之后）
    await waitFor(
      async () => {
        try {
          return (await fetch(`${base}/readyz`)).status === 503;
        } catch {
          return false; // 端口已经关了也算「不再接单」
        }
      },
      3_000,
      'readyz 变 503',
    );

    // ② 活着 ≠ 能接单
    const health = await fetch(`${base}/healthz`).catch(() => undefined);
    if (health) assert.equal(health.status, 200, 'healthz 在 draining 时仍应 200');

    // ③ 在飞的 run 要跑到完
    const res = await inFlight;
    assert.equal(res.status, 200, '在飞请求不该被掐断');
    const body = (await res.json()) as { status?: string };
    assert.equal(body.status, 'succeeded');

    // ④ 退出码
    const code = await exited;
    assert.equal(code, 0, `应 exit 0，收到 ${String(code)}；日志尾部：\n${out.slice(-800)}`);
    assert.match(out, /引擎已排空/);
    assert.match(out, /received signal|收到信号/);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
