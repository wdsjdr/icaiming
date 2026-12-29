// The /mail desk: one Worker handler for the page shell, its two static assets, the JSON API
// and the unsubscribe landing page. Sending goes through ./smtp, rendering through ./render.

import type { Env } from '../../server/r2';
import { isAllowedPublicOrigin, type Handler } from '../shared';
import { renderLetter } from './render';
import { sendMail, SmtpError, type MailAttachment } from './smtp';
import {
  checkPassword,
  clearCookie,
  clearLoginFailures,
  loginBlocked,
  recordLoginFailure,
  sessionCookie,
  signSession,
  verifySession,
  verifyUnsubscribeToken,
  SESSION_COOKIE_NAME,
} from './auth';
import { mailPage } from './page';
import {
  countSubscribers,
  deleteSubscriber,
  EMAIL_PATTERN,
  escapeCsvField,
  exportRows,
  importSubscribers,
  listAllEmails,
  listSubscribers,
  markUnsubscribed,
  parseSubscriberText,
  setSubscriberStatus,
  type SubscriberStatus,
} from './subscribers';
import { getSlotUsage } from './subscriptions';

const ROBOTS = 'noindex, nofollow';
const PAGE_CSP = "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self' data:; base-uri 'none'; form-action 'self'; object-src 'none'";
const MAX_BODY_BYTES = 1_000_000;
const MAX_SEND_BYTES = 16_000_000;
const MAX_IMPORT_TEXT_BYTES = 500_000;
const MAX_DRAFT_BYTES = 200_000;
const MAX_ADDRESSES = 10;
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_BYTES = 10 * 1024 * 1024;
const MAX_SUBJECT_LENGTH = 200;
const MAX_BODY_TEXT_LENGTH = 20_000;
const MAX_SIGNATURE_LENGTH = 200;
const MAX_DATE_LENGTH = 40;
const MAX_PREHEADER_LENGTH = 200;
const MAX_ERROR_LENGTH = 300;

const ATTACHMENT_TYPE_PATTERN =
  /^(?:application\/pdf|image\/png|image\/jpeg|image\/gif|image\/webp|text\/plain|text\/csv|application\/zip|application\/msword|application\/vnd\.openxmlformats-officedocument\.[a-z0-9.+-]+)$/;


class MailError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS, ...extra };
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: apiHeaders(extra) });
}

function fail(message: string, status: number, code?: string, extra: Record<string, string> = {}): Response {
  return json(code ? { error: message, code } : { error: message }, status, extra);
}

function html(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS, ...extra },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: allow, 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS },
  });
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

async function isAuthed(request: Request, env: Env): Promise<boolean> {
  const secret = env.MAIL_SESSION_SECRET;
  if (!secret) return false;
  const value = readCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!value) return false;
  return verifySession(secret, value);
}

async function readJsonBody<T>(request: Request, maxBytes = MAX_BODY_BYTES): Promise<T> {
  const raw = await request.text();
  if (raw.length > maxBytes) throw new MailError(413, '请求内容过大', 'BODY_TOO_LARGE');
  if (!raw.trim()) throw new MailError(400, '请求内容为空', 'BAD_JSON');
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new MailError(400, '请求格式不正确', 'BAD_JSON');
  }
}

function requiredField(value: unknown, max: number, label: string, code: string): string {
  const text = typeof value === 'string' ? value : '';
  if (!text.trim()) throw new MailError(400, `${label}不能为空`, code);
  if (text.length > max) throw new MailError(400, `${label}过长（上限 ${max} 字）`, code);
  return text;
}

function optionalField(value: unknown, max: number, label: string, code: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new MailError(400, `${label}格式不正确`, code);
  const text = value.trim();
  if (text.length > max) throw new MailError(400, `${label}过长（上限 ${max} 字）`, code);
  return text;
}

// Accepts "a@b.com, c@d.com" or an array of the same, then hands it to parseAddressList.
function addressInput(value: unknown): string {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join(', ');
  return typeof value === 'string' ? value : '';
}

