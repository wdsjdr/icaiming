import test from 'node:test';
import assert from 'node:assert/strict';
import { messageFor } from '../src/lib/shared/dom';
import { fetchData, type FetchFailure } from '../src/lib/shared/fetch';
import { errorResponse, HttpError, type Env } from '../src/server/r2';
import worker from '../src/worker/index';

const failure = (kind: FetchFailure['kind'], status?: number) => Object.assign(new Error('读取失败'), { kind, status });

test('failure messages distinguish offline, timeout, 5xx and 4xx without mentioning the dev server', () => {
  assert.equal(messageFor(failure('network')), '网络连接失败，请检查网络后重试。');
  assert.equal(messageFor(failure('timeout')), '连接超时，网络可能不稳定，请稍后重试。');
  assert.equal(messageFor(failure('http', 503)), '服务暂时不可用，请稍后重试。');
  assert.equal(messageFor(failure('http', 502)), '服务暂时不可用，请稍后重试。');
  assert.equal(messageFor(failure('http', 404)), '内容不存在或暂不可用。');
  assert.equal(messageFor(failure('http', 400)), '请求未能完成，请稍后重试。');
  assert.equal(messageFor(failure('parse')), '内容读取失败，请稍后重试。');
  assert.equal(messageFor(new Error('boom')), '内容读取失败，请稍后重试。');
  assert.equal(messageFor(), '内容读取失败，请稍后重试。');
  const texts = [failure('network'), failure('timeout'), failure('http', 503), failure('http', 404), failure('http', 400), failure('parse'), undefined].map((error) => messageFor(error));
  assert.equal(new Set(texts.slice(0, 3)).size, 3);
  for (const text of texts) assert.doesNotMatch(text, /本地服务|Worker|pnpm/);
});

test('native transport errors without a kind still get Chinese copy', () => {
  const network = messageFor(new TypeError('Failed to fetch'));
  assert.equal(network, '网络连接失败，请检查网络后重试。');
  assert.doesNotMatch(network, /本地服务|Worker|pnpm|Failed to fetch/);
  assert.equal(messageFor(new DOMException('x', 'TimeoutError')), '连接超时，网络可能不稳定，请稍后重试。');
  assert.equal(messageFor(new DOMException('x', 'AbortError')), '连接超时，网络可能不稳定，请稍后重试。');
  assert.equal(messageFor(failure('http', 503)), '服务暂时不可用，请稍后重试。');
});

test('offline outranks the recorded failure kind', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
    assert.equal(messageFor(failure('http', 503)), '网络连接已断开，请恢复网络后重试。');
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('fetchData classifies network, timeout, http and parse failures', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    await assert.rejects(fetchData('t-network'), (error: unknown) => (error as FetchFailure).kind === 'network');
    globalThis.fetch = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch;
    await assert.rejects(fetchData('t-timeout'), (error: unknown) => (error as FetchFailure).kind === 'timeout');
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    await assert.rejects(fetchData('t-http'), (error: unknown) => (error as FetchFailure).kind === 'http' && (error as FetchFailure).status === 503);
    globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
    await assert.rejects(fetchData('t-parse'), (error: unknown) => (error as FetchFailure).kind === 'parse');
  } finally { globalThis.fetch = original; }
});

test('a failed request is not cached, so retrying refetches', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => { calls += 1; return new Response('down', { status: 503 }); }) as typeof fetch;
    await assert.rejects(fetchData('t-retry'));
    await assert.rejects(fetchData('t-retry'));
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('503 responses hide the internal reason but keep a code', async () => {
  const hidden = errorResponse(new HttpError(503, '内容服务尚未配置', 'CONTENT_UNAVAILABLE'));
  assert.equal(hidden.status, 503);
  assert.equal(hidden.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await hidden.json(), { error: '服务暂时不可用，请稍后重试', code: 'CONTENT_UNAVAILABLE' });
  assert.doesNotMatch(JSON.stringify(await errorResponse(new HttpError(503, '内容服务尚未配置')).json()), /内容服务尚未配置/);
  const missing = errorResponse(new HttpError(404, '内容尚未发布'));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: '内容尚未发布' });
});

test('an uncaught worker error becomes a 503 instead of a bare Cloudflare page', async () => {
  const env = { ASSETS: { fetch: () => { throw new Error('assets down'); } } } as unknown as Env;
  const page = await worker.fetch(new Request('https://example.com/'), env);
  assert.equal(page.status, 503);
  assert.equal(page.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  assert.match(await page.text(), /服务暂时不可用/);
  const api = await worker.fetch(new Request('https://example.com/api/'), env);
  assert.equal(api.status, 503);
  assert.deepEqual(await api.json(), { error: '服务暂时不可用，请稍后重试', code: 'INTERNAL' });
});
