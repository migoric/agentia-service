/**
 * 提示词文件：剥离 frontmatter、空/缺失/未闭合要响亮。
 *
 * 这些断言看起来琐碎，但它们挡住的是同一种故障：**服务起得来、提示词没生效**。
 * 那种故障不会报错，只会让 agent 的话术莫名不对，而排查方向通常是「模型变了」。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadPromptFile, PromptFileError } from '../src/agents/prompt-file.js';

function file(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-'));
  const p = join(dir, 'a.md');
  writeFileSync(p, content);
  return p;
}

describe('prompt-file', () => {
  it('有 frontmatter 时只取正文（与 harness 的 agent 资产同一格式）', () => {
    const loaded = loadPromptFile(
      file('---\nname: report\nversion: 2\ndescription: 报告助手\n---\n\n你是报告助手。\n'),
    );
    assert.equal(loaded.text, '你是报告助手。');
    assert.equal(loaded.declaredName, 'report');
    assert.equal(loaded.bytes, Buffer.byteLength('你是报告助手。', 'utf8'));
  });

  it('没有 frontmatter 时整份都是正文', () => {
    const loaded = loadPromptFile(file('你是摘要器。只输出三条要点。\n'));
    assert.equal(loaded.text, '你是摘要器。只输出三条要点。');
    assert.equal(loaded.declaredName, undefined);
  });

  it('BOM 不影响 digest（否则同一个文件在不同编辑器里是「两版」）', () => {
    const plain = loadPromptFile(file('你是助手。\n'));
    const withBom = loadPromptFile(file('\uFEFF你是助手。\n'));
    assert.equal(withBom.digest, plain.digest);
  });

  it('空文件 / 只有 frontmatter ⇒ 报错（空 system 几乎一定不是本意）', () => {
    assert.throws(() => loadPromptFile(file('')), /是空的/);
    assert.throws(() => loadPromptFile(file('---\nname: x\n---\n\n  \n')), /是空的/);
  });

  it('frontmatter 未闭合 ⇒ 报错（整份当正文会把 frontmatter 念给模型听）', () => {
    assert.throws(() => loadPromptFile(file('---\nname: x\n你是助手。\n')), /没有闭合/);
  });

  it('文件不存在 ⇒ 报错里带路径（拼错 promptsDir 时这一句就是全部线索）', () => {
    assert.throws(
      () => loadPromptFile('/nonexistent/x/report.md'),
      (err: unknown) =>
        err instanceof PromptFileError &&
        /提示词文件不存在/.test(err.message) &&
        /report\.md/.test(err.message),
    );
  });

  it('digest 只随正文变（改 frontmatter 不该被当成新版本）', () => {
    const a = loadPromptFile(file('---\nname: x\nversion: 1\n---\n你是助手。\n'));
    const b = loadPromptFile(file('---\nname: x\nversion: 2\n---\n你是助手。\n'));
    const c = loadPromptFile(file('---\nname: x\nversion: 1\n---\n你是报告助手。\n'));
    assert.equal(a.digest, b.digest);
    assert.notEqual(a.digest, c.digest);
  });
});

describe('随仓库附带的提示词', () => {
  // 这两个文件会被 `deploy/service.docker.json` 引用：空了或前端 frontmatter 写错，
  // 容器会在启动期就失败（这是对的），但那时已经进了发布流程 —— 让 CI 先挡住。
  for (const agent of ['report', 'billing']) {
    it(`prompts/${agent}.md 可读且 name 与 agent 一致`, () => {
      const loaded = loadPromptFile(new URL(`../prompts/${agent}.md`, import.meta.url).pathname);
      assert.ok(loaded.text.length > 20, '正文太短，像是只写了标题');
      assert.equal(loaded.declaredName, agent, 'frontmatter 的 name 挂错文件是最常见的形状');
    });
  }
});
