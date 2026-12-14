import test from 'node:test';
import assert from 'node:assert/strict';
import { contact, resetContactThrottle } from '../src/worker/handlers/contact';
import worker from '../src/worker/index';
import type { Env } from '../src/server/r2';

// Only the fields the contact handler reads are set; the R2 binding and assets fetcher never run here.
const env = (extra: Partial<Env> = {}) => ({ RESEND_API_KEY: 'test-key', ...extra }) as unknown as Env;
const ip = '203.0.113.7';
const visit = (body: unknown, headers: Record<string, string> = {}) => new Request('https://www.icaiming.cn/api/contact', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
  body: JSON.stringify(body),
});
const form = { name: 'Aiming', email: 'visitor@example.com', message: '你好，想问点事。', website: '' };

async function withFetch<T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try { return await run(); } finally { globalThis.fetch = original; }
}
function recorder() {
  const calls: { url: string; init: RequestInit }[] = [];
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return Response.json({ id: 're_test' });
  }) as typeof fetch;
  return { calls, stub };
}

test('a valid submission posts to Resend with reply_to and an escaped html body', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit({ ...form, name: '<b>Aiming</b>', message: '第一行\n第二行 & <script>' }), env(), []));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer test-key');
  assert.match((calls[0].init.headers as Record<string, string>)['User-Agent'], /^icaiming-contact\//);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.from, 'IC Aiming <noreply@icaiming.cn>');
  assert.deepEqual(body.to, ['contact@icaiming.cn']);
  assert.equal(body.reply_to, 'visitor@example.com');
  assert.equal(body.subject, '[站点留言] <b>Aiming</b>');
  assert.match(body.html, /&lt;b&gt;Aiming&lt;\/b&gt;/);
  assert.match(body.html, /&amp; &lt;script&gt;/);
  assert.match(body.html, /第一行<br>第二行/);
  assert.doesNotMatch(body.html, /<script>/);
  assert.match(body.text, /visitor@example\.com/);
  assert.match(body.text, /第一行\n第二行/);
});

test('CONTACT_FROM and CONTACT_TO override the defaults', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit(form), env({ CONTACT_FROM: 'Site <form@icaiming.cn>', CONTACT_TO: 'ops@icaiming.cn' }), []));
  assert.equal(response.status, 200);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.from, 'Site <form@icaiming.cn>');
  assert.deepEqual(body.to, ['ops@icaiming.cn']);
});

test('the Email Service binding is preferred over Resend', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const sent: Record<string, string>[] = [];
  const response = await withFetch(stub, () => contact(visit(form), env({
    EMAIL: { send: async (message: Record<string, string>) => { sent.push(message); return { messageId: 'm1' }; } },
  }), []));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '3043927908@qq.com');
  assert.equal(sent[0].replyTo, 'visitor@example.com');
  assert.equal(sent[0].from, 'IC Aiming <noreply@icaiming.cn>');
  assert.match(sent[0].html, /想问点事/);
});

test('a failing Email Service binding returns a neutral 502', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit(form), env({
    EMAIL: { send: async () => { throw Object.assign(new Error('E_SENDER_DOMAIN_NOT_CONFIGURED'), { code: 'E_SENDER_DOMAIN_NOT_CONFIGURED' }); } },
  }), []));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.match(body.error, /留言发送失败/);
  assert.doesNotMatch(JSON.stringify(body), /E_SENDER/);
  assert.equal(calls.length, 0);
});

test('the honeypot answers ok without sending anything', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit({ ...form, website: 'https://spam.example' }), env(), []));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 0);
});

test('an invalid email or an empty message is rejected before any mail is sent', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  await withFetch(stub, async () => {
    for (const body of [{ ...form, email: 'not-an-email' }, { ...form, message: '   ' }, { ...form, name: '' }, { ...form, email: `${'a'.repeat(250)}@example.com` }]) {
      const response = await contact(visit(body), env(), []);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: '请填写完整且有效的称呼、邮箱和留言' });
    }
  });
  assert.equal(calls.length, 0);
});

test('a missing RESEND_API_KEY returns the neutral 503 copy', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit(form), env({ RESEND_API_KEY: undefined }), []));
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.deepEqual(body, { error: '服务暂时不可用，请稍后重试', code: 'MAIL_UNAVAILABLE' });
  assert.doesNotMatch(JSON.stringify(body), /配置/);
  assert.equal(calls.length, 0);
});

test('a cross-origin submission is refused', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  const response = await withFetch(stub, () => contact(visit(form, { Origin: 'https://evil.example' }), env(), []));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: '请求来源不被允许' });
  assert.equal(calls.length, 0);
  // Same-origin submissions pass the check.
  const same = await withFetch(stub, () => contact(visit(form, { Origin: 'https://www.icaiming.cn' }), env(), []));
  assert.equal(same.status, 200);
});

test('a non-JSON body is rejected with 415 or 400', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  await withFetch(stub, async () => {
    const wrongType = await contact(new Request('https://www.icaiming.cn/api/contact', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'CF-Connecting-IP': ip }, body: 'hi' }), env(), []);
    assert.equal(wrongType.status, 415);
    const broken = await contact(visit('{not json'), env(), []);
    assert.equal(broken.status, 400);
    const huge = await contact(visit({ ...form, message: 'x'.repeat(17_000) }), env(), []);
    assert.equal(huge.status, 413);
  });
  assert.equal(calls.length, 0);
});

test('the fourth message from one address within ten minutes is throttled', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  await withFetch(stub, async () => {
    for (let i = 0; i < 3; i += 1) assert.equal((await contact(visit(form), env(), [])).status, 200);
    const limited = await contact(visit(form), env(), []);
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: '留言太频繁，请稍后再试' });
    // Another address is unaffected, and a reset clears the window.
    assert.equal((await contact(visit(form, { 'CF-Connecting-IP': '198.51.100.4' }), env(), [])).status, 200);
    resetContactThrottle();
    assert.equal((await contact(visit(form), env(), [])).status, 200);
  });
  assert.equal(calls.length, 5);
});

test('the worker routes POST /api/contact and still answers 405 with Allow: POST for GET', async () => {
  resetContactThrottle();
  const { calls, stub } = recorder();
  await withFetch(stub, async () => {
    const posted = await worker.fetch(visit(form), env());
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), { ok: true });
  });
  assert.equal(calls.length, 1);
  const read = await worker.fetch(new Request('https://www.icaiming.cn/api/contact'), env());
  assert.equal(read.status, 405);
  assert.equal(read.headers.get('Allow'), 'POST');
  // Every other route keeps the read-only gate.
  const other = await worker.fetch(new Request('https://www.icaiming.cn/api/posts', { method: 'POST' }), env());
  assert.equal(other.status, 405);
  assert.equal(other.headers.get('Allow'), 'GET, HEAD');
});
