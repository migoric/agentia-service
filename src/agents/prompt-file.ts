/**
 * 提示词文件：把 agent 的 system 从代码里搬到磁盘。
 *
 * 两个用途，缺一不可：
 * ① **改提示词不必重建镜像** —— 业务常态（一句措辞要改就得走一次 CI + 滚动发布，不现实）；
 * ② **让「改的那一份」就是「远程真正生效的那一份」** —— 与 harness 的资产目录共用同一个卷时，
 *    RSI 才能对远程服务做「改资产 → 重跑 → 比较」（见 agentia-harness 的 docs/rsi.md）。
 *
 * 文件格式刻意与 harness 的 agent 资产**一致**（YAML frontmatter + 正文），这样同一份
 * `agents/report.md` 两侧都能读，不需要一个转换层 —— 转换层会引入「本地改的和线上跑的不是
 * 同一个文件」这种最难查的偏差。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export class PromptFileError extends Error {
  override readonly name = 'PromptFileError';
}

export interface LoadedPrompt {
  /** 正文（已去掉 frontmatter 与首尾空白）—— 这才是 system */
  readonly text: string;
  /** frontmatter 里的 `name:`；没有就是 undefined */
  readonly declaredName?: string;
  /** 正文的 sha256 前 12 位。日志、`/admin/prompts`、trace 标签都用它认「这是哪一版」 */
  readonly digest: string;
  /** 正文的 UTF-8 字节数 */
  readonly bytes: number;
}

/**
 * 读一个提示词文件。**任何异常都抛**（缺失、空、frontmatter 未闭合）。
 *
 * 为什么不给「读不到就用代码默认」的降级：那会让一次手滑（改错挂载路径、文件名打错）
 * 表现成「服务正常、提示词没变」。而人在看板上看到的是「重载成功」—— 一个 200 加上
 * 一句成功，比 500 难查得多。
 */
export function loadPromptFile(absPath: string): LoadedPrompt {
  let raw: string;
  try {
    raw = readFileSync(absPath, 'utf8');
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') {
      throw new PromptFileError(
        `提示词文件不存在：${absPath}（promptsDir / agents[].prompt 拼对了吗？）`,
      );
    }
    throw new PromptFileError(`读不了提示词文件 ${absPath}：${String(err)}`);
  }

  // BOM 会粘在 system 的第一个字符上，模型未必在意，但它会让 digest 每次编辑器不同而变
  const noBom = raw.charCodeAt(0) === 0xfe_ff ? raw.slice(1) : raw;
  const { body, declaredName } = splitFrontmatter(noBom, absPath);
  const text = body.trim();

  if (text === '') {
    throw new PromptFileError(
      `提示词文件是空的：${absPath} —— 空 system 会让 agent 毫无约束地自由发挥，` +
        '这几乎一定不是本意（要停用这个 agent 请用 enabled:false）',
    );
  }

  return {
    text,
    ...(declaredName !== undefined ? { declaredName } : {}),
    digest: createHash('sha256').update(text).digest('hex').slice(0, 12),
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

/**
 * 拆 frontmatter。只认「文件第一行就是 `---`」这一种形状，与 harness 一致。
 *
 * 未闭合直接报错而不是整份当正文：以 `---` 开头的提示词几乎不可能是无意的（那是一行
 * 只有三个短横的正文），而整份当正文的后果是 frontmatter 被当成指令念给模型听 ——
 * 那比报错难发现得多。
 */
function splitFrontmatter(raw: string, absPath: string): { body: string; declaredName?: string } {
  const normalized = raw.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { body: normalized };
  }
  const lines = normalized.split(/\r?\n/);
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (close === -1) {
    throw new PromptFileError(
      `提示词文件的 frontmatter 没有闭合：${absPath} —— 需要一行单独的 "---" 收尾`,
    );
  }
  const front = lines.slice(1, close);
  const body = lines.slice(close + 1).join('\n');
  const nameLine = front.find((l) => /^name\s*:/.test(l));
  const declaredName =
    nameLine === undefined
      ? undefined
      : nameLine
          .slice(nameLine.indexOf(':') + 1)
          .trim()
          .replace(/^["']|["']$/g, '');
  return {
    body,
    ...(declaredName !== undefined && declaredName !== '' ? { declaredName } : {}),
  };
}
