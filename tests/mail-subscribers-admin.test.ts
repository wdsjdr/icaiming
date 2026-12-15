import test from 'node:test';
import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../src/server/r2';
import { mail } from '../src/worker/mail/handlers';
import { SESSION_COOKIE_NAME, signSession } from '../src/worker/mail/auth';
import {
  countSubscribers,
  exportRows,
  importSubscribers,
  listSubscribers,
  setSubscriberStatus,
} from '../src/worker/mail/subscribers';

interface RecordedCall {
  sql: string;
  args: unknown[];
}

interface StubStatement {
  sql: string;
  args: unknown[];
  bind(...args: unknown[]): StubStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

function makeStubDb(resolver: (sql: string, args: unknown[]) => unknown) {
  const calls: RecordedCall[] = [];
  const prepare = (sql: string): StubStatement => {
    const stmt: StubStatement = {
      sql,
      args: [],
      bind(...args) {
        stmt.args = args;
        return stmt;
      },
      async first<T>() {
        calls.push({ sql, args: stmt.args });
        return (resolver(sql, stmt.args) ?? null) as T | null;
      },
      async all<T>() {
        calls.push({ sql, args: stmt.args });
        const value = resolver(sql, stmt.args);
        if (value && typeof value === 'object' && 'results' in value) {
          return value as { results: T[] };
        }
        return { results: (value ?? []) as T[] };
      },
      async run() {
        calls.push({ sql, args: stmt.args });
        const value = resolver(sql, stmt.args);
        return value ?? { meta: { changes: 1 } };
      },
    };
    return stmt;
  };
  const db = {
    prepare,
    async batch(statements: StubStatement[]) {
      const results: unknown[] = [];
      for (const statement of statements) {
        calls.push({ sql: statement.sql, args: statement.args });
        results.push(resolver(statement.sql, statement.args) ?? { meta: { changes: 1 } });
      }
      return results;
    },
  };
  return { db: db as unknown as D1Database, calls };
}

const SECRET = 'test-session-secret';

async function authedEnv(db: D1Database): Promise<{ env: Env; cookie: string }> {
  const token = await signSession(SECRET, false);
  return {
    env: { MAIL_SESSION_SECRET: SECRET, MAIL_DB: db } as unknown as Env,
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
  };
}

test('importSubscribers applies the 30-day term and classifies added/skipped/full', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const expectedExpiry = '2026-01-31T00:00:00.000Z';
  const { db, calls } = makeStubDb((sql, args) => {
    if (sql.startsWith('INSERT INTO subscribers')) {
      const email = String(args[0]);
      return { meta: { changes: email === 'a@example.com' ? 1 : 0 } };
    }
    if (sql.startsWith('SELECT email FROM subscribers WHERE email IN')) {
      return { results: [{ email: 'b@example.com' }] };
    }
    return null;
  });

  const result = await importSubscribers(
    db,
    [
      { email: 'a@example.com', name: 'A' },
      { email: 'b@example.com', name: 'B' },
      { email: 'c@example.com', name: 'C' },
    ],
    'import',
    now,
  );

  assert.deepEqual(result, { added: 1, skipped: 1, invalid: [], full: 1 });

  const insertCall = calls.find((call) => call.sql.startsWith('INSERT INTO subscribers'));
  assert.ok(insertCall);
  assert.equal(insertCall.args[5], expectedExpiry);
  assert.equal(insertCall.args[10], 80);
  assert.match(insertCall.sql, /ON CONFLICT\(email\) DO NOTHING/);
  assert.match(insertCall.sql, /subscription_reservations WHERE expires_at > \?/);
});

test('setSubscriberStatus reports full when restoring an expired row with no slot', async () => {
  const { db } = makeStubDb((sql) => {
    if (sql.startsWith('SELECT id,status,expires_at')) {
      return { id: 7, status: 'active', expires_at: '2020-01-01T00:00:00.000Z' };
    }
    if (sql.startsWith('UPDATE subscribers')) return { meta: { changes: 0 } };
    return null;
  });

  const outcome = await setSubscriberStatus(db, 7, 'active', '2026-12-15T00:00:00.000Z');
  assert.equal(outcome, 'full');
});

