/**
 * 假 Anthropic 端点（本地 HTTP）。
 *
 * 为什么不只用 `mockClient()` 直接注入：`createApp` 装配的 app 在 `app.run()` 时
 * 用的是**引擎缺省 client**（读 `ANTHROPIC_BASE_URL`），而 `AsyncRunner` 用的是
 * 构造时传入的 client。两条路的 client 来源不同 ⇒ 只注入一处会出现
 * 「A2A 能跑、`/run` 全 500」这种一半好一半坏的状态。
 *
 * 起一个假端点、把 `ANTHROPIC_BASE_URL` 指过来，三条路（`/run`、`app.run`、`runner`）
 * 就都走同一个 client、同一套判定 —— 这也是最接近生产的形状（真跑时把 env 指回真端点即可）。
 *
 * 回的是**整份 JSON**而不是 SSE：引擎的 anthropic 适配器在响应不是 `text/event-stream`
 * 时按普通 JSON 解析（2026-11-28 的 spike 已验证）。少写一套 SSE 编码，少一处会错的格式。
 */

import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { MessageParam } from '@migor/agentia';
import { decideResponse } from './model.js';

export interface MockAnthropic {
  url: string;
  close(): Promise<void>;
}

/**
 * 「人工故障」标记 —— 让三条判据在零 key 环境里可测（真模型做不到「恒定慢」「恒定失败」）：
 *
 * | 用户文本含 | 端点行为 | 用来测 |
 * |---|---|---|
 * | `慢` | 延迟 `MOCK_SLOW_MS`（缺省 3000）后照常回答 | 判据 32：预算内主动降级成 `accepted` |
 * | `炸` | 回 500 | 判据 33：失败不换人 |
 *
 * 为什么放在**端点**而不是 `decideResponse`：延迟与失败是传输层的事，
 * `decideResponse` 保持纯函数（同输入同输出），测试才不会因为时序变得不可复现。
 */
const SLOW_MS = Number(process.env.MOCK_SLOW_MS ?? 3_000);

function lastUserText(messages: readonly MessageParam[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    const joined = (m.content as Array<{ type?: string; text?: string }>)
      .filter((b) => b.type === 'text')
      .map((b) => String(b.text ?? ''))
      .join('\n');
    if (joined.trim().length > 0) return joined;
  }
  return '';
}

interface MessagesBody {
  model?: string;
  messages?: MessageParam[];
  tools?: Array<{ name: string }>;
  system?: unknown;
}

/** 从 system 里猜这是哪个 agent（假端点没有别的身份线索） */
function labelFromSystem(system: unknown): string {
  const text =
    typeof system === 'string'
      ? system
      : Array.isArray(system)
        ? system.map((b) => String((b as { text?: string }).text ?? '')).join(' ')
        : '';
  if (text.includes('调度器') || text.includes('dispatch')) return 'intent-router';
  if (text.includes('账单')) return 'billing';
  if (text.includes('报告')) return 'report';
  return 'mock';
}

export async function startMockAnthropic(port = 0): Promise<MockAnthropic> {
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MessagesBody;
          const said = lastUserText(body.messages ?? []);
          // 只对**业务 agent** 生效：意图层与业务 agent 看到的是同一句用户文本，
          // 不区分就会把「子 agent 失败」变成「调度器自己失败」—— 那测的就不是同一件事了
          const isRouter = (body.tools ?? []).some((t) => t.name === 'dispatch');
          if (!isRouter && said.includes('炸')) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'mock 人工故障（文本含「炸」）' } }));
            return;
          }
          if (!isRouter && said.includes('慢')) {
            await new Promise((r) => setTimeout(r, SLOW_MS));
          }
          const message = decideResponse({
            ...(body.tools ? { tools: body.tools } : {}),
            messages: body.messages ?? [],
            label: labelFromSystem(body.system),
          });
          const payload = { ...message, model: body.model ?? 'mock' };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ error: { message: err instanceof Error ? err.message : 'bad' } }),
          );
        }
      })();
    });
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  const actual = typeof addr === 'object' && addr !== null ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actual}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
