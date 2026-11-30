#!/usr/bin/env node
/**
 * 版本一致性检查与升版。
 *
 * 这个仓发 npm（`@migor/agentia-service`），所以除了「发出去才发现」的版本错位，
 * 还有一类**包形态**错误：`private` 忘了删、scoped 包没声明 public、入口指向进程
 * 启动文件 —— 三者都不会让本地测试变红，但会让「别人装不上」或「import 一次就起
 * 服务器」。所以包形态也在这里钉住。
 *
 * 用法：
 *   node scripts/version.mjs                # 检查（挂在 npm run check 里）
 *   node scripts/version.mjs --bump minor   # 升版：package.json + CHANGELOG + README 徽章
 */
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pkgPath = new URL('package.json', root);
const clPath = new URL('CHANGELOG.md', root);
const readmePath = new URL('README.md', root);

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const changelog = readFileSync(clPath, 'utf8');
const readme = readFileSync(readmePath, 'utf8');

/** README 里的版本徽章。`bump` 改写它，`check` 拿它比对 —— 两边同一个正则，避免各写一套 */
const BADGE = /(!\[version\]\(https:\/\/img\.shields\.io\/badge\/version-)([^-)]+)(-blue\))/;

function fail(msg) {
  console.error(`错误：${msg}`);
  process.exit(1);
}

function headings() {
  return [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1]);
}

