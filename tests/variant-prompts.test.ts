/**
 * 候选提示词变体（影子租户）—— 线上 RSI 的第一步。
 *
 * 起因（harness `docs/rsi-online.md`）：远程 RSI 现在是「把候选写到线上**唯一那份**
 * 提示词，验证期间对外服务的就是候选」（`remote.allowStaging` 签的就是这个字）。
 * 多 agent 生产环境不可接受。这里让**两套快照在同一个进程里并存**：命中
 * `variants.<name>.tenants` 前缀的租户走候选，其余租户一个字都不变。
 *
 * 四条判据都在这个文件里，且都是机械检查：
 * ① 写候选**不改**已发布那份的 digest 与磁盘字节（对应「整轮 RSI 期间线上不受影响」）；
 * ② 候选的 digest 能在**一次** `GET /admin/prompts` 里与已发布那份同时看到
 *   （分两次读中间可能被重载，「同时看到」才是并存的证据）；
 * ③ 影子租户的 trace 上 `promptVersion` = 候选 digest，普通租户 = 已发布 digest
 *   —— 这一条是判据 1/2 的可观测形态，也是 harness 事后核对的全部依据；
 * ④ 配置写错（前缀重叠 / 空 tenants / 保留名 / 非法名）在**启动期**报错，
 *   而不是运行时才发现「某个租户走了错的版本」。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Trace } from '@migor/agentia';
import type { ServiceConfig } from '../src/config.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { rpc, startService, textParams } from './helpers.js';

const PUBLISHED = '你是报告助手（已发布）。';
const CANDIDATE = '你是报告助手（候选）。';

function promptProject(): { dir: string; publishedFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'svc-variant-'));
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  writeFileSync(join(dir, 'prompts', 'report.md'), `---\nname: report\n---\n${PUBLISHED}\n`);
  writeFileSync(join(dir, 'prompts', 'billing.md'), `---\nname: billing\n---\n你是计费助手。\n`);
  return { dir, publishedFile: join(dir, 'prompts', 'report.md') };
}

/** 两个租户各一把 key：`ops`（admin，看管理面）与 `acme`（普通）、`eval-rsi`（影子） */
const KEYS = {
  admin: { key: 'admin-key-0123456789', tenant: 'ops', roles: ['admin'] },
  acme: { key: 'acme-key-0123456789', tenant: 'acme', roles: ['member'] },
  evalTenant: { key: 'eval-key-0123456789', tenant: 'eval-rsi', roles: ['member'] },
};

function withVariants(dir: string): (c: ServiceConfig) => void {
  return (c) => {
    c.root = dir;
    c.promptsDir = 'prompts';
    for (const a of c.agents) a.prompt = `${a.id}.md`;
    c.variants = { shadow: { tenants: ['eval-'], description: '影子（RSI 候选）' } };
    c.auth = { mode: 'apikey', apiKeys: [KEYS.admin, KEYS.acme, KEYS.evalTenant] };
  };
}

interface PromptsBody {
  agents: Array<{ agent: string; prompt: { digest?: string } }>;
  variants?: Array<{
    name: string;
    tenants: string[];
    agents: Array<{ agent: string; prompt: { digest?: string } }>;
  }>;
}

function digestIn(
  list: Array<{ agent: string; prompt: { digest?: string } }>,
  agent: string,
): string | undefined {
  return list.find((p) => p.agent === agent)?.prompt.digest;
}

async function getPrompts(base: string, variant?: string): Promise<PromptsBody> {
  const url = `${base}/admin/prompts${variant === undefined ? '' : `?variant=${variant}`}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${KEYS.admin.key}` } });
  assert.equal(res.status, 200, `GET ${url} 应 200，实得 ${res.status}`);
  return (await res.json()) as PromptsBody;
}

