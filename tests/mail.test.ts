import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPassword,
  clearCookie,
  loginBlocked,
  recordLoginFailure,
  resetLoginThrottle,
  sessionCookie,
  signSession,
  verifySession,
} from '../src/worker/mail/auth';
import { parseSubscriberText } from '../src/worker/mail/subscribers';
import { parseAddressList } from '../src/worker/mail/handlers';
import { formatChineseDate, markdownToText, renderLetter } from '../src/worker/mail/render';
import { buildMimeMessage, dotStuff, parseSmtpReplyBuffer, type MailAttachment, type OutgoingMail } from '../src/worker/mail/smtp';

const secret = 'test-session-secret';

function decodePayload(token: string): { v: number; iat: number; exp: number } {
  const payload = token.split('.')[1];
  const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

test('checkPassword compares hashes and rejects empty input', async () => {
  assert.equal(await checkPassword('correct horse', 'correct horse'), true);
  assert.equal(await checkPassword('correct horse', 'wrong horse'), false);
  assert.equal(await checkPassword('', 'correct horse'), false);
  assert.equal(await checkPassword('correct horse', ''), false);
  assert.equal(await checkPassword('', ''), false);
  // Different lengths must not throw or shortcut into a pass.
  assert.equal(await checkPassword('a', 'a'.repeat(200)), false);
});

test('signSession and verifySession round-trip', async () => {
  const token = await signSession(secret, false);
  assert.match(token, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(await verifySession(secret, token), true);
  assert.equal(await verifySession('another-secret', token), false);
});

test('remember sessions last 30 days, plain sessions 12 hours', async () => {
  const now = Date.UTC(2026, 0, 1);
  const remember = decodePayload(await signSession(secret, true, now));
  const plain = decodePayload(await signSession(secret, false, now));

  assert.equal(remember.v, 1);
  assert.equal(remember.iat, now);
  assert.equal(remember.exp - remember.iat, 30 * 24 * 60 * 60 * 1000);
  assert.equal(plain.exp - plain.iat, 12 * 60 * 60 * 1000);
});

test('verifySession rejects tampered payloads, bad signatures, expiry and junk', async () => {
  const token = await signSession(secret, true);
  const [version, payload, signature] = token.split('.');

  const flippedPayload = payload.slice(0, -2) + (payload.endsWith('A') ? 'B' : 'A') + payload.slice(-1);
  assert.equal(await verifySession(secret, `${version}.${flippedPayload}.${signature}`), false);

  const flippedSignature = signature.slice(0, -2) + (signature.endsWith('A') ? 'B' : 'A') + signature.slice(-1);
  assert.equal(await verifySession(secret, `${version}.${payload}.${flippedSignature}`), false);

  const expired = await signSession(secret, false, Date.now() - 24 * 60 * 60 * 1000);
  assert.equal(await verifySession(secret, expired), false);

  for (const junk of ['', 'nope', 'v1', 'v1.only-two', 'v2.abc.def', 'v1....']) {
    assert.equal(await verifySession(secret, junk), false);
  }
  assert.equal(await verifySession('', token), false);
});

test('session cookies carry the right flags', () => {
  const short = sessionCookie('abc', false, false);
  assert.match(short, /^icaiming_mail=abc;/);
  assert.match(short, /Path=\/mail/);
  assert.match(short, /HttpOnly/);
  assert.match(short, /SameSite=Lax/);
  assert.doesNotMatch(short, /Max-Age/);
  assert.doesNotMatch(short, /Secure/);

  const remembered = sessionCookie('abc', true, true);
  assert.match(remembered, /Max-Age=2592000/);
  assert.match(remembered, /Secure/);

  const cleared = clearCookie(true);
  assert.match(cleared, /^icaiming_mail=;/);
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /Secure/);
  assert.match(cleared, /Path=\/mail/);
});

test('parseSubscriberText handles plain lines, pairs and a CSV header', () => {
  const plain = parseSubscriberText('a@example.com\nb@example.com\n');
  assert.deepEqual(plain.rows, [
    { email: 'a@example.com', name: '' },
    { email: 'b@example.com', name: '' },
  ]);
  assert.deepEqual(plain.invalid, []);

  const pairs = parseSubscriberText('A@Example.com, 读者\nb@example.com,Bee');
  assert.deepEqual(pairs.rows, [
    { email: 'a@example.com', name: '读者' },
    { email: 'b@example.com', name: 'Bee' },
  ]);

  const csv = parseSubscriberText('name,email\n"Reader, One",one@example.com\nTwo,two@example.com');
  assert.deepEqual(csv.rows, [
    { email: 'one@example.com', name: 'Reader, One' },
    { email: 'two@example.com', name: 'Two' },
  ]);
});

test('parseSubscriberText dedupes, normalises and reports invalid lines', () => {
  const parsed = parseSubscriberText('a@example.com\nA@EXAMPLE.COM\nnot-an-email\n\nb@example.com');
  assert.deepEqual(parsed.rows, [
    { email: 'a@example.com', name: '' },
    { email: 'b@example.com', name: '' },
  ]);
  assert.deepEqual(parsed.invalid, ['not-an-email']);

  const longLine = `${'x'.repeat(250)}@example.com`;
  const long = parseSubscriberText(longLine);
  assert.equal(long.rows.length, 0);
  assert.equal(long.invalid.length, 1);

  const manyInvalid = parseSubscriberText(Array.from({ length: 30 }, (_, index) => `bad-${index}`).join('\n'));
  assert.equal(manyInvalid.invalid.length, 20);
});

test('parseAddressList understands plain and angled addresses', () => {
  assert.deepEqual(parseAddressList('a@b.com, Name <c@d.com>'), [
    { name: '', email: 'a@b.com' },
    { name: 'Name', email: 'c@d.com' },
  ]);
  assert.deepEqual(parseAddressList(''), []);
  assert.deepEqual(parseAddressList('  ,  '), []);

  const ten = Array.from({ length: 10 }, (_, index) => `user${index}@example.com`).join(',');
  assert.equal(parseAddressList(ten).length, 10);
  assert.throws(() => parseAddressList(`${ten},extra@example.com`), /10/);
  assert.throws(() => parseAddressList('not-an-email'), /邮箱地址不正确/);
});

test('login throttle blocks after five failures and resets cleanly', () => {
  resetLoginThrottle();
  const ip = '203.0.113.9';
  assert.equal(loginBlocked(ip).blocked, false);

  for (let attempt = 0; attempt < 5; attempt += 1) recordLoginFailure(ip);
  assert.equal(loginBlocked(ip).blocked, true);
  assert.ok(loginBlocked(ip).retryAfter > 0);

  const sixth = recordLoginFailure(ip);
  assert.equal(sixth.blocked, true);
  assert.ok(sixth.retryAfter > 0);

  resetLoginThrottle();
  assert.equal(loginBlocked(ip).blocked, false);
  assert.equal(recordLoginFailure(ip).blocked, false);
});

test('formatChineseDate prints the Shanghai date with spaces', () => {
  assert.equal(formatChineseDate(new Date('2026-12-14T02:00:00Z')), '2026 年 12 月 14 日');
  // 17:00 UTC is already the next day in Shanghai.
  assert.equal(formatChineseDate(new Date('2026-12-14T17:30:00Z')), '2026 年 12 月 15 日');
});

test('renderLetter keeps the house layout and escapes every text slot', () => {
  const letter = renderLetter({
    subject: '<script>alert(1)</script>',
    body: '第一段\n\n第二段，包含 **强调** 与 [链接](https://icaiming.cn)。\n\n> 一句引用',
    signature: 'Aiming',
    date: '2026 年 12 月 14 日',
  });

  assert.match(letter.html, /IC AIMING/);
  assert.match(letter.html, /#efede5/);
  assert.match(letter.html, /border-radius:5px/);
  assert.match(letter.html, /<p style="/);
  assert.match(letter.html, /class="preheader"/);
  assert.match(letter.html, /display:none !important/);
  assert.match(letter.html, /@media only screen and \(max-width:620px\)/);
  assert.match(letter.html, /color-scheme: light/);
  assert.match(letter.html, /letter-spacing:\.34em/);
  assert.match(letter.html, /text-underline-offset:3px/);
  assert.match(letter.html, /border-left:2px solid #c9cbbd/);

  // The subject is escaped, never parsed as markup.
  assert.equal(letter.html.includes('<script>'), false);
  assert.match(letter.html, /&lt;script&gt;/);
  assert.equal(letter.html.includes('{{'), false);

  // Preheader falls back to the first line of the letter and stays hidden plain text.
  assert.match(letter.preheader, /^第一段/);
  assert.match(letter.html, /<div class="preheader">第一段<\/div>/);

  assert.equal(letter.date, '2026 年 12 月 14 日');
  assert.match(letter.text, /第二段/);
  assert.match(letter.text, /ICAIMING\.CN/);
  assert.match(letter.text, /这封信由我本人发出/);
  assert.equal(letter.text.includes('**'), false);
  assert.equal(letter.text.includes('#'), false);
});

test('renderLetter names today in Chinese when no date is given', () => {
  const letter = renderLetter({ subject: '无日期', body: '正文' });
  assert.match(letter.date, /^\d{4} 年 \d{1,2} 月 \d{1,2} 日$/);
  assert.ok(letter.html.includes(letter.date));
});

test('renderLetter turns the native date input into the Chinese letter date', () => {
  const letter = renderLetter({ subject: '日期', body: '正文', date: '2026-12-14' });
  assert.equal(letter.date, '2026 年 12 月 14 日');
  assert.ok(letter.html.includes(letter.date));
});

test('markdownToText flattens headings, lists, quotes and links', () => {
  assert.equal(markdownToText('# 标题'), '标题');
  assert.equal(markdownToText('- 一\n- 二'), '一\n二');
  assert.equal(markdownToText('1. 先\n2. 后'), '先\n后');
  assert.equal(markdownToText('> 引用一句话'), '引用一句话');
  assert.equal(markdownToText('看 [这个链接](https://icaiming.cn/a)。'), '看 这个链接（https://icaiming.cn/a）。');
  assert.equal(markdownToText('**粗** 与 *斜*'), '粗 与 斜');
  assert.equal(markdownToText('```js\nconst a = 1;\n```'), 'const a = 1;');
  assert.equal(markdownToText('![图](https://icaiming.cn/a.png) 说明'), '图 说明');
});

function sampleMail(overrides: Partial<OutgoingMail> = {}): OutgoingMail {
  return {
    from: { name: 'Aiming', email: 'admin@icaiming.cn' },
    to: ['reader@example.com'],
    subject: '一封冬天的信',
    html: '<p>正文</p>',
    text: '正文',
    ...overrides,
  };
}

test('buildMimeMessage picks multipart/alternative without attachments', () => {
  const built = buildMimeMessage(sampleMail());
  assert.match(built.raw, /Content-Type: multipart\/alternative; boundary="/);
  assert.equal(built.raw.includes('multipart/mixed'), false);
  assert.match(built.raw, /From: "Aiming" <admin@icaiming\.cn>/);
  assert.match(built.raw, /Subject: =\?UTF-8\?B\?/);
  assert.match(built.raw, /MIME-Version: 1\.0/);
  assert.match(built.raw, /X-Mailer: IC Aiming Mail Desk/);
  assert.match(built.raw, /^Date: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000$/m);
  assert.match(built.messageId, /^<[^<>@]+@icaiming\.cn>$/);
  assert.ok(built.raw.includes(`Message-ID: ${built.messageId}`));
  assert.equal(built.bytes, new TextEncoder().encode(built.raw).length);
});

test('buildMimeMessage leaves plain ASCII subjects and addresses alone', () => {
  const built = buildMimeMessage(
    sampleMail({ subject: 'A short note', from: { name: 'Cai Ming', email: 'admin@icaiming.cn' } }),
  );
  assert.match(built.raw, /Subject: A short note\r\n/);
  assert.match(built.raw, /From: "Cai Ming" <admin@icaiming\.cn>/);
});

test('buildMimeMessage wraps attachments in multipart/mixed with encoded names', () => {
  const attachments: MailAttachment[] = [
    { filename: '年报 2026.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('pdf').toString('base64') },
    { filename: 'photo.png', contentType: 'image/png', contentBase64: Buffer.from('png').toString('base64') },
  ];
  const built = buildMimeMessage(sampleMail({ attachments }));

  assert.match(built.raw, /Content-Type: multipart\/mixed; boundary="/);
  assert.match(built.raw, /Content-Type: multipart\/alternative; boundary="/);
  assert.equal(built.raw.split('Content-Disposition: attachment;').length - 1, 2);
  assert.match(built.raw, /filename="attachment-1"/);
  assert.match(built.raw, new RegExp(`filename\\*=UTF-8''${encodeURIComponent('年报 2026.pdf')}`));
  assert.match(built.raw, /Content-Type: application\/pdf; name="attachment-1"/);
  // text and html both survive inside the alternative part
  assert.equal(built.raw.split('Content-Type: text/plain; charset=utf-8').length - 1, 1);
  assert.equal(built.raw.split('Content-Type: text/html; charset=utf-8').length - 1, 1);
});

test('buildMimeMessage keeps BCC out of the message and the bytes honest', () => {
  const built = buildMimeMessage(sampleMail({ bcc: ['hidden@example.com'], cc: ['cc@example.com'] }));
  assert.equal(built.raw.includes('hidden@example.com'), false);
  assert.equal(/^Bcc:/im.test(built.raw), false);
  assert.match(built.raw, /^Cc: cc@example\.com$/m);
  assert.equal(built.bytes, Buffer.byteLength(built.raw, 'utf8'));
});

test('buildMimeMessage encodes long subjects in 45-byte base64 words', () => {
  const long = '冬天的信'.repeat(20);
  const built = buildMimeMessage(sampleMail({ subject: long }));
  const words = built.raw.split('\r\n').filter((line) => line.startsWith('Subject:') || line.startsWith(' =?UTF-8'));
  const encoded = words.join('').replace(/^Subject: /, '');
  const chunks = encoded.match(/=\?UTF-8\?B\?[^?]+\?=/g) ?? [];
  assert.ok(chunks.length > 1);
  const decoded = chunks.map((chunk) => Buffer.from(chunk.slice(10, -2), 'base64').toString('utf8')).join('');
  assert.equal(decoded, long);
  for (const chunk of chunks) assert.ok(chunk.length <= 75);
});

test('dotStuff doubles leading dots and normalises line endings', () => {
  assert.equal(dotStuff('.a\r\n..b\nc'), '..a\r\n...b\r\nc\r\n');
  const built = buildMimeMessage(sampleMail());
  for (const line of built.raw.split('\r\n')) assert.equal(line.startsWith('.'), false);
});

test('dotStuff handles empty input, lone CR and a trailing newline', () => {
  assert.equal(dotStuff(''), '\r\n');
  assert.equal(dotStuff('a\rb'), 'a\r\nb\r\n');
  assert.equal(dotStuff('a\n\n.b\n'), 'a\r\n\r\n..b\r\n');
});

test('buildMimeMessage wraps attachment base64 at 76 columns without trailing newlines', () => {
  const raw = 'icaiming attachment payload '.repeat(8);
  const attachment: MailAttachment = {
    filename: 'note.txt',
    contentType: 'text/plain',
    contentBase64: Buffer.from(raw, 'utf8').toString('base64'),
  };
  const built = buildMimeMessage(sampleMail({ attachments: [attachment] }));
  const lines = built.raw.split('\r\n');
  const body = lines.filter((line) => /^[A-Za-z0-9+/=]+$/.test(line));
  assert.ok(body.length > 1);
  for (const line of body) assert.ok(line.length <= 76);
  assert.equal(body.join('').includes(attachment.contentBase64), true);
});

test('parseSmtpReplyBuffer handles single, multi-line, partial and pipelined replies', () => {
  assert.deepEqual(parseSmtpReplyBuffer('250 OK\r\n'), { reply: '250 OK\r\n', rest: '' });
  assert.deepEqual(parseSmtpReplyBuffer('220 hi\n'), { reply: '220 hi\n', rest: '' });

  const multi = '250-smtp.resend.com\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 41943040\r\n';
  assert.deepEqual(parseSmtpReplyBuffer(multi), { reply: multi, rest: '' });

  assert.equal(parseSmtpReplyBuffer('250-AUTH PLAIN\r\n'), null);
  assert.equal(parseSmtpReplyBuffer('250-AUTH PLAIN\r\n250'), null);
  assert.equal(parseSmtpReplyBuffer(''), null);
  assert.equal(parseSmtpReplyBuffer('garbage\r\n'), null);

  assert.deepEqual(parseSmtpReplyBuffer('250 first\r\n354 go ahead\r\n'), {
    reply: '250 first\r\n',
    rest: '354 go ahead\r\n',
  });
});