function base64Bytes(value: string): number {
  const clean = value.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

// Attachments arrive inline as base64; anything outside the whitelist rides as octet-stream.
function readAttachments(value: unknown): MailAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MailError(400, '附件格式不正确', 'BAD_ATTACHMENTS');
  if (value.length > MAX_ATTACHMENTS) {
    throw new MailError(400, `附件过多（上限 ${MAX_ATTACHMENTS} 个）`, 'TOO_MANY_ATTACHMENTS');
  }

  const attachments: MailAttachment[] = [];
  let total = 0;
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MailError(400, '附件格式不正确', 'BAD_ATTACHMENTS');
    }
    const record = item as Record<string, unknown>;
    const contentBase64 = typeof record.contentBase64 === 'string' ? record.contentBase64.replace(/\s+/g, '') : '';
    if (!contentBase64) throw new MailError(400, '附件内容为空', 'BAD_ATTACHMENT');

    const size = base64Bytes(contentBase64);
    if (size > MAX_ATTACHMENT_BYTES) throw new MailError(413, '单个附件过大（上限 10MB）', 'ATTACHMENT_TOO_LARGE');
    total += size;
    if (total > MAX_ATTACHMENTS_BYTES) throw new MailError(413, '附件总大小过大（上限 10MB）', 'ATTACHMENTS_TOO_LARGE');

    const rawName = typeof record.filename === 'string' ? record.filename : '';
    const filename = rawName.replace(/[\r\n"\\/\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
      || `attachment-${index + 1}`;
    const rawType = typeof record.contentType === 'string' ? record.contentType.trim().toLowerCase() : '';
    const contentType = ATTACHMENT_TYPE_PATTERN.test(rawType) ? rawType : 'application/octet-stream';

    attachments.push({ filename, contentType, contentBase64 });
  }
  return attachments;
}


// Writes from the desk UI are same-origin JSON only; a cross-site form post is rejected here.
function writeGuard(request: Request): Response | null {
  const origin = request.headers.get('Origin');
  if (!isAllowedPublicOrigin(request, origin)) return fail('来源不被允许', 403, 'BAD_ORIGIN');
  if (request.method === 'POST') {
    const type = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return fail('请求格式不正确', 415, 'BAD_CONTENT_TYPE');
  }
  return null;
}

// Shared with the future send pipeline: "a@b.com, Name <c@d.com>" -> [{name,email}], max 10.
export function parseAddressList(input: string): { name: string; email: string }[] {
  const raw = String(input ?? '').trim();
  if (!raw) return [];

  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let brackets = 0;
  for (const char of raw) {
    if (char === '"') quoted = !quoted;
    else if (char === '<') brackets += 1;
    else if (char === '>') brackets = Math.max(0, brackets - 1);
    if (char === ',' && !quoted && brackets === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);

  const addresses: { name: string; email: string }[] = [];
  for (const part of parts) {
    const value = part.trim();
    if (!value) continue;
    if (addresses.length >= MAX_ADDRESSES) throw new MailError(400, `收件人过多（上限 ${MAX_ADDRESSES} 个）`, 'TOO_MANY_RECIPIENTS');

    const angled = /^(.*)<([^>]+)>\s*$/.exec(value);
    let email = value;
    let name = '';
    if (angled) {
      name = angled[1].trim().replace(/^"(.*)"$/, '$1').trim();
      email = angled[2].trim();
    }
    email = email.toLowerCase();
    if (!EMAIL_PATTERN.test(email)) throw new MailError(400, `邮箱地址不正确：${value}`, 'BAD_ADDRESS');
    addresses.push({ name, email });
  }
  return addresses;
}

interface LoginBody {
  password?: unknown;
  remember?: unknown;
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (!env.MAIL_DESK_PASSWORD || !env.MAIL_SESSION_SECRET) return fail('邮件台尚未配置', 503, 'MAIL_UNAVAILABLE');

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const blocked = loginBlocked(ip);
  if (blocked.blocked) return fail('尝试次数过多，请稍后再试', 429, 'THROTTLED', { 'Retry-After': String(blocked.retryAfter) });

  const body = await readJsonBody<LoginBody>(request);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) return fail('请输入密码', 400, 'BAD_REQUEST');

  const ok = await checkPassword(password, env.MAIL_DESK_PASSWORD);
  if (!ok) {
    const result = recordLoginFailure(ip);
    const extra: Record<string, string> = result.blocked ? { 'Retry-After': String(result.retryAfter) } : {};
    return fail('密码不正确', 401, undefined, extra);
  }

  clearLoginFailures(ip);
  const remember = body.remember === true;
  const value = await signSession(env.MAIL_SESSION_SECRET, remember);
  const secure = new URL(request.url).protocol === 'https:';
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(value, remember, secure) });
}

function handleLogout(request: Request): Response {
  const secure = new URL(request.url).protocol === 'https:';
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(secure) });
}

