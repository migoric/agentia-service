/**
 * 鉴权判据（ADR §7 的 4/5/6/7）。
 *
 * 判据 4/5 是**性能即正确性**：不带凭据的 100MB 上传必须**在 body 到达之前**
 * 就回 401。如果实现是「先读完 body 再鉴权」，结果依然是 401 —— 状态码一样，
 * 但攻击者可以用一条便宜的连接把内存与带宽耗光。
 *
 * 所以这里用裸 socket 送出 `content-length: 100MB` 的**头**、然后什么都不发：
 * 能很快拿到 401，才证明鉴权发生在读 body 之前。
 */

import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { createJwtAuthenticator } from '../src/auth/oidc.js';
import type { Started } from './helpers.js';
import { startService, TEST_API_KEY } from './helpers.js';

let svc: Started;

before(async () => {
  svc = await startService({ apikey: true });
});

after(async () => {
  await svc.close();
});

/**
 * 只发请求头（声明 100MB），一个字节的 body 都不发 —— 看多久能拿到响应。
 *
 * 用裸 socket 而不是 `fetch`：fetch 要么等 body 发完，要么因为 `duplex` 限制报错，
 * 两种都测不到「服务端有没有在等 body」。
 */
function headerOnly(port: number, path: string): Promise<{ status: number; ms: number }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const t0 = process.hrtime.bigint();
    const done = (fn: () => void): void => {
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(() => {
      done(() => reject(new Error(`${path}: 10s 内没有响应 —— 说明它在等 body`)));
    }, 10_000);

    sock.on('connect', () => {
      sock.write(
        `POST ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'content-type: application/json\r\n' +
          `content-length: ${100 * 1024 * 1024}\r\n\r\n`,
      );
    });
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (!m) return;
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      done(() => resolve({ status: Number(m[1]), ms }));
    });
    sock.on('error', (err) => done(() => reject(err)));
  });
}

test('判据 4：不带凭据的 100MB 上传打 /run，401 且没等 body', async () => {
  const r = await headerOnly(svc.port, '/run');
  assert.equal(r.status, 401, '必须是 401（不是 413/500）');
  assert.ok(r.ms < 500, `必须在读完 body 之前拒绝，实测 ${r.ms.toFixed(1)}ms`);
});

test('判据 5：同一条上传打 A2A 路径，表现一致（A2A 不是鉴权后门）', async () => {
  for (const path of ['/a2a', '/agents/report/a2a']) {
    const r = await headerOnly(svc.port, path);
    assert.equal(r.status, 401, `${path} 必须 401`);
    assert.ok(r.ms < 500, `${path} 实测 ${r.ms.toFixed(1)}ms`);
  }
});

test('判据 5b：OpenAI 兼容端点同样要凭据', async () => {
  const r = await headerOnly(svc.port, '/v1/chat/completions');
  assert.equal(r.status, 401);
  assert.ok(r.ms < 500);
});

test('/healthz 与 /readyz 免鉴权（集群探针不该配凭据）', async () => {
  for (const path of ['/healthz', '/readyz']) {
    const res = await fetch(`${svc.base}${path}`);
    assert.equal(res.status, 200, `${path} 应免鉴权`);
  }
});

test('valid key 能进；错误 key 只说「无效凭据」且不回显', async () => {
  const ok = await fetch(`${svc.base}/v1/models`, {
    headers: { authorization: `Bearer ${TEST_API_KEY}` },
  });
  assert.equal(ok.status, 200);

  const bad = await fetch(`${svc.base}/v1/models`, {
    headers: { authorization: 'Bearer wrong-key-xxxxxxxx' },
  });
  assert.equal(bad.status, 401);
  const text = await bad.text();
  assert.ok(!text.includes('wrong-key-xxxxxxxx'), '错误响应里不能回显提交的 key');
  assert.match(text, /无效凭据/);
});

test('判据 6：凭据的 agent 范围比「agent 是否存在」更严，越权与不存在回同一个码', async () => {
  const scoped = { authorization: 'Bearer billing-only-key-123' };
  const forbidden = await fetch(`${svc.base}/agents/report/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...scoped },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: '1',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } },
    }),
  });
  const notExist = await fetch(`${svc.base}/agents/nope/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...scoped },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: '2',
      method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } },
    }),
  });
  const a = (await forbidden.json()) as { error?: { code: number; message: string } };
  const b = (await notExist.json()) as { error?: { code: number; message: string } };
  assert.equal(forbidden.status, 200, 'A2A 错误走 JSON-RPC，HTTP 仍是 200');
  assert.equal(a.error?.code, b.error?.code, '越权与不存在必须是同一个错误码');
  // 文案里回显的是**调用方自己给的那个 id**（它本来就知道），所以只要求模板一致：
  // 把调用方给的 id 换成占位符后逐字相同。真正的泄漏形态是「403 无权」vs「404 不存在」
  // —— 那样一比对就能把 agent 清单枚举出来。
  assert.equal(
    (a.error?.message ?? '').replace('report', '<id>'),
    (b.error?.message ?? '').replace('nope', '<id>'),
    '两种情况的文案模板必须逐字相同，否则能枚举出 agent 存在性',
  );
  assert.doesNotMatch(a.error?.message ?? '', /无权|forbidden|403/i);
});

test('判据 6b：OpenAI 端点对越权 model 回 404（不是 403，避免泄露清单）', async () => {
  const res = await fetch(`${svc.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer billing-only-key-123' },
    body: JSON.stringify({ model: 'report', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 404);
});

test('判据 7：JWT 模式 ES256 验签通过，过期的拒', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const verifier = createJwtAuthenticator({
    issuer: 'https://idp.test',
    audience: 'agentia-service',
    jwks: { keys: [{ ...(jwk as { kty: string }), kid: 'k1', use: 'sig' }] },
  });

  const sign = (claims: Record<string, unknown>): string => {
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' })).toString(
      'base64url',
    );
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = createSign('SHA256')
      .update(`${header}.${payload}`)
      .sign({ key: privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  const now = Math.floor(Date.now() / 1000);
  const good = sign({
    iss: 'https://idp.test',
    aud: 'agentia-service',
    sub: 'user-1',
    tenant: 'acme',
    agents: ['report'],
    exp: now + 300,
  });
  const p = await verifier.verify(good);
  assert.equal(p.tenant, 'acme');
  assert.deepEqual(p.agentIds, ['report']);
  assert.equal(p.via, 'jwt');

  const expired = sign({
    iss: 'https://idp.test',
    aud: 'agentia-service',
    sub: 'user-1',
    tenant: 'acme',
    exp: now - 1,
  });
  await assert.rejects(() => verifier.verify(expired), /已过期/);

  const wrongAud = sign({
    iss: 'https://idp.test',
    aud: 'someone-else',
    sub: 'user-1',
    tenant: 'acme',
    exp: now + 300,
  });
  await assert.rejects(() => verifier.verify(wrongAud), /aud 不匹配/);

  // alg:none 是最经典的绕过 —— 必须在白名单检查处就拒
  const noneToken = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(
    JSON.stringify({
      iss: 'https://idp.test',
      aud: 'agentia-service',
      tenant: 'acme',
      exp: now + 300,
    }),
  ).toString('base64url')}.`;
  await assert.rejects(() => verifier.verify(noneToken), /白名单/);
});

test('内部凭据可换租户，但错 token 不生效', async () => {
  const svc2 = await startService({ apikey: true });
  try {
    const r = await fetch(`${svc2.base}/v1/models`, {
      headers: { 'x-internal-token': 'not-the-token' },
    });
    assert.equal(r.status, 401);

    const r2 = await fetch(`${svc2.base}/v1/models`, {
      headers: { 'x-internal-token': svc2.svc.ctx.internalToken, 'x-internal-tenant': 'acme' },
    });
    assert.equal(r2.status, 200);
  } finally {
    await svc2.close();
  }
});
