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

  // 跨仓锚点：这些值与 agentia-harness `tests/remote-stage.test.ts` 的同名测试**钉的是
  // 同一组数**。算法是 sha256(trim(正文)) 取 hex 前 12 位 —— 任何一侧改了算法，本测试
  // 在那一侧就会红，而不是等远程预检一直报「不一致」才被发现。
  it('digest 固定向量（与 harness 侧钉同一组值）', () => {
    assert.equal(loadPromptFile(file('你好')).digest, '670d9743542c');
    assert.equal(loadPromptFile(file('hello world')).digest, 'b94d27b9934d');
    assert.equal(loadPromptFile(file('agentia 跨仓对账')).digest, '1ac6d1f79cf8');
    // 首尾空白被 trim 是算法的一部分，也钉死（frontmatter + 空行结尾的常见形状）
    assert.equal(loadPromptFile(file('---\nname: x\n---\n\n你好\n')).digest, '670d9743542c');
  });

  // 跨仓格式锚点：这份夹具与 agentia-harness `tests/assets.test.ts` 里的是**同一份文本、
  // 同一个期望正文**。两仓各有一份 frontmatter 解析器（刻意不引转换层），保真的机制
  // 就是这组钉死的「同一文件 ⇒ 同一正文」。改切分规则（分隔行、trim 口径）前先看另
  // 一侧是否也改了。
  it('与 harness 读同一份文件 ⇒ 同样的正文（跨仓格式锚点）', () => {
    const loaded = loadPromptFile(
      file(
        '---\n' +
          'name: report\n' +
          'version: 2\n' +
          'description: 报告助手\n' +
          'tools: [search, edit]\n' +
          'maxIterations: 5\n' +
          '---\n' +
          '\n' +
          '你是报告助手。\n' +
          '\n' +
          '## 步骤\n' +
          '先想后写。\n',
      ),
    );
    assert.equal(loaded.text, '你是报告助手。\n\n## 步骤\n先想后写。');
    assert.equal(loaded.declaredName, 'report');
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
