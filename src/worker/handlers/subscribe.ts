// Public subscription endpoints for the home page form, plus the token-driven confirm/renew
// landing pages and the internal maintenance trigger. All subscription bookkeeping lives in
// ../mail/subscriptions; this file only handles HTTP concerns (origin, body limits, throttle,
// neutral responses) and renders plain paper-style pages.

import type { Env } from '../../server/r2';
import { isAllowedPublicOrigin, type Handler } from '../shared';
import {
  confirmSubscription,
  findSubscriber,
  getSlotUsage,
  normalizeSubscriptionEmail,
  renewSubscription,
  requestSubscription,
  runSubscriptionMaintenance,
  signConfirmToken,
  subscriberState,
  verifyConfirmToken,
  verifyRenewToken,
  SITE_ORIGIN,
  SUBSCRIPTION_TERM_DAYS,
} from '../mail/subscriptions';
import { unsubscribeToken } from '../mail/auth';
import { formatChineseDate, renderSubscriptionNotice } from '../mail/render';
import { sendMail, SmtpError } from '../mail/smtp';

const GENERIC_OK_MESSAGE = '如果这个邮箱还没完成订阅，你会收到一封确认邮件，请在 24 小时内点击其中的链接。';
const MAX_BODY_BYTES = 4096;
const ROBOTS = 'noindex, nofollow';

const THROTTLE_WINDOW_MS = 10 * 60_000;
const THROTTLE_LIMIT = 5;
const EMAIL_COOLDOWN_MS = 60_000;
const ipHits = new Map<string, number[]>();
const emailLastSent = new Map<string, number>();

export function resetSubscribeThrottle(): void {
  ipHits.clear();
  emailLastSent.clear();
}

function checkIpThrottle(ip: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const hits = (ipHits.get(ip) ?? []).filter((at) => nowMs - at < THROTTLE_WINDOW_MS);
  if (hits.length >= THROTTLE_LIMIT) {
    ipHits.set(ip, hits);
    const oldest = hits[0] ?? nowMs;
    const retryAfterMs = Math.max(1000, oldest + THROTTLE_WINDOW_MS - nowMs);
    return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
  }
  hits.push(nowMs);
  ipHits.set(ip, hits);
  return { allowed: true };
}

function inEmailCooldown(email: string, nowMs: number): boolean {
  const last = emailLastSent.get(email);
  if (last === undefined) return false;
  if (nowMs - last < EMAIL_COOLDOWN_MS) return true;
  emailLastSent.delete(email);
  return false;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

const encoder = new TextEncoder();

// Read the body in chunks and stop as soon as it passes the limit, so an oversized or
// chunked request never gets buffered into memory in full.
async function readTextLimited(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed.
      }
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

// ---------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------

function apiJson(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': ROBOTS,
      ...extra,
    },
  });
}

function apiError(status: number, error: string, code: string, extra: Record<string, string> = {}): Response {
  return apiJson({ ok: false, error, code }, status, extra);
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: allow, 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS },
  });
}

const BASE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'";

function pageHeaders(formAction: boolean): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': ROBOTS,
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': formAction ? `${BASE_PAGE_CSP}; form-action 'self'` : BASE_PAGE_CSP,
  };
}

interface PaperPageInput {
  title: string;
  message: string;
  status?: number;
  bodyHtml?: string;
  formAction?: boolean;
}