describe('变体（影子租户）：两套快照并存', () => {
  it('① 写候选不改已发布那份：digest 与磁盘字节都不动，影子 digest 跟着变', async () => {
    const { dir, publishedFile } = promptProject();
    const started = await startService({ config: withVariants(dir), apikey: true });
    try {
      const before = await getPrompts(started.base);
      const beforeDigest = digestIn(before.agents, 'report');
      const beforeBytes = readFileSync(publishedFile, 'utf8');
      assert.equal(before.variants?.length, 1, '应报出一个变体');

      const res = await fetch(`${started.base}/admin/prompts/report?variant=shadow`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${KEYS.admin.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: `---\nname: report\n---\n${CANDIDATE}\n` }),
      });
      assert.equal(res.status, 200, `写入候选应 200，实得 ${res.status}`);
      const body = (await res.json()) as { variant?: string; digest?: string; file?: string };
      assert.equal(body.variant, 'shadow');
      assert.equal(body.file, join(dir, 'prompts', 'variants', 'shadow', 'report.md'));

      // 已发布那份：digest 不变、盘上字节也不变
      const after = await getPrompts(started.base);
      assert.equal(digestIn(after.agents, 'report'), beforeDigest, '线上那份的 digest 不许变');
      assert.equal(readFileSync(publishedFile, 'utf8'), beforeBytes, '线上那份的字节不许变');

      // 影子那份：变了，且 ≠ 已发布
      const shadow = after.variants?.find((v) => v.name === 'shadow');
      assert.ok(shadow, '应报出 shadow 变体');
      const shadowDigest = digestIn(shadow.agents, 'report');
      assert.notEqual(shadowDigest, beforeDigest, '影子 digest 应该是候选的');
      assert.equal(shadowDigest, body.digest, '回执里的 digest 要与影子表一致');

      // billing 没写候选 ⇒ 回落成已发布那一份（「只改一个 agent」是一等公民）
      assert.equal(
        digestIn(shadow.agents, 'billing'),
        digestIn(before.agents, 'billing'),
        '没写候选的 agent 回落到已发布那份',
      );
    } finally {
      await started.close();
    }
  });

  it('② 一次 GET 同时看到两套 digest（分两次读中间可能被重载）', async () => {
    const { dir } = promptProject();
    const started = await startService({ config: withVariants(dir), apikey: true });
    try {
      await fetch(`${started.base}/admin/prompts/report?variant=shadow`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${KEYS.admin.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: `---\nname: report\n---\n${CANDIDATE}\n` }),
      });
      const all = await getPrompts(started.base);
      const published = digestIn(all.agents, 'report');
      const shadow = digestIn(all.variants?.[0]?.agents ?? [], 'report');
      assert.ok(published !== undefined && shadow !== undefined);
      assert.notEqual(published, shadow, '同一次响应里必须能看到两个不同的 digest');
    } finally {
      await started.close();
    }
  });

  it('③ 影子租户的 trace 用候选 digest，普通租户用已发布 digest', async () => {
    const { dir } = promptProject();
    const traces: Trace[] = [];
    const started = await startService({
      config: withVariants(dir),
      apikey: true,
      sinks: [{ export: (t) => traces.push(t) }],
    });
    try {
      await fetch(`${started.base}/admin/prompts/report?variant=shadow`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${KEYS.admin.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: `---\nname: report\n---\n${CANDIDATE}\n` }),
      });
      const all = await getPrompts(started.base);
      const published = digestIn(all.agents, 'report');
      const shadow = digestIn(all.variants?.[0]?.agents ?? [], 'report');
      assert.ok(published !== undefined && shadow !== undefined && published !== shadow);

      const versionOf = async (key: string): Promise<string> => {
        traces.length = 0;
        const r = await rpc({
          base: started.base,
          path: '/agents/report/a2a',
          method: 'message/send',
          params: textParams('来一份月报'),
          headers: { authorization: `Bearer ${key}` },
        });
        assert.equal(r.status, 200, r.raw.slice(0, 200));
        const deadline = Date.now() + 5_000;
        while (traces.length === 0 && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 20));
        }
        const root = traces
          .map((t) => t.spans.find((s) => s.spanId === t.rootSpanId))
          .find((s) => s?.attributes['labels.agent'] === 'report');
        assert.ok(root, '应拿到 report 的根 span');
        return String(root.attributes['labels.promptVersion'] ?? '');
      };

      assert.equal(await versionOf(KEYS.evalTenant.key), shadow, '影子租户应当跑候选');
      assert.equal(await versionOf(KEYS.acme.key), published, '普通租户应当跑已发布那份');
    } finally {
      await started.close();
    }
  });

  it('未知变体 ⇒ 404（读与写都是），不默默当成已发布', async () => {
    const { dir } = promptProject();
    const started = await startService({ config: withVariants(dir), apikey: true });
    try {
      const get = await fetch(`${started.base}/admin/prompts?variant=nope`, {
        headers: { authorization: `Bearer ${KEYS.admin.key}` },
      });
      assert.equal(get.status, 404);
      const put = await fetch(`${started.base}/admin/prompts/report?variant=nope`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${KEYS.admin.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: 'x' }),
      });
      assert.equal(put.status, 404);
    } finally {
      await started.close();
    }
  });

  it('没配 variants ⇒ 行为与从前一致（不报变体、写入落在已发布那份）', async () => {
    const { dir } = promptProject();
    const started = await startService({
      apikey: true,
      config: (c) => {
        c.root = dir;
        c.promptsDir = 'prompts';
        for (const a of c.agents) a.prompt = `${a.id}.md`;
        c.auth = { mode: 'apikey', apiKeys: [KEYS.admin, KEYS.acme, KEYS.evalTenant] };
      },
    });
    try {
      const all = await getPrompts(started.base);
      assert.equal(all.variants?.length ?? 0, 0, '没配就不报变体');
      const put = await fetch(`${started.base}/admin/prompts/report?variant=shadow`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${KEYS.admin.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: 'x' }),
      });
      assert.equal(put.status, 404, '没配的变体名不许写');
    } finally {
      await started.close();
    }
  });
});

describe('variants 的配置校验：错的在启动期就报', () => {
  const base = {
    server: { port: 8080, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:8080' },
    auth: { mode: 'none' },
    store: { dsn: 'memory' },
    agents: [{ id: 'report', default: true }],
  };

  it('前缀重叠 ⇒ 拒（不做「谁优先」的猜测）', () => {
    assert.throws(
      () =>
        parseConfig({
          ...base,
          variants: {
            a: { tenants: ['eval-'] },
            b: { tenants: ['eval-rsi'] },
          },
        }),
      ConfigError,
    );
  });

  it('tenants 为空 / 空前缀 ⇒ 拒（空前缀会把线上全切到候选）', () => {
    assert.throws(() => parseConfig({ ...base, variants: { a: { tenants: [] } } }), ConfigError);
    assert.throws(() => parseConfig({ ...base, variants: { a: { tenants: [''] } } }), ConfigError);
  });

  it('保留名 published 与非法名 ⇒ 拒（名字会进文件路径）', () => {
    assert.throws(
      () => parseConfig({ ...base, variants: { published: { tenants: ['eval-'] } } }),
      ConfigError,
    );
    assert.throws(
      () => parseConfig({ ...base, variants: { '../escape': { tenants: ['eval-'] } } }),
      ConfigError,
    );
  });
});
