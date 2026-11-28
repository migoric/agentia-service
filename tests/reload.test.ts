/**
 * 提示词外置 + 原子重载。
 *
 * 四条主线，每条都对应一个「看起来成功但其实是错的」形状：
 * ① 文件生效且能问出「跑的是哪一版」（否则排查只能进容器 cat，而容器里可能是宿主那份）；
 * ② 重载必须换掉 app 与引擎 handler（提示词在 `createApp` 时烘焙，只换 registry 不换
 *    handler ⇒ `/v1/run` 还是旧话术，同一个服务两套行为）；
 * ③ 重载失败必须**什么都不改**（先建后换），否则会留下一个既不是旧版也不是新版的中间态；
 * ④ 重载前提交的任务重载后仍查得到（`poll` 读共享 store，不能因为换了 runner 就「丢了」）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig, type ServiceConfig } from '../src/config.js';
import { rpc, startService, stateOf, TEST_API_KEY, textParams } from './helpers.js';

const DIR_AGENT = '/agents/report/a2a';

/** 造一个带 prompts/report.md 的工程目录，返回目录与文件路径 */
function promptProject(body = '你是报告助手（第一版）。'): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'svc-prompts-'));
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  const file = join(dir, 'prompts', 'report.md');
  writeFileSync(file, `---\nname: report\n---\n${body}\n`);
  return { dir, file };
}

/** 把 prompts 目录接进配置（root 决定相对路径的解析基准） */
function usePrompts(dir: string): (c: ServiceConfig) => void {
  return (c) => {
    c.root = dir;
    c.promptsDir = 'prompts';
    const report = c.agents.find((a) => a.id === 'report');
    assert.ok(report !== undefined, '夹具里应有 report');
    report.prompt = 'report.md';
  };
}