async function handleSession(request: Request, env: Env): Promise<Response> {
  if (await isAuthed(request, env)) return json({ ok: true });
  return fail('未登录', 401);
}

async function handleHealth(env: Env): Promise<Response> {
  return json({
    ok: true,
    db: Boolean(env.MAIL_DB),
    smtp: Boolean(env.RESEND_SMTP_KEY),
    password: Boolean(env.MAIL_DESK_PASSWORD),
    from: {
      admin: env.MAIL_FROM_ADMIN ?? 'admin@icaiming.cn',
      letter: env.MAIL_FROM_LETTER ?? 'letter@icaiming.cn',
    },
  });
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

async function handleSubscriberList(env: Env, url: URL): Promise<Response> {
  const statusParam = (url.searchParams.get('status') ?? '').trim();
  const status =
    statusParam === 'active' || statusParam === 'expired' || statusParam === 'unsubscribed' ? statusParam : undefined;
  const page = intParam(url.searchParams.get('page'), 1, 1, 10_000);
  const pageSize = intParam(url.searchParams.get('pageSize'), 50, 1, 100);
  const now = new Date();
  const nowIso = now.toISOString();

  const list = await listSubscribers(env.MAIL_DB, {
    q: url.searchParams.get('q') ?? '',
    status,
    page,
    pageSize,
    nowIso,
  });
  const counts = await countSubscribers(env.MAIL_DB, nowIso);
  const slots = await getSlotUsage(env.MAIL_DB, nowIso);
  return json({ items: list.items, total: list.total, page: list.page, pageSize: list.pageSize, slots, counts });
}

async function handleSubscriberImport(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{ text?: unknown; source?: unknown }>(request);
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) return fail('请输入要导入的内容', 400, 'BAD_REQUEST');
  if (text.length > MAX_IMPORT_TEXT_BYTES) return fail('导入内容过大（上限 500KB）', 413, 'IMPORT_TOO_LARGE');

  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim().slice(0, 40) : 'import';
  const parsed = parseSubscriberText(text);
  const nowIso = new Date().toISOString();
  const result = await importSubscribers(env.MAIL_DB, parsed.rows, source, nowIso, parsed.invalid);
  return json({
    added: result.added,
    skipped: result.skipped,
    invalid: result.invalid,
    full: result.full,
    total: parsed.rows.length,
  });
}

async function handleSubscriberStatus(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{ id?: unknown; status?: unknown }>(request);
  const id = typeof body.id === 'number' ? body.id : Number.parseInt(String(body.id ?? ''), 10);
  if (!Number.isInteger(id) || id <= 0) return fail('订阅者不存在', 400, 'BAD_ID');
  const status = body.status === 'active' || body.status === 'unsubscribed' ? (body.status as SubscriberStatus) : null;
  if (!status) return fail('状态不正确', 400, 'BAD_STATUS');

  const outcome = await setSubscriberStatus(env.MAIL_DB, id, status, new Date().toISOString());
  if (outcome === 'full') return fail('订阅名额已满，暂时无法恢复这个订阅。', 409, 'SUBSCRIPTION_FULL');
  if (outcome === 'not-found') return fail('订阅者不存在', 404, 'NOT_FOUND');
  return json({ ok: true });
}

async function handleSubscriberDelete(env: Env, rawId: string): Promise<Response> {
  const id = Number.parseInt(rawId, 10);
  if (!Number.isInteger(id) || id <= 0) return fail('订阅者不存在', 400, 'BAD_ID');
  const changes = await deleteSubscriber(env.MAIL_DB, id);
  if (!changes) return fail('订阅者不存在', 404, 'NOT_FOUND');
  return json({ ok: true });
}

