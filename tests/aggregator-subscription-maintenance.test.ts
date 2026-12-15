import test from 'node:test';
import assert from 'node:assert/strict';
import { runSubscriptionMaintenance } from '../workers/aggregator/src/subscription-maintenance';
import type { Env } from '../workers/aggregator/src/types';

const TOKEN = 'test-token';

type FetchCall = { input: RequestInfo | URL; init?: RequestInit };

function makeEnv(fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, token: string | null = TOKEN): Env {
  return {
    MAIN_WORKER: { fetch: async (input: RequestInfo | URL, init?: RequestInit) => fetchImpl(input, init) },
    MAIL_MAINTENANCE_TOKEN: token ?? undefined,
  } as unknown as Env;
}

test('runSubscriptionMaintenance fails without calling fetch when token is missing', async () => {
  let called = 0;
  const env = makeEnv(async () => { called++; return Response.json({}); }, null);
  const result = await runSubscriptionMaintenance(env);
  assert.deepEqual(result, {
    task: 'subscription-maintenance',
    ok: 0,
    failed: 1,
    error: 'MAIL_MAINTENANCE_TOKEN is not configured',
  });
  assert.equal(called, 0);
});

test('runSubscriptionMaintenance calls the internal endpoint via the service binding and forwards summary.failed', async () => {
  const calls: FetchCall[] = [];
  const env = makeEnv(async (input, init) => {
    calls.push({ input, init });
    return Response.json({ reservationsRemoved: 2, reminders3d: 1, reminders1d: 0, purged: 3, failed: 4 });
  });
  const result = await runSubscriptionMaintenance(env);
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].input), 'https://icaiming.internal/api/internal/mail-maintenance');
  assert.equal(calls[0].init?.method, 'POST');
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(result, { task: 'subscription-maintenance', ok: 1, failed: 4 });
});

test('runSubscriptionMaintenance defaults failed to 0 for non-JSON success bodies', async () => {
  const env = makeEnv(async () => new Response('ok', { status: 200 }));
  const result = await runSubscriptionMaintenance(env);
  assert.deepEqual(result, { task: 'subscription-maintenance', ok: 1, failed: 0 });
});

test('runSubscriptionMaintenance reports non-2xx responses with status and truncated body', async () => {
  const env = makeEnv(async () => new Response('upstream unavailable', { status: 503 }));
  const result = await runSubscriptionMaintenance(env);
  assert.equal(result.task, 'subscription-maintenance');
  assert.equal(result.ok, 0);
  assert.equal(result.failed, 1);
  assert.match(result.error ?? '', /503/);
  assert.match(result.error ?? '', /upstream unavailable/);
});

test('runSubscriptionMaintenance truncates error body to 200 characters', async () => {
  const env = makeEnv(async () => new Response('x'.repeat(500), { status: 500 }));
  const result = await runSubscriptionMaintenance(env);
  assert.equal(result.ok, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.error, `main Worker returned 500: ${'x'.repeat(200)}`);
});

test('runSubscriptionMaintenance catches network errors from fetch', async () => {
  const env = makeEnv(async () => { throw new Error('binding unavailable'); });
  const result = await runSubscriptionMaintenance(env);
  assert.deepEqual(result, {
    task: 'subscription-maintenance',
    ok: 0,
    failed: 1,
    error: 'binding unavailable',
  });
});
