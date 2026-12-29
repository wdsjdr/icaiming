import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedPublicOrigin } from '../src/worker/shared';

test('public site origins stay valid when the Worker is reached through the CDN origin host', () => {
  const originRequest = new Request('https://origin.icaiming.cn/api/subscribe');
  assert.equal(isAllowedPublicOrigin(originRequest, null), true);
  assert.equal(isAllowedPublicOrigin(originRequest, 'https://www.icaiming.cn'), true);
  assert.equal(isAllowedPublicOrigin(originRequest, 'https://icaiming.cn'), true);
  assert.equal(isAllowedPublicOrigin(originRequest, 'https://origin.icaiming.cn'), true);
  assert.equal(isAllowedPublicOrigin(originRequest, 'https://evil.example'), false);

  const localRequest = new Request('http://127.0.0.1:4321/api/contact');
  assert.equal(isAllowedPublicOrigin(localRequest, 'http://127.0.0.1:4321'), true);
  assert.equal(isAllowedPublicOrigin(localRequest, 'https://www.icaiming.cn'), true);
});