test('setSubscriberStatus keeps expiry when unsubscribing', async () => {
  const { db, calls } = makeStubDb(() => ({ meta: { changes: 1 } }));
  const outcome = await setSubscriberStatus(db, 3, 'unsubscribed', '2026-12-15T00:00:00.000Z');
  assert.equal(outcome, 'updated');
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /SET status = 'unsubscribed', updated_at = \?/);
  assert.doesNotMatch(calls[0].sql, /expires_at/);
});

test('countSubscribers and listSubscribers use effective status and pass nowIso', async () => {
  const nowIso = '2026-12-15T00:00:00.000Z';
  const { db, calls } = makeStubDb((sql) => {
    if (sql.includes('all_count')) return { all_count: 5, active: 2, expired: 2, unsubscribed: 1 };
    if (sql.startsWith('SELECT COUNT(*) AS total')) return { total: 2 };
    if (sql.startsWith('SELECT id,email')) return { results: [] };
    return null;
  });

  const counts = await countSubscribers(db, nowIso);
  assert.deepEqual(counts, { all: 5, active: 2, expired: 2, unsubscribed: 1 });

  await listSubscribers(db, { status: 'expired', nowIso, page: 1, pageSize: 50 });
  const listCall = calls.find((call) => call.sql.includes('WHERE status = \'active\' AND (expires_at IS NULL OR expires_at <= ?)'));
  assert.ok(listCall);
  assert.equal(listCall.args[0], nowIso);
});

test('exportRows maps effective status using nowIso', async () => {
  const { db } = makeStubDb(() => ({
    results: [
      { email: 'a@example.com', name: 'A', status: 'active', expires_at: '2099-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' },
      { email: 'b@example.com', name: 'B', status: 'active', expires_at: '2000-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' },
      { email: 'c@example.com', name: 'C', status: 'unsubscribed', expires_at: null, created_at: '2026-01-01T00:00:00.000Z' },
    ],
  }));

  const rows = await exportRows(db, '2026-12-15T00:00:00.000Z');
  assert.deepEqual(rows.map((row) => row.status), ['active', 'expired', 'unsubscribed']);
  assert.equal(rows[2].expires_at, null);
});

test('GET /mail/api/subscribers/export emits effective status and expires_at columns', async () => {
  const { db } = makeStubDb((sql) => {
    if (sql.startsWith('SELECT email,name,status,expires_at,created_at')) {
      return {
        results: [
          { email: 'a@example.com', name: 'A', status: 'active', expires_at: '2099-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' },
          { email: 'b@example.com', name: 'B', status: 'active', expires_at: '2000-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' },
          { email: 'c@example.com', name: 'C', status: 'unsubscribed', expires_at: null, created_at: '2026-01-01T00:00:00.000Z' },
        ],
      };
    }
    return null;
  });
  const { env, cookie } = await authedEnv(db);
  const response = await mail(
    new Request('https://mail.icaiming.cn/mail/api/subscribers/export', { headers: { Cookie: cookie } }),
    env,
    null,
  );
  assert.equal(response.status, 200);
  const text = await response.text();
  const lines = text.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'email,name,status,expires_at,created_at');
  assert.equal(lines[1], 'a@example.com,A,active,2099-01-01T00:00:00.000Z,2026-01-01T00:00:00.000Z');
  assert.equal(lines[2], 'b@example.com,B,expired,2000-01-01T00:00:00.000Z,2026-01-01T00:00:00.000Z');
  assert.equal(lines[3], 'c@example.com,C,unsubscribed,,2026-01-01T00:00:00.000Z');
});

test('POST /mail/api/subscribers/status maps a full slot to 409 SUBSCRIPTION_FULL', async () => {
  const { db } = makeStubDb((sql) => {
    if (sql.startsWith('SELECT id,status,expires_at')) {
      return { id: 9, status: 'unsubscribed', expires_at: null };
    }
    if (sql.startsWith('UPDATE subscribers')) return { meta: { changes: 0 } };
    return null;
  });
  const { env, cookie } = await authedEnv(db);
  const response = await mail(
    new Request('https://mail.icaiming.cn/mail/api/subscribers/status', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 9, status: 'active' }),
    }),
    env,
    null,
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: '订阅名额已满，暂时无法恢复这个订阅。',
    code: 'SUBSCRIPTION_FULL',
  });
});
