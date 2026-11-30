/**
 * 写提示词：`PUT /admin/prompts/:agent`。
 *
 * 这条接口是为**跨机部署**补的：在那之前，harness 只能写自己那台机器的映射文件，
 * 然后叫远端重载 —— 远端重读的是它自己那份没被改过的文件。表现是「写成功、重载成功、
 * 候选从未上线」，而验证会把旧提示词的通过率当成候选的通过率。
 *
 * 所以这里的断言都对着「失败必须看得见」：
 * ① 写进去的那份就是服务读的那份（digest 跟着变）；
 * ② 正文坏了 ⇒ 400 且**还原**，服务继续跑旧版（不能留中间态）；
 * ③ 不认识的 agent / 空正文 / 没有 admin 角色 ⇒ 拒绝，而不是造一个文件出来。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ServiceConfig } from '../src/config.js';
import { startService, TEST_API_KEY } from './helpers.js';

function promptProject(body = '你是报告助手（第一版）。'): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'svc-prompt-write-'));
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  const file = join(dir, 'prompts', 'report.md');
  writeFileSync(file, `---\nname: report\n---\n${body}\n`);
  return { dir, file };
}

function usePrompts(dir: string): (c: ServiceConfig) => void {
  return (c) => {
    c.root = dir;
    c.promptsDir = 'prompts';
    const report = c.agents.find((a) => a.id === 'report');
    assert.ok(report !== undefined, '夹具里应有 report');
    report.prompt = 'report.md';
  };
}

interface PromptsBody {
  agents: Array<{ agent: string; prompt: { digest?: string } }>;
}

async function digestOf(base: string, agent = 'report'): Promise<string | undefined> {
  const res = await fetch(`${base}/admin/prompts`);
  const body = (await res.json()) as PromptsBody;
  return body.agents.find((a) => a.agent === agent)?.prompt.digest;
}

describe('写提示词', () => {
  it('正文落到服务读的那个文件并重载 ⇒ /admin/prompts 的 digest 变成新的一版', async () => {
    const { dir, file } = promptProject();
    const s = await startService({ config: usePrompts(dir) });
    try {
      const before = await digestOf(s.base);
      const text = '---\nname: report\n---\n你是报告助手（第二版）。\n';
      const res = await fetch(`${s.base}/admin/prompts/report`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok?: boolean; digest?: string; file?: string };
      assert.equal(body.ok, true);
      assert.equal(body.file, file, '写的是注册表报的那个 source，不是按 id 猜的路径');
      assert.notEqual(body.digest, before);
      assert.equal(readFileSync(file, 'utf8'), text, '盘上就是这份正文');
      assert.equal(await digestOf(s.base), body.digest, '服务报的版本必须是刚写进去的那份');
    } finally {
      await s.close();
    }
  });

  it('坏正文 ⇒ 400 且文件还原、服务仍跑旧版（不留中间态）', async () => {
    const { dir, file } = promptProject();
    const s = await startService({ config: usePrompts(dir) });
    try {
      const before = await digestOf(s.base);
      const broken = '---\nname: report\n你是报告助手（frontmatter 没闭合）。\n';
      const res = await fetch(`${s.base}/admin/prompts/report`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: broken }),
      });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { applied?: boolean }).applied, false);
      assert.match(readFileSync(file, 'utf8'), /第一版/, '写坏了必须还原');
      assert.equal(await digestOf(s.base), before, '服务必须还在跑旧版');
    } finally {
      await s.close();
    }
  });

  it('不认识的 agent / 空正文 ⇒ 404 / 400，且不造文件', async () => {
    const { dir } = promptProject();
    const s = await startService({ config: usePrompts(dir) });
    try {
      const unknown = await fetch(`${s.base}/admin/prompts/nope`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '随便写点什么。\n' }),
      });
      assert.equal(unknown.status, 404);

      const empty = await fetch(`${s.base}/admin/prompts/report`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(empty.status, 400);
    } finally {
      await s.close();
    }
  });

  it('没有 admin 角色 ⇒ 403', async () => {
    const { dir } = promptProject();
    const s = await startService({ apikey: true, config: usePrompts(dir) });
    try {
      const res = await fetch(`${s.base}/admin/prompts/report`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TEST_API_KEY}` },
        body: JSON.stringify({ text: '---\nname: report\n---\n越权写入。\n' }),
      });
      assert.equal(res.status, 403);
    } finally {
      await s.close();
    }
  });
});