function cmp(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

function badgeVersion() {
  const m = readme.match(BADGE);
  return m ? m[2] : null;
}

/**
 * 包形态：破了这几条，发出去的东西不是「能装能用的框架」，但本地测试全绿。
 *
 * - `private: true` ⇒ `npm publish` 直接拒绝，使用者 `npm i` 也装不上；
 * - scoped 包不写 `publishConfig.access: "public"` ⇒ 默认 restricted：发布要么失败，
 *   要么成功但别人搜不到、装不了（后者最难发现）；
 * - `main` / `exports` 指向 `dist/main.js` ⇒ 调用方 `import` 一次就在自己进程里起一个
 *   服务器：端口被占、测试进程不退出、CI 卡在最后一步；
 * - `files` 少了 `prompts` ⇒ `npx` 起来的人手里没有可改的示例提示词。
 */
function checkPackaging() {
  if (pkg.private === true) {
    fail('package.json 里 `private: true` —— 这个包要发 npm，删掉它（否则 publish 与 npm i 都失败）');
  }
  if (pkg.publishConfig?.access !== 'public') {
    fail('package.json 缺 `publishConfig.access: "public"` —— scoped 包默认 restricted，发布即失败');
  }
  const entry = pkg.exports?.['.'];
  if (pkg.main !== './dist/index.js' || entry?.import !== './dist/index.js') {
    fail(
      `package.json 入口是 main=${pkg.main} / exports['.'].import=${entry?.import}，` +
        '两处都必须是 ./dist/index.js —— 指向 dist/main.js 会让 `import` 顺手起服务器',
    );
  }
  if (pkg.types !== './dist/index.d.ts' || entry?.types !== './dist/index.d.ts') {
    fail('package.json 的 `types` 与 `exports["."].types` 都要指向 ./dist/index.d.ts');
  }
  if (pkg.bin?.['agentia-service'] !== './dist/main.js') {
    fail('package.json 的 bin.agentia-service 必须是 ./dist/main.js（进程入口走 bin，不走 main）');
  }
  if (!Array.isArray(pkg.files) || !pkg.files.includes('prompts')) {
    fail('package.json 的 files 里没有 `prompts` —— npx 用户拿不到可改的示例提示词');
  }
  // bin 靠 shebang 活：Unix 上 npm 把 `.bin/agentia-service` 做成指向 dist/main.js 的
  // 软链，内核拿 shebang 找解释器；没有它，sh 会把这坨 JS 当脚本执行并报一串语法错。
  // 本仓一直 `node dist/main.js` 跑，这个洞只在「别人装包用 bin」时露出来（0.3.0 栽在这）。
  const mainSrc = readFileSync(new URL('src/main.ts', root), 'utf8');
  if (!mainSrc.startsWith('#!/usr/bin/env node')) {
    fail('src/main.ts 首行必须是 `#!/usr/bin/env node` —— 它是 package.json 的 bin，缺了这行 `.bin` 里的软链会被 shell 当脚本跑');
  }
}

function check() {
  checkPackaging();

  const all = headings();
  const released = all.filter((h) => /^\d+\.\d+\.\d+$/.test(h));
  if (released.length === 0) fail('CHANGELOG.md 里没有任何 `## [x.y.z]` 版本节');

  // 重复版本号：手工合并时最容易出现，症状是「两节都写着改了同一件事」
  const dup = released.filter((h, i) => released.indexOf(h) !== i);
  if (dup.length > 0) fail(`CHANGELOG.md 里版本号重复：${[...new Set(dup)].join(', ')}`);

  // 顺序：最新在上。写反了不会有人发现，直到某天按「取第一节」发布了一个旧版本
  for (let i = 1; i < released.length; i += 1) {
    if (cmp(released[i - 1], released[i]) < 0) {
      fail(`CHANGELOG.md 版本节顺序不对：${released[i - 1]} 在 ${released[i]} 上面（最新应在最上）`);
    }
  }

  if (all[0] !== 'Unreleased' && all[0] !== released[0]) {
    fail(`CHANGELOG.md 第一节是 "${all[0]}"，既不是 Unreleased 也不是版本号`);
  }
  if (released[0] !== pkg.version) {
    fail(
      `package.json 是 ${pkg.version}，CHANGELOG 最新版本是 ${released[0]}。\n` +
        '  两边的修法不同：\n' +
        '    - 还没发版 ⇒ 把 CHANGELOG 里那节改成 Unreleased，或 `npm run bump` 升版\n' +
        `    - 已经发版 ⇒ 把 package.json 改成 ${released[0]}`,
    );
  }

  const badge = badgeVersion();
  if (badge === null) {
    fail('README.md 里找不到版本徽章（`![version](https://img.shields.io/badge/version-x.y.z-blue)`）');
  }
  if (badge !== pkg.version) {
    fail(
      `README 徽章写的是 ${badge}，package.json 是 ${pkg.version} —— ` +
        '页面第一眼看到的版本会是对的错版本。跑 `npm run bump patch` 让它一起改，或手工对齐',
    );
  }

  console.log(`版本一致：${pkg.version}（CHANGELOG ${released.length} 个版本节，README 徽章同步）`);
}

function bump(level) {
  if (!['patch', 'minor', 'major'].includes(level)) {
    fail('--bump 需要 patch / minor / major 之一');
  }
  const [major, minor, patch] = pkg.version.split('.').map(Number);
  const next =
    level === 'major'
      ? `${major + 1}.0.0`
      : level === 'minor'
        ? `${major}.${minor + 1}.0`
        : `${major}.${minor}.${patch + 1}`;

  const date = new Date().toISOString().slice(0, 10);
  // 只改第一节的标题：`[Unreleased]` 就是「待发布的那些改动」，
  // 升版在文本上恰好等于把它命名为一个版本
  if (!/^## \[Unreleased\]/m.test(changelog)) {
    fail('CHANGELOG.md 里没有 `## [Unreleased]` 一节 —— 先补一节再升版（否则这一版的改动没有落点）');
  }
  if (!BADGE.test(readme)) fail('README.md 里找不到版本徽章，无法同步');

  writeFileSync(
    clPath,
    changelog.replace(/^## \[Unreleased\]/m, `## [${next}] - ${date}`),
    'utf8',
  );
  writeFileSync(pkgPath, `${JSON.stringify({ ...pkg, version: next }, null, 2)}\n`, 'utf8');
  writeFileSync(readmePath, readme.replace(BADGE, `$1${next}$3`), 'utf8');

  console.log(`已升版：${pkg.version} → ${next}`);
  console.log(`  - package.json`);
  console.log(`  - CHANGELOG.md（[Unreleased] → [${next}] - ${date}）`);
  console.log(`  - README.md（版本徽章）`);
  console.log('下一步：补 CHANGELOG 正文 → npm run check → commit → tag 推送 → npm publish → gh release create');
}

const i = process.argv.indexOf('--bump');
if (i === -1) check();
else bump(process.argv[i + 1]);