async function handleSubscriberExport(env: Env, nowIso: string): Promise<Response> {
  const rows = await exportRows(env.MAIL_DB, nowIso);
  const lines = ['email,name,status,expires_at,created_at'];
  for (const row of rows) {
    lines.push([row.email, row.name, row.status, row.expires_at ?? '', row.created_at].map(escapeCsvField).join(','));
  }
  const date = new Date().toISOString().slice(0, 10);
  return new Response(`\uFEFF${lines.join('\r\n')}\r\n`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="subscribers-${date}.csv"`,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': ROBOTS,
    },
  });
}

interface DraftRow {
  id: string;
  payload: string;
  updated_at: string;
}

function draftSummary(row: DraftRow): { id: string; subject: string; to: string; updatedAt: string } | null {
  try {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const subject = typeof payload.subject === 'string' ? payload.subject : '';
    const to = Array.isArray(payload.to)
      ? payload.to.filter((item): item is string => typeof item === 'string').join(', ')
      : typeof payload.to === 'string'
        ? payload.to
        : '';
    return { id: row.id, subject, to, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

async function handleDraftList(env: Env): Promise<Response> {
  const result = await env.MAIL_DB.prepare('SELECT id,payload,updated_at FROM drafts ORDER BY updated_at DESC LIMIT 200').all<DraftRow>();
  const items: { id: string; subject: string; to: string; updatedAt: string }[] = [];
  for (const row of result.results ?? []) {
    const summary = draftSummary(row);
    if (summary) items.push(summary);
  }
  return json({ items });
}

async function handleDraftSave(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{ id?: unknown; payload?: unknown }>(request);
  const payload = body.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('草稿内容不正确', 400, 'BAD_PAYLOAD');

  // Attachments are bytes, not text: they never go into the draft table.
  let draft: unknown = payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'attachments' in payload) {
    draft = { ...(payload as Record<string, unknown>) };
    delete (draft as Record<string, unknown>).attachments;
  }

  const serialized = JSON.stringify(draft);
  if (serialized.length > MAX_DRAFT_BYTES) return fail('草稿内容过大（上限 200KB）', 413, 'DRAFT_TOO_LARGE');

  const id = typeof body.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.id) ? body.id : crypto.randomUUID();
  const updatedAt = new Date().toISOString();
  await env.MAIL_DB
    .prepare('INSERT INTO drafts (id,payload,updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at')
    .bind(id, serialized, updatedAt)
    .run();
  return json({ id, updatedAt });
}

async function handleDraftGet(env: Env, id: string): Promise<Response> {
  const row = await env.MAIL_DB.prepare('SELECT id,payload,updated_at FROM drafts WHERE id = ?').bind(id).first<DraftRow>();
  if (!row) return fail('草稿不存在', 404, 'NOT_FOUND');
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }
  return json({ id: row.id, payload, updatedAt: row.updated_at });
}

async function handleDraftDelete(env: Env, id: string): Promise<Response> {
  const result = await env.MAIL_DB.prepare('DELETE FROM drafts WHERE id = ?').bind(id).run();
  if (!(result.meta?.changes ?? 0)) return fail('草稿不存在', 404, 'NOT_FOUND');
  return json({ ok: true });
}

async function handlePreview(request: Request): Promise<Response> {
  const body = await readJsonBody<Record<string, unknown>>(request);
  const subject = requiredField(body.subject, MAX_SUBJECT_LENGTH, '主题', 'BAD_SUBJECT');
  const content = requiredField(body.body, MAX_BODY_TEXT_LENGTH, '正文', 'BAD_BODY');
  const signature = optionalField(body.signature, MAX_SIGNATURE_LENGTH, '署名', 'BAD_SIGNATURE');
  const date = optionalField(body.date, MAX_DATE_LENGTH, '日期', 'BAD_DATE');
  const preheader = optionalField(body.preheader, MAX_PREHEADER_LENGTH, '摘要', 'BAD_PREHEADER');

  const letter = renderLetter({ subject, body: content, signature, date, preheader });
  return json({ html: letter.html, text: letter.text, preheader: letter.preheader, date: letter.date });
}

async function recordSent(
  env: Env,
  id: string,
  recipients: string,
  subject: string,
  status: 'sent' | 'failed',
  error: string | null,
  createdAt: string,
): Promise<void> {
  await env.MAIL_DB
    .prepare('INSERT INTO sent_mail (id,recipients,subject,status,error,created_at) VALUES (?,?,?,?,?,?)')
    .bind(id, recipients, subject, status, error, createdAt)
    .run();
}

async function handleSend(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<Record<string, unknown>>(request, MAX_SEND_BYTES);

  const identity = body.identity === 'admin' ? 'admin' : body.identity === 'letter' ? 'letter' : null;
  if (!identity) throw new MailError(400, '请选择发件身份', 'BAD_IDENTITY');

  const to = parseAddressList(addressInput(body.to)).map((address) => address.email);
  if (!to.length) throw new MailError(400, '请填写收件人', 'BAD_TO');
  const cc = parseAddressList(addressInput(body.cc)).map((address) => address.email);
  const bcc = parseAddressList(addressInput(body.bcc)).map((address) => address.email);

  const subject = requiredField(body.subject, MAX_SUBJECT_LENGTH, '主题', 'BAD_SUBJECT');
  const content = requiredField(body.body, MAX_BODY_TEXT_LENGTH, '正文', 'BAD_BODY');
  const signature = optionalField(body.signature, MAX_SIGNATURE_LENGTH, '署名', 'BAD_SIGNATURE');
  const date = optionalField(body.date, MAX_DATE_LENGTH, '日期', 'BAD_DATE');
  const preheader = optionalField(body.preheader, MAX_PREHEADER_LENGTH, '摘要', 'BAD_PREHEADER');
  const attachments = readAttachments(body.attachments);

  const from = identity === 'admin'
    ? { name: 'Aiming', email: env.MAIL_FROM_ADMIN ?? 'admin@icaiming.cn' }
    : { name: 'IC Aiming', email: env.MAIL_FROM_LETTER ?? 'letter@icaiming.cn' };

  const letter = renderLetter({ subject, body: content, signature, date, preheader });

  const id = crypto.randomUUID();
  const recipients = [...to, ...cc, ...bcc].join(', ');
  const createdAt = new Date().toISOString();

  try {
    const sent = await sendMail(env, {
      from,
      to,
      cc,
      bcc,
      subject,
      html: letter.html,
      text: letter.text,
      attachments,
    });
    try {
      await recordSent(env, id, recipients, subject, 'sent', null, createdAt);
    } catch (error) {
      // The letter is already out; a bookkeeping failure must not turn into a 502.
      console.error('[mail] sent_mail 记录失败', error);
    }
    return json({ ok: true, id, messageId: sent.messageId });
  } catch (error) {
    const secret = env.RESEND_SMTP_KEY ?? '';
    const redact = (value: string): string => (secret ? value.split(secret).join('***') : value);
    const rawReason = redact(error instanceof SmtpError ? error.message : '');
    const stored = (rawReason || '发送时出现未知错误').slice(0, MAX_ERROR_LENGTH);
    try {
      await recordSent(env, id, recipients, subject, 'failed', stored, createdAt);
    } catch {
      // A failed audit row must not mask the send failure itself.
    }
    const reason = (rawReason || '发信服务器暂时没有响应').slice(0, MAX_ERROR_LENGTH);
    return fail(`发送失败：${reason}`, 502, 'SEND_FAILED');
  }
}

async function handleSentList(env: Env, url: URL): Promise<Response> {
  const limit = intParam(url.searchParams.get('limit'), 30, 1, 100);
  const result = await env.MAIL_DB
    .prepare('SELECT id,recipients,subject,status,error,created_at FROM sent_mail ORDER BY created_at DESC LIMIT ?')
    .bind(limit)
    .all<{ id: string; recipients: string; subject: string; status: string; error: string | null; created_at: string }>();
  return json({
    items: (result.results ?? []).map((row) => ({
      id: row.id,
      recipients: row.recipients,
      subject: row.subject,
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
    })),
  });
}

function unsubscribePage(title: string, message: string, status = 200): Response {
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} — IC Aiming</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #efede5; color: #2f352e; font-family: "Avenir Next", "Segoe UI", "PingFang SC", sans-serif; }
  main { max-width: 30rem; margin: 2rem; padding: 2.5rem; background: #fdfcf8; border: 1px solid #dddcd2; }
  h1 { margin: 0 0 0.75rem; font-family: Iowan Old Style, Palatino, "Noto Serif CJK SC", Songti SC, SimSun, serif; font-size: 1.5rem; }
  p { margin: 0 0 0.5rem; line-height: 1.7; }
  a { color: #4e6550; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${message}</p>
<p><a href="/">回到 icaiming.cn</a></p>
</main>
</body>
</html>`;
  return html(body, status, { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" });
}

async function handleUnsubscribe(request: Request, env: Env, url: URL): Promise<Response> {
  const secret = env.MAIL_SESSION_SECRET;
  const token = (url.searchParams.get('token') ?? '').trim();
  if (!secret || !token) return unsubscribePage('链接无效', '这个退订链接不完整，或者邮件台还没有配置好。', 400);

  const explicitEmail = (url.searchParams.get('email') ?? '').trim().toLowerCase();
  let email = '';

  if (explicitEmail && EMAIL_PATTERN.test(explicitEmail)) {
    if (await verifyUnsubscribeToken(secret, explicitEmail, token)) email = explicitEmail;
  } else {
    // Tokens are HMACs, so the address has to be recovered by matching against the book.
    for (const row of await listAllEmails(env.MAIL_DB)) {
      if (await verifyUnsubscribeToken(secret, row.email, token)) {
        email = row.email;
        break;
      }
    }
  }

  if (!email) return unsubscribePage('链接无效', '这个退订链接无法识别，可能已经过期。', 400);
  const changed = await markUnsubscribed(env.MAIL_DB, email);
  if (!changed) {
    // A pending signup has a reservation but no subscriber row yet; clicking the link in the
    // confirmation email should release that hold right away.
    const removed = await env.MAIL_DB.prepare('DELETE FROM subscription_reservations WHERE email = ?').bind(email).run();
    if ((removed.meta.changes ?? 0) > 0) {
      return unsubscribePage('已取消订阅', `${email} 的订阅申请已取消，不会收到确认邮件。`);
    }
    return unsubscribePage('没有找到订阅', '这个邮箱不在订阅名单里，无需退订。', 404);
  }
  return unsubscribePage('已退订', `${email} 已从订阅名单中移除，以后不会再收到信件。`);
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  const rest = url.pathname.slice('/mail/api/'.length).replace(/\/+$/, '');
  const segments = rest.split('/').filter(Boolean);
  const route = segments[0] ?? '';
  const param = segments[1] ?? '';

  if (method === 'POST' || method === 'DELETE') {
    const guard = writeGuard(request);
    if (guard) return guard;
  }

  if (route === 'login') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return handleLogin(request, env);
  }
  if (route === 'logout') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return handleLogout(request);
  }
  if (route === 'session') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
    return handleSession(request, env);
  }

  if (!(await isAuthed(request, env))) return fail('未登录', 401);

  if (route === 'health') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
    return handleHealth(env);
  }

  if (route === 'subscribers') {
    if (!param) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      return handleSubscriberList(env, url);
    }
    if (param === 'import') {
      if (method !== 'POST') return methodNotAllowed('POST');
      return handleSubscriberImport(request, env);
    }
    if (param === 'status') {
      if (method !== 'POST') return methodNotAllowed('POST');
      return handleSubscriberStatus(request, env);
    }
    if (param === 'export') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      return handleSubscriberExport(env, new Date().toISOString());
    }
    if (method === 'DELETE') return handleSubscriberDelete(env, param);
    return fail('接口不存在', 404, 'NOT_FOUND');
  }

  if (route === 'drafts') {
    if (!param) {
      if (method === 'GET' || method === 'HEAD') return handleDraftList(env);
      if (method === 'POST') return handleDraftSave(request, env);
      return methodNotAllowed('GET, HEAD, POST');
    }
    if (method === 'GET' || method === 'HEAD') return handleDraftGet(env, param);
    if (method === 'DELETE') return handleDraftDelete(env, param);
    return methodNotAllowed('GET, HEAD, DELETE');
  }

  if (route === 'sent') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
    return handleSentList(env, url);
  }

  if (route === 'preview') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return handlePreview(request);
  }

  if (route === 'send') {
    if (method !== 'POST') return methodNotAllowed('POST');
    return handleSend(request, env);
  }

  return fail('接口不存在', 404, 'NOT_FOUND');
}

export const mail: Handler = async (request, env) => {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const pathname = url.pathname;

  try {
    if (pathname === '/mail' || pathname === '/mail/') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      return html(mailPage(), 200, {
        'Content-Security-Policy': PAGE_CSP,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      });
    }

    if (pathname === '/mail/desk.css' || pathname === '/mail/desk.js') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      const asset = await env.ASSETS.fetch(new Request(new URL(pathname, request.url), request));
      const headers = new Headers(asset.headers);
      headers.set('X-Robots-Tag', ROBOTS);
      headers.set('Cache-Control', 'no-cache');
      return new Response(asset.body, { status: asset.status, headers });
    }

    if (pathname === '/mail/unsubscribe') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      return await handleUnsubscribe(request, env, url);
    }

    if (pathname.startsWith('/mail/api/')) return await handleApi(request, env, url);

    return html('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>页面不存在 — IC Aiming</title><p>页面不存在。<a href="/mail">回到信件台</a></p>', 404);
  } catch (error) {
    if (error instanceof MailError) return fail(error.message, error.status, error.code);
    console.error('[mail]', pathname, error);
    return fail('服务暂时不可用，请稍后重试', 503, 'INTERNAL');
  }
};
