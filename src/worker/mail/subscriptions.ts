// Subscription lifecycle for site readers: signed confirm/renew tokens, 24h reservation
// holds with atomic slot accounting, renewal, and the cron maintenance job (reminders,
// expired-hold cleanup and retention purge).
//
// All timestamps are stored as UTC ISO strings (`toISOString()`), so plain string
// comparisons in SQL are safe and deterministic.

import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../../server/r2';
import { unsubscribeToken } from './auth';
import { EMAIL_PATTERN } from './subscribers';
import { renderSubscriptionNotice } from './render';
import { sendMail, type OutgoingMail } from './smtp';

export const SUBSCRIBER_LIMIT = 80;
export const SUBSCRIPTION_TERM_DAYS = 30;
export const RESERVATION_HOURS = 24;
export const RETENTION_DAYS = 90;
export const SITE_ORIGIN = 'https://www.icaiming.cn';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_EMAIL_LENGTH = 254;
const REMINDER_WINDOW_DAYS = 3;

const SUBSCRIBER_COLUMNS =
  'id,email,name,status,source,created_at,updated_at,expires_at,confirmed_at,renewed_at,reminder_3d_at,reminder_1d_at';

export type SubscriberState = 'active' | 'expired' | 'unsubscribed';

export interface SubscriberRecord {
  id: number;
  email: string;
  name: string;
  status: string;
  source: string;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  confirmed_at: string | null;
  renewed_at: string | null;
  reminder_3d_at: string | null;
  reminder_1d_at: string | null;
}

export interface SlotUsage {
  limit: number;
  active: number;
  pending: number;
  remaining: number;
}

export interface SubscriptionRequestResult {
  kind: 'reserved' | 'pending' | 'already-active' | 'full';
  reservationExpiresAt?: string;
  reservationCreatedAt?: string;
  expiresAt?: string;
  tokenExp?: number;
}

export interface ConfirmSubscriptionResult {
  kind: 'confirmed' | 'already-active' | 'expired' | 'invalid';
  expiresAt?: string;
}

export interface RenewSubscriptionResult {
  kind: 'renewed' | 'full' | 'unsubscribed' | 'not-found';
  expiresAt?: string;
  extended?: boolean;
}

export interface MaintenanceSummary {
  reservationsRemoved: number;
  reminders3d: number;
  reminders1d: number;
  purged: number;
  failed: number;
}

interface ReservationRow {
  email: string;
  expires_at: string;
  created_at: string;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

export function subscriberState(row: { status: string; expires_at?: string | null }, nowIso: string): SubscriberState {
  if (row.status === 'unsubscribed') return 'unsubscribed';
  if (row.status === 'active' && typeof row.expires_at === 'string' && row.expires_at > nowIso) return 'active';
  return 'expired';
}

// Adds `days` to an existing expiry. An unparseable value falls back to nowMs as the base.
export function extendExpiry(
  expiresAtIso: string,
  days: number = SUBSCRIPTION_TERM_DAYS,
  nowMs: number = Date.now(),
): string {
  const parsed = Date.parse(expiresAtIso);
  const base = Number.isFinite(parsed) ? parsed : nowMs;
  return new Date(base + days * DAY_MS).toISOString();
}

export function renewedExpiry(
  expiresAtIso: string | null | undefined,
  now: Date,
): { expiresAt: string; extended: boolean } {
  const nowMs = now.getTime();
  const parsed = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
  if (Number.isFinite(parsed) && parsed > nowMs) {
    return { expiresAt: new Date(parsed + SUBSCRIPTION_TERM_DAYS * DAY_MS).toISOString(), extended: true };
  }
  return { expiresAt: new Date(nowMs + SUBSCRIPTION_TERM_DAYS * DAY_MS).toISOString(), extended: false };
}

export function normalizeSubscriptionEmail(input: string): string | null {
  const email = String(input ?? '').trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LENGTH) return null;
  if (!EMAIL_PATTERN.test(email)) return null;
  return email;
}

