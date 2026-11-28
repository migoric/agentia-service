import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

/**
 * 记分牌：README 里写死的用例数必须能现场复算。
 *
 * 这仓的 README 写过「55 个用例」、CI 注释写过「57」，实测早已是 97 —— 写死的读数
 * 一定腐烂，只是早晚。守卫的办法与 agentia / harness 的 scoreboard 同一套哲学：
 * 让数字在测试里现场跑出来，README 说的必须与之一致。
 *
 * 实现上有一点刻意：真实的用例数只能让 test runner 自己数（循环生成的用例静态
 * grep 数不出来），所以这里真的把其余测试文件再跑一遍（tap 报告的 `# pass N`）。
 * 子进程刻意排除本文件 —— 否则递归。代价是 npm test 多花几秒，换来「README 永远
 * 不会再说错话」。
 */

const testsDir = new URL('.', import.meta.url).pathname;
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

describe('记分牌', () => {
  it('README 写的用例数 = 现场实跑出来的数', () => {
    const files = readdirSync(testsDir)
      .filter((f) => f.endsWith('.test.ts') && f !== 'scoreboard.test.ts')
      .map((f) => `${testsDir}${f}`)
      .sort();
    const tap = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-reporter', 'tap', ...files],
      // 嵌套的 node --test 会被父进程的 NODE_TEST_CONTEXT 静默（子进程知道自己"在测试里"
      // 就不出报告）—— 所以这两个变量必须剥掉，否则拿到的 stdout 是空串。
      {
        encoding: 'utf8',
        timeout: 120_000,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST')),
        ),
      },
    );
    const m = /^# pass (\d+)$/m.exec(tap);
    assert.ok(m !== null, `tap 输出里没找到 pass 计数（子套件可能红了）：\n${tap.slice(-2000)}`);
    const total = Number(m[1]) + 1; // +1 = 本用例自己
    assert.ok(
      readme.includes(`${total} 个用例`),
      `README 的用例数与实测 ${total} 不一致 —— 改 README，别改这个断言`,
    );
  });
});
