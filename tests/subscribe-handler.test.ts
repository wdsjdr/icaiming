import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribe, resetSubscribeThrottle } from '../src/worker/handlers/subscribe';
import { signRenewToken, SUBSCRIBER_LIMIT } from '../src/worker/mail/subscriptions';
import worker from '../src/worker/index';
import type { Env } from '../src/server/r2';

const origin = 'https://www.icaiming.cn';
const SECRET = 'test-subscription-secret';
const GENERIC_OK = '如果这个邮箱还没完成订阅，你会收到一封确认邮件，请在 24 小时内点击其中的链接。';

const makeEnv = (extra: Partial<Env> = {}) =>
  ({ MAIL_SESSION_SECRET: SECRET, RESEND_SMTP_KEY: 'test-smtp-key', ...extra }) as unknown as Env;

type SqlFn = (sql: string, binds: unknown[]) => unknown;

interface FakeStatement {
  sql: string;
  binds: unknown[];
  bind(...args: unknown[]): FakeStatement;
  first(): Promise<unknown>;
  run(): Promise<{ meta: { changes: number } }>;
  all(): Promise<{ results: unknown[] }>;
}

function fakeDb(handlers: {
  first?: SqlFn;
  run?: SqlFn;
  all?: SqlFn;
  batch?: (statements: FakeStatement[]) => unknown;
} = {}) {
  const calls: { kind: string; sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const statement: FakeStatement = {
        sql,
        binds: [],
        bind(...args: unknown[]) {
          statement.binds = args;
          return statement;
        },
        async first() {
          calls.push({ kind: 'first', sql, binds: statement.binds });
          return handlers.first?.(sql, statement.binds) ?? null;
        },
        async run() {
          calls.push({ kind: 'run', sql, binds: statement.binds });
          return (handlers.run?.(sql, statement.binds) ?? { meta: { changes: 0 } }) as { meta: { changes: number } };
        },
        async all() {
          calls.push({ kind: 'all', sql, binds: statement.binds });
          return (handlers.all?.(sql, statement.binds) ?? { results: [] }) as { results: unknown[] };
        },
      };
      return statement;
    },
    async batch(statements: FakeStatement[]) {
      calls.push({ kind: 'batch', sql: '', binds: [] });
      return handlers.batch ? handlers.batch(statements) : statements.map(() => ({ meta: { changes: 0 }, results: [] }));
    },
  };
  return { db, calls };
}

function asDb(db: unknown): Env['MAIL_DB'] {
  return db as Env['MAIL_DB'];
}

function postSubscribe(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}/api/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7', ...headers },
    body: JSON.stringify(body),
  });
}

function subscriberRow(expiresAt: string) {
  return {
    id: 1,
    email: 'reader@example.com',
    name: '',
    status: 'active',
    source: 'site',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    expires_at: expiresAt,
    confirmed_at: null,
    renewed_at: null,
    reminder_3d_at: null,
    reminder_1d_at: null,
  };
}

test('GET /api/subscribe/status returns {limit, remaining} with no-store', async () => {
  const { db, calls } = fakeDb({
    first: (sql) => {
      assert.match(sql, /FROM subscription_reservations/);
      return { active: 12, pending: 3 };
    },
  });
  const response = await worker.fetch(
    new Request(`${origin}/api/subscribe/status`),
    makeEnv({ MAIL_DB: asDb(db) }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { limit: SUBSCRIBER_LIMIT, remaining: SUBSCRIBER_LIMIT - 15 });
  assert.equal(calls.filter((call) => call.kind === 'first').length, 1);
});

test('POST /api/subscribe/status is 405 with Allow: GET, HEAD', async () => {
  const response = await subscribe(
    new Request(`${origin}/api/subscribe/status`, { method: 'POST' }),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'GET, HEAD');
});

test('GET /api/subscribe is 405 with Allow: POST', async () => {
  const response = await worker.fetch(new Request(`${origin}/api/subscribe`), makeEnv());
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'POST');
});

test('a cross-origin POST is rejected with 403 before reading the body or DB', async () => {
  resetSubscribeThrottle();
  const { db, calls } = fakeDb();
  const response = await subscribe(
    postSubscribe({ email: 'reader@example.com' }, { Origin: 'https://evil.example' }),
    makeEnv({ MAIL_DB: asDb(db) }),
    [],
  );
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const payload = (await response.json()) as { ok: boolean; error: string; code: string };
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'FORBIDDEN');
  assert.equal(calls.length, 0);
});

