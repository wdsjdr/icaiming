import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUBSCRIBER_LIMIT,
  extendExpiry,
  getSlotUsage,
  normalizeSubscriptionEmail,
  renewedExpiry,
  signConfirmToken,
  signRenewToken,
  subscriberState,
  verifyConfirmToken,
  verifyRenewToken,
  type SubscriberState,
} from '../src/worker/mail/subscriptions';
import { renderSubscriptionNotice } from '../src/worker/mail/render';

const secret = 'test-subscription-secret';

function flipLast(value: string): string {
  const last = value.slice(-1);
  return value.slice(0, -1) + (last === 'A' ? 'B' : 'A');
}

function makeUsageDb(row: { active: number; pending: number }) {
  let sql = '';
  let binds: unknown[] = [];
  let firstCalls = 0;
  const db = {
    prepare(query: string) {
      sql = query;
      const statement = {
        bind(...args: unknown[]) {
          binds = args;
          return statement;
        },
        async first() {
          firstCalls += 1;
          return row;
        },
      };
      return statement;
    },
  };
  return {
    db: db as unknown as Parameters<typeof getSlotUsage>[0],
    state: () => ({ sql, binds, firstCalls }),
  };
}

test('normalizeSubscriptionEmail trims, lowercases and rejects invalid input', () => {
  assert.equal(normalizeSubscriptionEmail('  Reader@Example.COM  '), 'reader@example.com');
  assert.equal(normalizeSubscriptionEmail('reader@example.com'), 'reader@example.com');
  assert.equal(normalizeSubscriptionEmail(''), null);
  assert.equal(normalizeSubscriptionEmail('   '), null);
  assert.equal(normalizeSubscriptionEmail('not-an-email'), null);
  assert.equal(normalizeSubscriptionEmail('a b@example.com'), null);
  assert.equal(normalizeSubscriptionEmail(`${'x'.repeat(250)}@example.com`), null);
});

test('subscriberState treats unsubscribed first, then active only while unexpired', () => {
  const nowIso = '2026-12-15T10:00:00.000Z';
  const cases: Array<[{ status: string; expires_at?: string | null }, SubscriberState]> = [
    [{ status: 'unsubscribed', expires_at: '2099-01-01T00:00:00.000Z' }, 'unsubscribed'],
    [{ status: 'active', expires_at: '2026-12-15T10:00:00.001Z' }, 'active'],
    [{ status: 'active', expires_at: '2026-12-15T10:00:00.000Z' }, 'expired'],
    [{ status: 'active', expires_at: '2026-12-14T23:59:59.999Z' }, 'expired'],
    [{ status: 'active', expires_at: null }, 'expired'],
    [{ status: 'active' }, 'expired'],
  ];
  for (const [row, expected] of cases) assert.equal(subscriberState(row, nowIso), expected);
});

test('extendExpiry adds days to a valid expiry and falls back to nowMs when invalid', () => {
  assert.equal(
    extendExpiry('2026-12-18T10:00:00.000Z'),
    '2027-01-17T10:00:00.000Z',
  );
  assert.equal(
    extendExpiry('2026-12-18T10:00:00.000Z', 5),
    '2026-12-23T10:00:00.000Z',
  );
  const nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
  assert.equal(extendExpiry('not-a-date', 30, nowMs), '2027-01-14T10:00:00.000Z');
});

test('renewedExpiry extends an unexpired term and recalculates an expired one', () => {
  const now = new Date('2026-12-15T10:00:00.000Z');

  const active = renewedExpiry('2026-12-18T10:00:00.000Z', now);
  assert.deepEqual(active, { expiresAt: '2027-01-17T10:00:00.000Z', extended: true });

  const expired = renewedExpiry('2026-12-14T10:00:00.000Z', now);
  assert.deepEqual(expired, { expiresAt: '2027-01-14T10:00:00.000Z', extended: false });

  const empty = renewedExpiry(null, now);
  assert.deepEqual(empty, { expiresAt: '2027-01-14T10:00:00.000Z', extended: false });

  const undef = renewedExpiry(undefined, now);
  assert.deepEqual(undef, { expiresAt: '2027-01-14T10:00:00.000Z', extended: false });

  const boundary = renewedExpiry('2026-12-15T10:00:00.000Z', now);
  assert.deepEqual(boundary, { expiresAt: '2027-01-14T10:00:00.000Z', extended: false });
});

test('confirm token round-trips and verifies before expiry', async () => {
  const exp = Date.UTC(2026, 11, 16, 10, 0, 0);
  const token = await signConfirmToken(secret, 'reader@example.com', exp);
  assert.match(token, /^[A-Za-z0-9_.-]+$/);
  assert.equal(token.includes('='), false);

  assert.deepEqual(await verifyConfirmToken(secret, token, exp - 1), { email: 'reader@example.com', exp });
  assert.equal(await verifyConfirmToken(secret, token, exp), null);
  assert.equal(await verifyConfirmToken(secret, token, exp + 1), null);
});

