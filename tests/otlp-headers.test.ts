import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseOtlpHeaders } from '../src/assemble.js';

describe('OTEL_EXPORTER_OTLP_HEADERS 解析', () => {
  it('k=v 逗号分隔，值去空白并可 percent-encoded', () => {
    assert.deepEqual(parseOtlpHeaders('Authorization=Bearer%20abc, X-Tenant=t1'), {
      Authorization: 'Bearer abc',
      'X-Tenant': 't1',
    });
  });
  it('缺省 / 空 / 坏项跳过而不是抛错', () => {
    assert.deepEqual(parseOtlpHeaders(undefined), {});
    assert.deepEqual(parseOtlpHeaders('novalue,=x, k=, a=b'), { a: 'b' });
  });
});