test('a non-JSON Content-Type is rejected with 415', async () => {
  const response = await subscribe(
    new Request(`${origin}/api/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ email: 'reader@example.com' }),
    }),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 415);
  const payload = (await response.json()) as { ok: boolean; code: string };
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('an oversized body is rejected with 413', async () => {
  const response = await subscribe(
    postSubscribe({ email: 'reader@example.com', padding: 'x'.repeat(5000) }),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 413);
  const payload = (await response.json()) as { ok: boolean; code: string };
  assert.equal(payload.code, 'PAYLOAD_TOO_LARGE');
});

test('invalid JSON or a non-object body is rejected with 400', async () => {
  for (const raw of ['{not json', '[]', '"text"']) {
    const response = await subscribe(
      new Request(`${origin}/api/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw,
      }),
      makeEnv(),
      [],
    );
    assert.equal(response.status, 400);
    const payload = (await response.json()) as { ok: boolean; code: string };
    assert.equal(payload.code, 'INVALID_BODY');
  }
});

test('the honeypot returns the generic success copy without touching D1', async () => {
  resetSubscribeThrottle();
  const { db, calls } = fakeDb();
  const response = await subscribe(
    postSubscribe({ email: 'reader@example.com', website: 'https://spam.example' }),
    makeEnv({ MAIL_DB: asDb(db) }),
    [],
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true, message: GENERIC_OK });
  assert.equal(calls.length, 0);
});

test('an invalid email returns 400 INVALID_EMAIL', async () => {
  resetSubscribeThrottle();
  const { db, calls } = fakeDb();
  const response = await subscribe(
    postSubscribe({ email: 'not-an-email' }),
    makeEnv({ MAIL_DB: asDb(db) }),
    [],
  );
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), {
    ok: false,
    error: '请输入有效的邮箱地址。',
    code: 'INVALID_EMAIL',
  });
  assert.equal(calls.length, 0);
});

test('missing signing key or SMTP key returns 503 MAIL_UNAVAILABLE without touching D1', async () => {
  resetSubscribeThrottle();
  const { db, calls } = fakeDb();
  const response = await subscribe(
    postSubscribe({ email: 'reader@example.com' }, { Origin: origin }),
    makeEnv({ MAIL_DB: asDb(db), MAIL_SESSION_SECRET: '   ', RESEND_SMTP_KEY: '' }),
    [],
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), {
    ok: false,
    error: '服务暂时不可用，请稍后重试',
    code: 'MAIL_UNAVAILABLE',
  });
  assert.equal(calls.length, 0);
});

test('the sixth request from one IP within the window is 429 with Retry-After', async () => {
  resetSubscribeThrottle();
  const { db, calls } = fakeDb();
  const env = makeEnv({ MAIL_DB: asDb(db), MAIL_SESSION_SECRET: '', RESEND_SMTP_KEY: '' });
  const headers = { 'CF-Connecting-IP': '198.51.100.9' };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await subscribe(postSubscribe({ email: `reader${attempt}@example.com` }, headers), env, []);
    assert.equal(response.status, 503);
  }
  const blocked = await subscribe(postSubscribe({ email: 'reader6@example.com' }, headers), env, []);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Cache-Control'), 'no-store');
  const retryAfter = Number(blocked.headers.get('Retry-After'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter > 0);
  assert.deepEqual(await blocked.json(), {
    ok: false,
    error: '操作过于频繁，请稍后再试。',
    code: 'RATE_LIMITED',
  });
  assert.equal(calls.length, 0);
  resetSubscribeThrottle();
});