test('renew token round-trips and rejects wrong secrets, tampering and junk', async () => {
  const token = await signRenewToken(secret, 'reader@example.com');
  assert.equal(await verifyRenewToken(secret, token), 'reader@example.com');
  assert.equal(await verifyRenewToken('another-secret', token), null);

  const parts = token.split('.');
  const tamperedPayload = [...parts];
  tamperedPayload[2] = flipLast(tamperedPayload[2]);
  assert.equal(await verifyRenewToken(secret, tamperedPayload.join('.')), null);

  const tamperedSignature = [...parts];
  tamperedSignature[3] = flipLast(tamperedSignature[3]);
  assert.equal(await verifyRenewToken(secret, tamperedSignature.join('.')), null);

  for (const junk of ['', 'nope', 'icaiming-sub.renew.only-three', 'icaiming-sub.renew...', 'a.b']) {
    assert.equal(await verifyRenewToken(secret, junk), null);
  }
});

test('typed confirm and renew tokens cannot be mixed across purposes', async () => {
  const exp = Date.UTC(2026, 0, 1);
  const confirm = await signConfirmToken(secret, 'reader@example.com', exp);
  const renew = await signRenewToken(secret, 'reader@example.com');

  assert.equal(await verifyRenewToken(secret, confirm), null);
  assert.equal(await verifyConfirmToken(secret, renew, exp - 1), null);

  // Swapping the purpose segment must break the signature too.
  const parts = confirm.split('.');
  const swapped = [parts[0], 'renew', parts[2], parts[3]].join('.');
  assert.equal(await verifyRenewToken(secret, swapped), null);
});

test('tokens reject expired confirm payloads and empty or malformed secrets', async () => {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0);
  const token = await signConfirmToken(secret, 'reader@example.com', now - 1);
  assert.equal(await verifyConfirmToken(secret, token, now), null);

  assert.equal(await signConfirmToken('', 'reader@example.com', now), '');
  assert.equal(await signConfirmToken('   ', 'reader@example.com', now), '');
  assert.equal(await signRenewToken('', 'reader@example.com'), '');
  assert.equal(await verifyConfirmToken('', token, now), null);
  assert.equal(await verifyRenewToken('', await signRenewToken(secret, 'reader@example.com')), null);
  assert.equal(await verifyConfirmToken(secret, await signConfirmToken('', 'reader@example.com', now), now), null);
});

test('getSlotUsage counts active and pending rows and clamps remaining at zero', async () => {
  const nowIso = '2026-12-15T10:00:00.000Z';

  const ok = makeUsageDb({ active: 10, pending: 5 });
  assert.deepEqual(await getSlotUsage(ok.db, nowIso), {
    limit: SUBSCRIBER_LIMIT,
    active: 10,
    pending: 5,
    remaining: 65,
  });
  assert.equal(ok.state().firstCalls, 1);
  assert.deepEqual(ok.state().binds, [nowIso, nowIso]);
  assert.match(ok.state().sql, /FROM subscribers/);
  assert.match(ok.state().sql, /FROM subscription_reservations/);

  const full = makeUsageDb({ active: 75, pending: 5 });
  assert.deepEqual(await getSlotUsage(full.db, nowIso), {
    limit: SUBSCRIBER_LIMIT,
    active: 75,
    pending: 5,
    remaining: 0,
  });

  const over = makeUsageDb({ active: 90, pending: 10 });
  assert.equal((await getSlotUsage(over.db, nowIso)).remaining, 0);
});