// ---------------------------------------------------------------------------------------------
// Signed tokens (WebCrypto, base64url without padding)
// ---------------------------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TOKEN_PREFIX = 'icaiming-sub';
type TokenPurpose = 'confirm' | 'renew';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const binary = atob(normalized + '='.repeat(pad));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacBytes(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

function hasUsableSecret(secret: string): boolean {
  return typeof secret === 'string' && secret.trim().length > 0;
}

async function signSubscriptionToken(
  secret: string,
  purpose: TokenPurpose,
  payload: { p: TokenPurpose; email: string; exp?: number },
): Promise<string> {
  if (!hasUsableSecret(secret)) return '';
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await hmacBytes(secret, `${TOKEN_PREFIX}.${purpose}.${payloadB64}`);
  return `${TOKEN_PREFIX}.${purpose}.${payloadB64}.${bytesToBase64Url(signature)}`;
}

async function verifySubscriptionToken(
  secret: string,
  purpose: TokenPurpose,
  token: string,
  nowMs: number,
): Promise<{ email: string; exp?: number } | null> {
  if (!hasUsableSecret(secret) || !token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 4) return null;
    const [prefix, tokenPurpose, payloadB64, signatureB64] = parts;
    if (prefix !== TOKEN_PREFIX || tokenPurpose !== purpose || !payloadB64 || !signatureB64) return null;

    const provided = base64UrlToBytes(signatureB64);
    if (!provided) return null;
    const expected = await hmacBytes(secret, `${prefix}.${tokenPurpose}.${payloadB64}`);
    if (!timingSafeEqual(provided, expected)) return null;

    const payloadBytes = base64UrlToBytes(payloadB64);
    if (!payloadBytes) return null;
    const payload = JSON.parse(decoder.decode(payloadBytes)) as { p?: unknown; email?: unknown; exp?: unknown };
    if (payload.p !== purpose) return null;
    if (typeof payload.email !== 'string' || !payload.email) return null;

    if (purpose === 'confirm') {
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
      if (payload.exp <= nowMs) return null;
      return { email: payload.email, exp: payload.exp };
    }
    return { email: payload.email };
  } catch {
    return null;
  }
}

export async function signConfirmToken(secret: string, email: string, expiresAtMs: number): Promise<string> {
  if (!Number.isFinite(expiresAtMs)) return '';
  return signSubscriptionToken(secret, 'confirm', { p: 'confirm', email, exp: expiresAtMs });
}

export async function verifyConfirmToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): Promise<{ email: string; exp: number } | null> {
  const verified = await verifySubscriptionToken(secret, 'confirm', token, nowMs);
  if (!verified || typeof verified.exp !== 'number') return null;
  return { email: verified.email, exp: verified.exp };
}

export async function signRenewToken(secret: string, email: string): Promise<string> {
  return signSubscriptionToken(secret, 'renew', { p: 'renew', email });
}

export async function verifyRenewToken(secret: string, token: string): Promise<string | null> {
  const verified = await verifySubscriptionToken(secret, 'renew', token, Date.now());
  return verified ? verified.email : null;
}

// ---------------------------------------------------------------------------------------------
// D1 queries
// ---------------------------------------------------------------------------------------------

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message);
}

export async function findSubscriber(db: D1Database, email: string): Promise<SubscriberRecord | null> {
  const row = await db
    .prepare(`SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers WHERE email = ?`)
    .bind(email)
    .first<SubscriberRecord>();
  return row ?? null;
}

async function findReservation(db: D1Database, email: string): Promise<ReservationRow | null> {
  const row = await db
    .prepare('SELECT email,expires_at,created_at FROM subscription_reservations WHERE email = ?')
    .bind(email)
    .first<ReservationRow>();
  return row ?? null;
}