function paperPage(input: PaperPageInput): Response {
  const status = input.status ?? 200;
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${ROBOTS}">
<title>${escapeHtml(input.title)} — IC Aiming</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #efede5; color: #2f352e; font-family: "Avenir Next", "Segoe UI", "PingFang SC", sans-serif; }
  main { max-width: 30rem; margin: 2rem; padding: 2.5rem; background: #fdfcf8; border: 1px solid #dddcd2; }
  h1 { margin: 0 0 0.75rem; font-family: Iowan Old Style, Palatino, "Noto Serif CJK SC", Songti SC, SimSun, serif; font-size: 1.5rem; }
  p { margin: 0 0 0.5rem; line-height: 1.7; }
  a { color: #4e6550; }
  form { margin: 1.5rem 0 0.75rem; }
  button { appearance: none; cursor: pointer; padding: 0.65rem 1.4rem; border: 1px solid #4e6550; border-radius: 3px; background: #4e6550; color: #ffffff; font: inherit; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(input.title)}</h1>
<p>${escapeHtml(input.message)}</p>
${input.bodyHtml ?? ''}
<p><a href="/#subscribe">回首页</a></p>
</main>
</body>
</html>`;
  return new Response(body, { status, headers: pageHeaders(input.formAction ?? false) });
}

function formatExpiry(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : formatChineseDate(date);
}

// ---------------------------------------------------------------------------------------------
// GET /api/subscribe/status
// ---------------------------------------------------------------------------------------------

async function handleStatus(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed('GET, HEAD');
  const usage = await getSlotUsage(env.MAIL_DB, new Date().toISOString());
  return apiJson({ limit: usage.limit, remaining: usage.remaining });
}

// ---------------------------------------------------------------------------------------------
// POST /api/subscribe
// ---------------------------------------------------------------------------------------------

async function handleSubscribeRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const originHeader = request.headers.get('Origin');
  if (!isAllowedPublicOrigin(request, originHeader)) return apiError(403, '请求来源不被允许', 'FORBIDDEN');

  if (!(request.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) {
    return apiError(415, '请求格式不正确', 'UNSUPPORTED_MEDIA_TYPE');
  }

  const raw = await readTextLimited(request, MAX_BODY_BYTES);
  if (raw === null) return apiError(413, '请求内容过长', 'PAYLOAD_TOO_LARGE');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return apiError(400, '请求格式不正确', 'INVALID_BODY');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return apiError(400, '请求格式不正确', 'INVALID_BODY');
  }
  const body = parsed as Record<string, unknown>;

  // Honeypot: bots fill every field, so a non-empty `website` gets the generic success copy
  // without touching D1 or sending mail.
  if (typeof body.website === 'string' && body.website.trim().length > 0) {
    return apiJson({ ok: true, message: GENERIC_OK_MESSAGE });
  }

  const rawEmail = typeof body.email === 'string' ? body.email : '';
  const email = normalizeSubscriptionEmail(rawEmail);
  if (!email) return apiError(400, '请输入有效的邮箱地址。', 'INVALID_EMAIL');

  const nowMs = Date.now();
  const now = new Date(nowMs);
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const throttle = checkIpThrottle(ip, nowMs);
  if (!throttle.allowed) {
    return apiError(429, '操作过于频繁，请稍后再试。', 'RATE_LIMITED', {
      'Retry-After': String(throttle.retryAfterSeconds),
    });
  }
  if (inEmailCooldown(email, nowMs)) return apiJson({ ok: true, message: GENERIC_OK_MESSAGE });

  const secret = (env.MAIL_SESSION_SECRET ?? '').trim();
  const smtpKey = (env.RESEND_SMTP_KEY ?? '').trim();
  if (!secret || !smtpKey) {
    return apiError(503, '服务暂时不可用，请稍后重试', 'MAIL_UNAVAILABLE');
  }

  const result = await requestSubscription(env.MAIL_DB, email, now);

  if (result.kind === 'full') {
    return apiError(409, '订阅名额已满，暂时无法新增订阅。', 'SUBSCRIPTION_FULL');
  }
  if (result.kind === 'already-active') {
    return apiJson({ ok: true, message: GENERIC_OK_MESSAGE });
  }

  const tokenExp = result.tokenExp;
  if (typeof tokenExp !== 'number' || !Number.isFinite(tokenExp)) {
    return apiError(503, '服务暂时不可用，请稍后重试', 'INTERNAL');
  }
  const token = await signConfirmToken(secret, email, tokenExp);
  if (!token) return apiError(503, '服务暂时不可用，请稍后重试', 'INTERNAL');

  const link = `${SITE_ORIGIN}/subscribe/confirm?token=${encodeURIComponent(token)}`;
  const unsubToken = await unsubscribeToken(secret, email);
  const unsubscribeUrl = `${SITE_ORIGIN}/mail/unsubscribe?email=${encodeURIComponent(email)}&token=${encodeURIComponent(unsubToken)}`;
  const notice = renderSubscriptionNotice({ kind: 'confirm', link, unsubscribeUrl });

  try {
    await sendMail(env, {
      from: { name: 'IC Aiming', email: env.MAIL_FROM_LETTER?.trim() || 'letter@icaiming.cn' },
      to: [email],
      subject: notice.subject,
      html: notice.html,
      text: notice.text,
    });
  } catch (error) {
    // Only a fresh reservation is rolled back; an existing pending hold stays put.
    if (result.kind === 'reserved') {
      try {
        await env.MAIL_DB.prepare('DELETE FROM subscription_reservations WHERE email = ?').bind(email).run();
      } catch {
        console.error('[subscribe] release reservation failed');
      }
    }
    // Log the SMTP stage/code only — never the recipient address.
    const stage = error instanceof SmtpError ? error.stage : 'unknown';
    const detail =
      error instanceof SmtpError && error.code !== undefined
        ? String(error.code)
        : error instanceof Error
          ? error.name
          : 'Error';
    console.error('[subscribe] confirm mail send failed', stage, detail);
    return apiError(502, '确认邮件发送失败，请稍后再试。', 'MAIL_SEND_FAILED');
  }

  emailLastSent.set(email, nowMs);
  return apiJson({ ok: true, message: GENERIC_OK_MESSAGE });
}

// ---------------------------------------------------------------------------------------------
// GET /subscribe/confirm
// ---------------------------------------------------------------------------------------------

async function handleConfirm(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed('GET, HEAD');

  const secret = (env.MAIL_SESSION_SECRET ?? '').trim();
  if (!secret) {
    return paperPage({ title: '服务暂时不可用', message: '订阅服务暂时不可用，请稍后再试。', status: 503 });
  }

  const token = (url.searchParams.get('token') ?? '').trim();
  const verified = await verifyConfirmToken(secret, token);
  if (!verified) {
    return paperPage({ title: '链接无效或已过期', message: '确认链接无效或已过期，请回首页重新订阅。', status: 400 });
  }

  const result = await confirmSubscription(env.MAIL_DB, verified.email, verified.exp, new Date());
  if (result.kind === 'confirmed') {
    const expires = formatExpiry(result.expiresAt) || formatExpiry(new Date(verified.exp).toISOString());
    return paperPage({
      title: '订阅已确认',
      message: `订阅已确认，有效期至 ${expires}。到期前会发信提醒你续订。`,
      status: 200,
    });
  }
  if (result.kind === 'already-active') {
    const expires = formatExpiry(result.expiresAt);
    return paperPage({
      title: '这个邮箱已经确认过了',
      message: expires ? `这个邮箱已经确认过了，当前有效期至 ${expires}。` : '这个邮箱已经确认过了。',
      status: 200,
    });
  }
  if (result.kind === 'expired') {
    return paperPage({ title: '确认链接已过期', message: '确认链接已过期，请回首页重新订阅。', status: 410 });
  }
  return paperPage({ title: '链接无效或已过期', message: '确认链接无效或已过期，请回首页重新订阅。', status: 400 });
}

// ---------------------------------------------------------------------------------------------
// GET /subscribe/renew (page) and POST /subscribe/renew (execute)
// ---------------------------------------------------------------------------------------------

async function handleRenew(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method;
  if (method === 'GET' || method === 'HEAD') return handleRenewPage(env, url);
  if (method === 'POST') return handleRenewSubmit(request, env);
  return methodNotAllowed('GET, HEAD, POST');
}

async function handleRenewPage(env: Env, url: URL): Promise<Response> {
  const secret = (env.MAIL_SESSION_SECRET ?? '').trim();
  if (!secret) {
    return paperPage({ title: '服务暂时不可用', message: '订阅服务暂时不可用，请稍后再试。', status: 503, formAction: true });
  }

  const token = (url.searchParams.get('token') ?? '').trim();
  const email = await verifyRenewToken(secret, token);
  if (!email) {
    return paperPage({ title: '链接无效或已过期', message: '续订链接无效或已过期，请回首页重新订阅。', status: 400, formAction: true });
  }

  const subscriber = await findSubscriber(env.MAIL_DB, email);
  if (!subscriber) {
    return paperPage({ title: '没有找到订阅记录', message: '没有找到这个邮箱的订阅记录，请回首页重新订阅。', status: 404, formAction: true });
  }
  if (subscriber.status === 'unsubscribed') {
    return paperPage({
      title: '这个邮箱已经退订',
      message: '已经退订，不能通过这个链接恢复，请回首页重新订阅。',
      status: 403,
      formAction: true,
    });
  }

  const now = new Date();
  const active = subscriberState(subscriber, now.toISOString()) === 'active';
  const expiresText = formatExpiry(subscriber.expires_at) || '—';
  const termText = active
    ? `续订后从原到期日顺延 ${SUBSCRIPTION_TERM_DAYS} 天`
    : `续订后重新开始 ${SUBSCRIPTION_TERM_DAYS} 天`;
  const bodyHtml = `<p>当前到期日：${escapeHtml(expiresText)}</p>
<p>${escapeHtml(termText)}。</p>
<form method="POST" action="/subscribe/renew">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">续订 ${SUBSCRIPTION_TERM_DAYS} 天</button>
</form>`;

  return paperPage({
    title: '续订订阅刊',
    message: '确认要为这个邮箱续订 IC Aiming 的订阅刊吗？',
    bodyHtml,
    formAction: true,
  });
}

async function handleRenewSubmit(request: Request, env: Env): Promise<Response> {
  let token = '';
  try {
    const form = await request.formData();
    const value = form.get('token');
    token = typeof value === 'string' ? value.trim() : '';
  } catch {
    return paperPage({ title: '链接无效或已过期', message: '请求格式不正确，请重新打开邮件中的续订链接。', status: 400, formAction: true });
  }
  if (!token) {
    return paperPage({ title: '链接无效或已过期', message: '续订链接无效或已过期，请回首页重新订阅。', status: 400, formAction: true });
  }

  const secret = (env.MAIL_SESSION_SECRET ?? '').trim();
  if (!secret) {
    return paperPage({ title: '服务暂时不可用', message: '订阅服务暂时不可用，请稍后再试。', status: 503, formAction: true });
  }

  const email = await verifyRenewToken(secret, token);
  if (!email) {
    return paperPage({ title: '链接无效或已过期', message: '续订链接无效或已过期，请回首页重新订阅。', status: 400, formAction: true });
  }

  const result = await renewSubscription(env.MAIL_DB, email, new Date());
  if (result.kind === 'renewed') {
    const expires = formatExpiry(result.expiresAt);
    const termText = result.extended
      ? `已从原到期日顺延 ${SUBSCRIPTION_TERM_DAYS} 天`
      : `已重新开始 ${SUBSCRIPTION_TERM_DAYS} 天`;
    return paperPage({
      title: '续订成功',
      message: expires ? `续订成功，${termText}，新的到期日为 ${expires}。` : `续订成功，${termText}。`,
      status: 200,
      formAction: true,
    });
  }
  if (result.kind === 'full') {
    return paperPage({ title: '名额已满', message: '名额已满，暂时无法续订。', status: 409, formAction: true });
  }
  if (result.kind === 'unsubscribed') {
    return paperPage({
      title: '这个邮箱已经退订',
      message: '已经退订，不能通过这个链接恢复，请回首页重新订阅。',
      status: 403,
      formAction: true,
    });
  }
  return paperPage({ title: '没有找到订阅记录', message: '没有找到这个邮箱的订阅记录，请回首页重新订阅。', status: 404, formAction: true });
}

// ---------------------------------------------------------------------------------------------
// POST /api/internal/mail-maintenance
// ---------------------------------------------------------------------------------------------

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function handleMaintenance(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const token = (env.MAIL_MAINTENANCE_TOKEN ?? '').trim();
  if (!token) return apiJson({ error: '维护接口未配置', code: 'MAINTENANCE_UNAVAILABLE' }, 503);

  const authorization = request.headers.get('Authorization') ?? '';
  const expected = `Bearer ${token}`;
  const [providedDigest, expectedDigest] = await Promise.all([sha256(authorization), sha256(expected)]);
  if (!constantTimeEqual(providedDigest, expectedDigest)) {
    return apiJson({ error: '未授权', code: 'UNAUTHORIZED' }, 401);
  }

  try {
    const summary = await runSubscriptionMaintenance(env);
    return apiJson(summary, 200);
  } catch (error) {
    console.error('[mail-maintenance] failed', error instanceof Error ? error.name : 'Error');
    return apiJson({ error: '维护任务失败', code: 'MAINTENANCE_FAILED' }, 500);
  }
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

export const subscribe: Handler = async (request, env) => {
  const url = new URL(request.url);
  const pathname = url.pathname;
  try {
    if (pathname === '/api/subscribe/status') return await handleStatus(request, env);
    if (pathname === '/api/subscribe') return await handleSubscribeRequest(request, env);
    if (pathname === '/api/internal/mail-maintenance') return await handleMaintenance(request, env);
    if (pathname === '/subscribe/confirm') return await handleConfirm(request, env, url);
    if (pathname === '/subscribe/renew') return await handleRenew(request, env, url);
    return apiError(404, '接口不存在', 'NOT_FOUND');
  } catch (error) {
    // Log only the error class; messages may carry user-supplied data.
    console.error('[subscribe]', pathname, error instanceof Error ? error.name : 'Error');
    if (pathname.startsWith('/api/')) return apiError(503, '服务暂时不可用，请稍后重试', 'INTERNAL');
    return paperPage({
      title: '服务暂时不可用',
      message: '页面暂时无法加载，请稍后重试。',
      status: 503,
      formAction: pathname === '/subscribe/renew',
    });
  }
};