test('renderSubscriptionNotice confirm keeps the paper layout and carries the unsubscribe link', () => {
  const unsubscribeUrl = 'https://www.icaiming.cn/mail/unsubscribe?email=a%40example.com&token=unsub';
  const notice = renderSubscriptionNotice({
    kind: 'confirm',
    link: 'https://www.icaiming.cn/subscribe/confirm?token=abc',
    expiresAt: '2026-12-15T10:00:00.000Z',
    unsubscribeUrl,
  });

  assert.equal(notice.subject, '确认订阅 IC Aiming 的订阅刊');
  assert.ok(notice.preheader.length > 0);
  assert.match(notice.html, /IC AIMING/);
  assert.match(notice.html, /#efede5/);
  assert.match(notice.html, /#fdfcf8/);
  assert.match(notice.html, /#dddcd2/);
  assert.match(notice.html, /border-radius:5px/);
  assert.match(notice.html, /padding-left:46px/);
  assert.match(notice.html, /padding-left:24px/);
  assert.match(notice.html, /font-size:29px/);
  assert.match(notice.html, /line-height:1\.95/);
  assert.match(notice.html, /#4e6550/);
  assert.match(notice.html, /color:#ffffff/);
  assert.match(notice.html, /color-scheme: light/);
  assert.match(notice.html, /@media only screen and \(max-width:620px\)/);
  assert.match(notice.html, /class="preheader"/);
  assert.match(notice.html, /display:none !important/);
  assert.match(notice.html, /这封邮件由系统自动发出，是订阅相关的通知。/);
  assert.match(notice.html, /IC AIMING · SUBSCRIPTION/);
  assert.match(notice.html, /确认订阅/);
  assert.match(notice.html, /新番导视、每日新闻/);
  assert.match(notice.html, /30 天/);
  assert.match(notice.html, /24 小时/);
  assert.equal(/display\s*:\s*(flex|grid)/i.test(notice.html), false);

  assert.ok(notice.html.includes('https://www.icaiming.cn/subscribe/confirm?token=abc'));
  assert.ok(
    notice.html.includes('href="https://www.icaiming.cn/mail/unsubscribe?email=a%40example.com&amp;token=unsub"'),
  );
  assert.ok(notice.html.includes('不想再收到订阅邮件？'));
  assert.equal(notice.html.includes('不想再收到提醒'), false);

  assert.ok(notice.text.includes(notice.subject));
  assert.ok(notice.text.includes('https://www.icaiming.cn/subscribe/confirm?token=abc'));
  assert.ok(notice.text.includes(`不想再收到订阅邮件？退订：${unsubscribeUrl}`));
  assert.ok(notice.text.includes('IC AIMING · SUBSCRIPTION'));
});

test('renderSubscriptionNotice renew-3d shows the Chinese expiry date and buttons', () => {
  const link = 'https://www.icaiming.cn/subscribe/renew?token=renew-token';
  const unsubscribeUrl = 'https://www.icaiming.cn/mail/unsubscribe?email=reader%40example.com&token=unsub-token';
  const notice = renderSubscriptionNotice({
    kind: 'renew-3d',
    link,
    expiresAt: '2026-12-18T02:00:00.000Z',
    unsubscribeUrl,
  });

  assert.equal(notice.subject, '你的订阅刊名额还有 3 天到期');
  assert.match(notice.html, /2026 年 12 月 18 日/);
  assert.match(notice.html, /续订 30 天/);
  assert.match(notice.html, /还有 3 天到期/);
  assert.match(notice.html, /顺延 30 天/);
  assert.match(notice.html, /不想再收到提醒？/);
  assert.ok(notice.html.includes(`href="${link}"`));
  assert.ok(
    notice.html.includes('href="https://www.icaiming.cn/mail/unsubscribe?email=reader%40example.com&amp;token=unsub-token"'),
  );
  assert.ok(notice.text.includes(link));
  assert.ok(notice.text.includes(unsubscribeUrl));
  assert.ok(notice.text.includes('不想再收到提醒'));
  assert.ok(notice.text.includes('2026 年 12 月 18 日'));
});

test('renderSubscriptionNotice renew-1d says tomorrow and omits unsubscribe when not provided', () => {
  const link = 'https://www.icaiming.cn/subscribe/renew?token=renew-token';
  const notice = renderSubscriptionNotice({
    kind: 'renew-1d',
    link,
    expiresAt: '2026-12-16T02:00:00.000Z',
  });

  assert.equal(notice.subject, '你的订阅刊名额明天到期');
  assert.match(notice.html, /2026 年 12 月 16 日/);
  assert.match(notice.html, /明天到期/);
  assert.match(notice.html, /续订 30 天/);
  assert.ok(notice.html.includes(`href="${link}"`));
  assert.equal(notice.html.includes('不想再收到提醒'), false);
  assert.equal(notice.text.includes('不想再收到提醒'), false);
  assert.ok(notice.text.includes(link));
});

test('renderSubscriptionNotice escapes dynamic links and unsubscribe urls everywhere', () => {
  const link = 'https://www.icaiming.cn/subscribe/renew?token=a&b="><script>alert(1)</script>';
  const unsubscribeUrl = 'https://www.icaiming.cn/mail/unsubscribe?email=x%40example.com&token=a"><img src=x>';
  const notice = renderSubscriptionNotice({ kind: 'renew-3d', link, expiresAt: '2026-12-18T02:00:00.000Z', unsubscribeUrl });

  assert.equal(notice.html.includes('<script>'), false);
  assert.equal(notice.html.includes('<img'), false);
  assert.match(notice.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(notice.html, /&quot;&gt;&lt;script&gt;/);
  assert.ok(notice.html.includes('href="https://www.icaiming.cn/mail/unsubscribe?email=x%40example.com&amp;token=a&quot;&gt;&lt;img src=x&gt;"'));
  assert.equal(notice.html.includes('display:flex'), false);
  assert.equal(notice.html.includes('display:grid'), false);
});