export async function getSlotUsage(db: D1Database, nowIso: string): Promise<SlotUsage> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?) AS active,
         (SELECT COUNT(*) FROM subscription_reservations WHERE expires_at > ?) AS pending`,
    )
    .bind(nowIso, nowIso)
    .first<{ active: number; pending: number }>();
  const active = Number(row?.active ?? 0);
  const pending = Number(row?.pending ?? 0);
  return {
    limit: SUBSCRIBER_LIMIT,
    active,
    pending,
    remaining: Math.max(0, SUBSCRIBER_LIMIT - active - pending),
  };
}

export async function requestSubscription(
  db: D1Database,
  email: string,
  now: Date,
): Promise<SubscriptionRequestResult> {
  const nowIso = now.toISOString();
  const existing = await findSubscriber(db, email);
  if (existing && subscriberState(existing, nowIso) === 'active') {
    return { kind: 'already-active', expiresAt: existing.expires_at ?? undefined };
  }

  // Drop this address's stale hold before checking for a live one.
  await db
    .prepare('DELETE FROM subscription_reservations WHERE email = ? AND expires_at <= ?')
    .bind(email, nowIso)
    .run();

  const existingReservation = await findReservation(db, email);
  if (existingReservation && existingReservation.expires_at > nowIso) {
    const parsed = Date.parse(existingReservation.expires_at);
    return {
      kind: 'pending',
      reservationExpiresAt: existingReservation.expires_at,
      reservationCreatedAt: existingReservation.created_at,
      tokenExp: Number.isFinite(parsed) ? parsed : now.getTime() + RESERVATION_HOURS * HOUR_MS,
    };
  }
  if (existingReservation) {
    await db.prepare('DELETE FROM subscription_reservations WHERE email = ?').bind(email).run();
  }

  const reservationExpiresAt = new Date(now.getTime() + RESERVATION_HOURS * HOUR_MS).toISOString();
  try {
    // Single conditional INSERT: the slot count and the insert happen in one statement,
    // so concurrent requests cannot oversell the limit.
    const result = await db
      .prepare(
        `INSERT INTO subscription_reservations (email, expires_at, created_at)
         SELECT ?, ?, ?
         WHERE (
           (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?)
           + (SELECT COUNT(*) FROM subscription_reservations WHERE expires_at > ?)
         ) < ?`,
      )
      .bind(email, reservationExpiresAt, nowIso, nowIso, nowIso, SUBSCRIBER_LIMIT)
      .run();
    if ((result.meta?.changes ?? 0) > 0) {
      return {
        kind: 'reserved',
        reservationExpiresAt,
        reservationCreatedAt: nowIso,
        tokenExp: Date.parse(reservationExpiresAt),
      };
    }
    return { kind: 'full' };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const raced = await findReservation(db, email);
    if (raced && raced.expires_at > nowIso) {
      return {
        kind: 'pending',
        reservationExpiresAt: raced.expires_at,
        reservationCreatedAt: raced.created_at,
        tokenExp: Date.parse(raced.expires_at),
      };
    }
    return { kind: 'full' };
  }
}

export async function confirmSubscription(
  db: D1Database,
  email: string,
  tokenExp: number,
  now: Date,
): Promise<ConfirmSubscriptionResult> {
  const nowIso = now.toISOString();
  const reservation = await findReservation(db, email);

  if (!reservation) {
    const existing = await findSubscriber(db, email);
    if (existing && subscriberState(existing, nowIso) === 'active') {
      return { kind: 'already-active', expiresAt: existing.expires_at ?? undefined };
    }
    return { kind: 'invalid' };
  }

  if (reservation.expires_at <= nowIso) {
    await db
      .prepare('DELETE FROM subscription_reservations WHERE email = ? AND expires_at = ?')
      .bind(email, reservation.expires_at)
      .run();
    return { kind: 'expired' };
  }

  if (Date.parse(reservation.expires_at) !== tokenExp) {
    return { kind: 'invalid' };
  }

  const expiresAt = new Date(now.getTime() + SUBSCRIPTION_TERM_DAYS * DAY_MS).toISOString();
  const upsert = db
    .prepare(
      `INSERT INTO subscribers (email, name, status, source, created_at, updated_at, expires_at, confirmed_at, renewed_at, reminder_3d_at, reminder_1d_at)
       SELECT ?, '', 'active', 'site', ?, ?, ?, ?, NULL, NULL, NULL
       WHERE EXISTS (SELECT 1 FROM subscription_reservations WHERE email = ? AND expires_at > ?)
       ON CONFLICT(email) DO UPDATE SET
         status = 'active',
         expires_at = excluded.expires_at,
         confirmed_at = excluded.confirmed_at,
         renewed_at = NULL,
         reminder_3d_at = NULL,
         reminder_1d_at = NULL,
         updated_at = excluded.updated_at,
         source = CASE WHEN subscribers.source IS NULL OR subscribers.source = '' THEN 'site' ELSE subscribers.source END
       WHERE EXISTS (SELECT 1 FROM subscription_reservations WHERE email = ? AND expires_at > ?)`,
    )
    .bind(email, nowIso, nowIso, expiresAt, nowIso, email, nowIso, email, nowIso);
  const deleteReservation = db.prepare('DELETE FROM subscription_reservations WHERE email = ?').bind(email);

  const results = await db.batch([upsert, deleteReservation]);
  const changes = results[0]?.meta?.changes ?? 0;
  if (changes === 0) {
    const latest = await findSubscriber(db, email);
    if (latest && subscriberState(latest, nowIso) === 'active') {
      return { kind: 'already-active', expiresAt: latest.expires_at ?? undefined };
    }
    return { kind: 'invalid' };
  }
  return { kind: 'confirmed', expiresAt };
}

export async function renewSubscription(
  db: D1Database,
  email: string,
  now: Date,
): Promise<RenewSubscriptionResult> {
  const nowIso = now.toISOString();
  const existing = await findSubscriber(db, email);
  if (!existing) return { kind: 'not-found' };
  if (existing.status !== 'active') return { kind: 'unsubscribed' };

  if (subscriberState(existing, nowIso) === 'active') {
    const { expiresAt } = renewedExpiry(existing.expires_at, now);
    await db
      .prepare(
        `UPDATE subscribers
         SET expires_at = ?, renewed_at = ?, updated_at = ?, reminder_3d_at = NULL, reminder_1d_at = NULL
         WHERE email = ? AND status = 'active'`,
      )
      .bind(expiresAt, nowIso, nowIso, email)
      .run();
    return { kind: 'renewed', expiresAt, extended: true };
  }

  const expiresAt = new Date(now.getTime() + SUBSCRIPTION_TERM_DAYS * DAY_MS).toISOString();
  const result = await db
    .prepare(
      `UPDATE subscribers
       SET expires_at = ?, confirmed_at = COALESCE(confirmed_at, ?), renewed_at = ?, reminder_3d_at = NULL, reminder_1d_at = NULL, updated_at = ?
       WHERE email = ?
         AND status = 'active'
         AND (expires_at IS NULL OR expires_at <= ?)
         AND (
           (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?)
           + (SELECT COUNT(*) FROM subscription_reservations WHERE expires_at > ?)
         ) < ?`,
    )
    .bind(expiresAt, nowIso, nowIso, nowIso, email, nowIso, nowIso, nowIso, SUBSCRIBER_LIMIT)
    .run();
  if ((result.meta?.changes ?? 0) > 0) {
    return { kind: 'renewed', expiresAt, extended: false };
  }

  const latest = await findSubscriber(db, email);
  if (!latest) return { kind: 'not-found' };
  if (latest.status !== 'active') return { kind: 'unsubscribed' };
  if (subscriberState(latest, nowIso) === 'active') {
    return { kind: 'renewed', expiresAt: latest.expires_at ?? expiresAt, extended: true };
  }
  return { kind: 'full' };
}

// ---------------------------------------------------------------------------------------------
// Maintenance (called by the internal cron endpoint)
// ---------------------------------------------------------------------------------------------

export async function runSubscriptionMaintenance(
  env: Env,
  options: { now?: Date; send?: (mail: OutgoingMail) => Promise<unknown>; origin?: string } = {},
): Promise<MaintenanceSummary> {
  const secret = (env.MAIL_SESSION_SECRET ?? '').trim();
  if (!secret) throw new Error('MAIL_SESSION_SECRET is not configured');

  const db = env.MAIL_DB;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const origin = (options.origin?.trim() || SITE_ORIGIN).replace(/\/+$/, '');
  const send = options.send ?? ((mail: OutgoingMail) => sendMail(env, mail));

  const summary: MaintenanceSummary = {
    reservationsRemoved: 0,
    reminders3d: 0,
    reminders1d: 0,
    purged: 0,
    failed: 0,
  };

  // 1) Release expired reservation holds.
  const cleanup = await db
    .prepare('DELETE FROM subscription_reservations WHERE expires_at <= ?')
    .bind(nowIso)
    .run();
  summary.reservationsRemoved = cleanup.meta?.changes ?? 0;

  // 2) Send 1-day and 3-day renewal reminders to active, still-unexpired subscribers.
  const oneDayIso = new Date(nowMs + DAY_MS).toISOString();
  const threeDayIso = new Date(nowMs + REMINDER_WINDOW_DAYS * DAY_MS).toISOString();
  const due = await db
    .prepare(
      `SELECT ${SUBSCRIBER_COLUMNS}
       FROM subscribers
       WHERE status = 'active'
         AND expires_at IS NOT NULL
         AND expires_at > ?
         AND expires_at <= ?
         AND (reminder_3d_at IS NULL OR reminder_1d_at IS NULL)
       ORDER BY expires_at ASC`,
    )
    .bind(nowIso, threeDayIso)
    .all<SubscriberRecord>();

  for (const row of due.results ?? []) {
    const expiresAt = row.expires_at;
    if (!expiresAt) continue;
    const email = row.email;

    let kind: 'renew-1d' | 'renew-3d';
    if (expiresAt <= oneDayIso && row.reminder_1d_at == null) kind = 'renew-1d';
    else if (expiresAt <= threeDayIso && row.reminder_3d_at == null) kind = 'renew-3d';
    else continue;

    try {
      const renewToken = await signRenewToken(secret, email);
      if (!renewToken) throw new Error('renew token signing failed');
      const link = `${origin}/subscribe/renew?token=${renewToken}`;
      const unsubToken = await unsubscribeToken(secret, email);
      const unsubscribeUrl = `${origin}/mail/unsubscribe?email=${encodeURIComponent(email)}&token=${unsubToken}`;
      const notice = renderSubscriptionNotice({ kind, link, expiresAt, unsubscribeUrl });

      await send({
        from: { name: 'IC Aiming', email: 'letter@icaiming.cn' },
        to: [email],
        subject: notice.subject,
        html: notice.html,
        text: notice.text,
      });

      if (kind === 'renew-1d') {
        await db
          .prepare(
            `UPDATE subscribers
             SET reminder_1d_at = ?, reminder_3d_at = COALESCE(reminder_3d_at, ?), updated_at = ?
             WHERE email = ? AND reminder_1d_at IS NULL`,
          )
          .bind(nowIso, nowIso, nowIso, email)
          .run();
        summary.reminders1d += 1;
      } else {
        await db
          .prepare(
            `UPDATE subscribers
             SET reminder_3d_at = ?, updated_at = ?
             WHERE email = ? AND reminder_3d_at IS NULL`,
          )
          .bind(nowIso, nowIso, email)
          .run();
        summary.reminders3d += 1;
      }
    } catch (error) {
      const label = typeof row.id === 'number' ? `subscriber#${row.id}` : 'subscriber';
      const raw = error instanceof Error ? error.message : String(error);
      const detail = raw.split(email).join('[redacted]');
      console.error(`[subscriptions] ${kind} reminder failed for ${label}: ${detail}`);
      summary.failed += 1;
    }
  }

  // 3) Retention purge: unsubscribed rows and long-expired active rows.
  const cutoff = new Date(nowMs - RETENTION_DAYS * DAY_MS).toISOString();
  const purge = await db
    .prepare(
      `DELETE FROM subscribers
       WHERE (status = 'unsubscribed' AND updated_at <= ?)
          OR (status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?)`,
    )
    .bind(cutoff, cutoff)
    .run();
  summary.purged = purge.meta?.changes ?? 0;

  return summary;
}