describe('提示词外置', () => {
  it('启动即从文件读；/admin/prompts 说清来源与版本', async () => {
    const { dir } = promptProject();
    const s = await startService({ config: usePrompts(dir) });
    try {
      const res = await fetch(`${s.base}/admin/prompts`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        promptsDir: string | null;
        agents: Array<{
          agent: string;
          prompt: { source?: string; digest?: string; declaredName?: string; bytes?: number };
        }>;
      };
      assert.equal(body.promptsDir, 'prompts');
      const report = body.agents.find((a) => a.agent === 'report');
      assert.ok(report?.prompt.digest !== undefined, 'report 应有一份文件提示词');
      assert.equal(report.prompt.digest.length, 12);
      assert.ok(report.prompt.source?.endsWith(join('prompts', 'report.md')));
      assert.equal(report.prompt.declaredName, 'report');
      assert.ok((report.prompt.bytes ?? 0) > 0);

      // 没配 prompt 的 agent 如实说「来源缺席」，而不是编一个路径
      const billing = body.agents.find((a) => a.agent === 'billing');
      assert.equal(billing?.prompt.source, undefined);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('陌生键要报错（`promts` 被静默忽略 = 人以为生效了）', () => {
    // 必须走 parseConfig：`startService` 是先 parse 再交给 `config` 回调改对象的，
    // 在那里加属性**永远不会**被校验（第一版就是这么写的，结果测试自己挂住了）
    const bad = {
      server: { port: 8080, host: '127.0.0.1' },
      auth: { mode: 'none' },
      store: { dsn: 'memory' },
      agents: [{ id: 'report', default: true, promts: 'report.md' }],
    };
    assert.throws(() => parseConfig(bad), /不认识 "promts"/);
  });
});

describe('重载', () => {
  it('换 digest、换 app、换引擎 handler（只换 registry 会让 /v1/run 留在旧话术）', async () => {
    const { dir, file } = promptProject('你是报告助手（第一版）。');
    const s = await startService({ config: usePrompts(dir) });
    try {
      const before = s.ctx.registry.defaultEntry();
      const handlerBefore = s.svc.engineHandler();

      writeFileSync(file, '---\nname: report\n---\n你是报告助手（第二版，加一句：先给结论）。\n');
      const res = await fetch(`${s.base}/admin/reload`, { method: 'POST' });
      const body = (await res.json()) as {
        ok: boolean;
        changed: Array<{ agent: string; before?: string; after?: string }>;
        unchanged: string[];
      };
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.deepEqual(
        body.changed.map((c) => c.agent),
        ['report'],
        '只有 report 的文件变了',
      );
      assert.notEqual(body.changed[0]?.before, body.changed[0]?.after);

      const after = s.ctx.registry.defaultEntry();
      assert.notEqual(after.prompt.digest, before.prompt.digest);
      assert.notEqual(after.app, before.app, '提示词在 createApp 时烘焙 ⇒ 必须重建 app');
      assert.notEqual(s.svc.engineHandler(), handlerBefore, '引擎 handler 必须跟着换');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('重载失败什么都不改（先建新表再整体换，不留中间态）', async () => {
    const { dir, file } = promptProject('你是报告助手（第一版）。');
    const s = await startService({ config: usePrompts(dir) });
    try {
      const digestBefore = s.ctx.registry.get('report')?.prompt.digest;
      const appBefore = s.ctx.registry.get('report')?.app;

      rmSync(file);
      const res = await fetch(`${s.base}/admin/reload`, { method: 'POST' });
      const body = (await res.json()) as { error: string; applied: boolean };
      assert.equal(res.status, 400, '文件没了是调用方的问题（400），不是服务坏了（500）');
      assert.equal(body.applied, false);
      assert.match(body.error, /不存在/);

      assert.equal(s.ctx.registry.get('report')?.prompt.digest, digestBefore, '旧版本必须还在');
      assert.equal(s.ctx.registry.get('report')?.app, appBefore, '表都不能换，更不用说换一半');

      // 而且服务照常能跑（不是「重载失败把服务带走了」）
      const sent = await rpc({
        base: s.base,
        path: DIR_AGENT,
        method: 'message/send',
        params: textParams('帮我出一份报表', { contextId: 'ctx-after-failed-reload' }),
      });
      assert.equal(stateOf(sent.result), 'completed');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('重载前提交的任务，重载后仍查得到（poll 读共享 store）', async () => {
    const { dir, file } = promptProject('你是报告助手（第一版）。');
    const s = await startService({ config: usePrompts(dir) });
    try {
      const sent = await rpc({
        base: s.base,
        path: DIR_AGENT,
        method: 'message/send',
        params: textParams('帮我出一份报表', { contextId: 'ctx-reload-old-task' }),
      });
      const id = String(sent.result?.id);
      assert.ok(id.length > 0);

      writeFileSync(file, '---\nname: report\n---\n你是报告助手（第二版）。\n');
      assert.equal((await fetch(`${s.base}/admin/reload`, { method: 'POST' })).status, 200);

      const got = await rpc({ base: s.base, path: DIR_AGENT, method: 'tasks/get', params: { id } });
      assert.equal(stateOf(got.result), 'completed', '换 runner 不该让旧任务消失');
      assert.equal((got.result as { contextId?: string }).contextId, 'ctx-reload-old-task');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没有 admin 角色一律 403（管理面不能是鉴权后门）', async () => {
    const { dir } = promptProject();
    const s = await startService({ apikey: true, config: usePrompts(dir) });
    try {
      // 默认 key 的角色是 member
      const res = await fetch(`${s.base}/admin/reload`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TEST_API_KEY}` },
      });
      assert.equal(res.status, 403);
      const got = await fetch(`${s.base}/admin/prompts`, {
        headers: { authorization: `Bearer ${TEST_API_KEY}` },
      });
      assert.equal(got.status, 403, '查看也要同一道门');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('admin 角色的 key 可以重载', async () => {
    const { dir, file } = promptProject('你是报告助手（第一版）。');
    const adminKey = 'admin-key-0123456789';
    const s = await startService({
      config: (c) => {
        usePrompts(dir)(c);
        c.auth = { mode: 'apikey', apiKeys: [{ key: adminKey, tenant: 'ops', roles: ['admin'] }] };
      },
    });
    try {
      writeFileSync(file, '---\nname: report\n---\n你是报告助手（第二版）。\n');
      const res = await fetch(`${s.base}/admin/reload`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminKey}` },
      });
      assert.equal(res.status, 200);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
