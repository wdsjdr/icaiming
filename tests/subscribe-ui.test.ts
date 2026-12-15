import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidEmail, normalizeCount, submitErrorMessage, SUBSCRIBE_PAUSED_MESSAGE } from '../src/lib/subscribe';

test('isValidEmail accepts common addresses and trims whitespace', () => {
  assert.equal(isValidEmail('reader@example.com'), true);
  assert.equal(isValidEmail('  first.last+tag@sub.example.co  '), true);
});

test('isValidEmail rejects malformed, empty, and overlong values', () => {
  assert.equal(isValidEmail(''), false);
  assert.equal(isValidEmail('   '), false);
  assert.equal(isValidEmail('reader@example'), false);
  assert.equal(isValidEmail('reader example@example.com'), false);
  assert.equal(isValidEmail('@example.com'), false);
  assert.equal(isValidEmail(`${'a'.repeat(243)}@example.com`), false); // 255 chars
  assert.equal(isValidEmail(`${'a'.repeat(242)}@example.com`), true); // 254 chars
});

test('submitErrorMessage distinguishes timeouts from network failures', () => {
  assert.equal(submitErrorMessage({ name: 'TimeoutError' }), '请求超时了，请稍后再试。');
  assert.equal(submitErrorMessage(Object.assign(new Error('aborted'), { name: 'AbortError' })), '请求超时了，请稍后再试。');
  assert.equal(submitErrorMessage(new TypeError('failed to fetch')), '网络连接失败，请检查网络后再试。');
  assert.equal(submitErrorMessage(null), '网络连接失败，请检查网络后再试。');
});

test('paused subscription copy says the newsletter is being prepared', () => {
  assert.match(SUBSCRIBE_PAUSED_MESSAGE, /准备中/);
  assert.match(SUBSCRIBE_PAUSED_MESSAGE, /暂未开放/);
});

test('normalizeCount floors finite numbers, clamps negatives, and rejects junk', () => {
  assert.equal(normalizeCount(37), 37);
  assert.equal(normalizeCount(0), 0);
  assert.equal(normalizeCount(-3), 0);
  assert.equal(normalizeCount(12.9), 12);
  assert.equal(normalizeCount(Number.NaN), null);
  assert.equal(normalizeCount(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeCount('37'), null);
  assert.equal(normalizeCount(undefined), null);
});