test('confirm rejects an invalid token with a 400 paper page and security headers', async () => {
  const response = await subscribe(
    new Request(`${origin}/subscribe/confirm?token=bogus`),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(
    response.headers.get('Content-Security-Policy'),
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'",
  );
  const html = await response.text();
  assert.match(html, /链接无效或已过期/);
  assert.ok(html.includes('href="/#subscribe"'));
  assert.equal(html.includes('<script'), false);
  assert.match(html, /#efede5/);
});

test('confirm without MAIL_SESSION_SECRET returns a 503 page', async () => {
  const response = await subscribe(
    new Request(`${origin}/subscribe/confirm?token=bogus`),
    makeEnv({ MAIL_SESSION_SECRET: '' }),
    [],
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const html = await response.text();
  assert.match(html, /服务暂时不可用/);
});

test('renew GET rejects an invalid token with a 400 paper page', async () => {
  const response = await subscribe(
    new Request(`${origin}/subscribe/renew?token=bogus`),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.ok((response.headers.get('Content-Security-Policy') ?? '').includes("form-action 'self'"));
  const html = await response.text();
  assert.match(html, /链接无效或已过期/);
  assert.ok(html.includes('href="/#subscribe"'));
});

test('renew GET page distinguishes active and expired terms and keeps the token in the form', async () => {
  const token = await signRenewToken(SECRET, 'reader@example.com');
  const cases = [
    { expiresAt: '2099-01-01T00:00:00.000Z', date: /2099 年 1 月 1 日/, term: /续订后从原到期日顺延 30 天/ },
    { expiresAt: '2020-01-01T00:00:00.000Z', date: /2020 年 1 月 1 日/, term: /续订后重新开始 30 天/ },
  ];
  for (const item of cases) {
    const { db } = fakeDb({
      first: (sql) => (sql.includes('FROM subscribers') ? subscriberRow(item.expiresAt) : null),
    });
    const response = await subscribe(
      new Request(`${origin}/subscribe/renew?token=${encodeURIComponent(token)}`),
      makeEnv({ MAIL_DB: asDb(db) }),
      [],
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, item.date);
    assert.match(html, item.term);
    assert.ok(html.includes('method="POST"'));
    assert.ok(html.includes('action="/subscribe/renew"'));
    assert.ok(html.includes(`value="${token}"`));
    assert.match(html, /续订 30 天/);
    assert.ok(html.includes('href="/#subscribe"'));
  }
});

test('renew POST extends an active subscription and shows the new expiry date', async () => {
  const token = await signRenewToken(SECRET, 'reader@example.com');
  const { db, calls } = fakeDb({
    first: (sql) => (sql.includes('FROM subscribers') ? subscriberRow('2099-01-01T00:00:00.000Z') : null),
    run: (sql) => (sql.includes('UPDATE subscribers') ? { meta: { changes: 1 } } : { meta: { changes: 0 } }),
  });
  const body = new URLSearchParams({ token }).toString();
  const response = await subscribe(
    new Request(`${origin}/subscribe/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    }),
    makeEnv({ MAIL_DB: asDb(db) }),
    [],
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const html = await response.text();
  assert.match(html, /续订成功/);
  assert.match(html, /已从原到期日顺延 30 天/);
  assert.match(html, /2099 年 1 月 31 日/);
  assert.ok(calls.some((call) => call.kind === 'run' && call.sql.includes('UPDATE subscribers')));
});

test('renew POST without a token is a 400 page', async () => {
  const response = await subscribe(
    new Request(`${origin}/subscribe/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'other=1',
    }),
    makeEnv(),
    [],
  );
  assert.equal(response.status, 400);
  const html = await response.text();
  assert.match(html, /链接无效或已过期/);
});

test('maintenance rejects non-POST with 405 Allow: POST', async () => {
  const response = await subscribe(
    new Request(`${origin}/api/internal/mail-maintenance`),
    makeEnv({ MAIL_MAINTENANCE_TOKEN: 'maintenance-secret' }),
    [],
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'POST');
});

test('maintenance without a configured token returns 503', async () => {
  const response = await worker.fetch(
    new Request(`${origin}/api/internal/mail-maintenance`, { method: 'POST' }),
    makeEnv({ MAIL_MAINTENANCE_TOKEN: '   ' }),
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { error: '维护接口未配置', code: 'MAINTENANCE_UNAVAILABLE' });
});

test('maintenance rejects a wrong bearer token with 401 without running the job', async () => {
  const { db, calls } = fakeDb();
  const response = await worker.fetch(
    new Request(`${origin}/api/internal/mail-maintenance`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-secret' },
    }),
    makeEnv({ MAIL_DB: asDb(db), MAIL_MAINTENANCE_TOKEN: 'maintenance-secret' }),
  );
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { error: '未授权', code: 'UNAUTHORIZED' });
  assert.equal(calls.length, 0);
});

test('maintenance with the right bearer token runs and returns the summary', async () => {
  const { db, calls } = fakeDb({
    all: () => ({ results: [] }),
    run: (sql) => (sql.includes('subscription_reservations') ? { meta: { changes: 2 } } : { meta: { changes: 1 } }),
  });
  const response = await worker.fetch(
    new Request(`${origin}/api/internal/mail-maintenance`, {
      method: 'POST',
      headers: { Authorization: 'Bearer maintenance-secret' },
    }),
    makeEnv({
      MAIL_DB: asDb(db),
      MAIL_SESSION_SECRET: SECRET,
      MAIL_MAINTENANCE_TOKEN: 'maintenance-secret',
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), {
    reservationsRemoved: 2,
    reminders3d: 0,
    reminders1d: 0,
    purged: 1,
    failed: 0,
  });
  assert.equal(calls.filter((call) => call.kind === 'all').length, 1);
});
