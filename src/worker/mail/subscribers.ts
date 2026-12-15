// Subscriber bookkeeping for the mail desk: text import parsing plus the D1 queries behind
// /mail/api/subscribers. Kept free of request/response objects so it is easy to test.

import type { D1Database } from '@cloudflare/workers-types';
import { SUBSCRIBER_LIMIT, SUBSCRIPTION_TERM_DAYS, subscriberState } from './subscriptions';

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_INVALID_REPORTED = 20;
const IMPORT_CHUNK_SIZE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUBSCRIBER_COLUMNS =
  'id,email,name,status,source,created_at,updated_at,expires_at,confirmed_at,renewed_at,reminder_3d_at,reminder_1d_at';

export type SubscriberStatus = 'active' | 'unsubscribed';
export type SubscriberFilterStatus = 'active' | 'expired' | 'unsubscribed';

export interface ParsedSubscriber {
  email: string;
  name: string;
}

export interface SubscriberRow {
  id: number;
  email: string;
  name: string;
  status: SubscriberStatus;
  source: string;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  confirmed_at: string | null;
  renewed_at: string | null;
  reminder_3d_at: string | null;
  reminder_1d_at: string | null;
}

// Minimal CSV field splitter: commas separate, double quotes group and "" escapes a quote.
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"' && field.trim() === '') {
      quoted = true;
      field = '';
    } else if (char === ',') {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields.map((value) => {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).trim();
    return trimmed;
  });
}

// Accepts plain "email" lines, "email,name" pairs and a CSV with an `email` header row.
// First cell wins; duplicates inside one paste are dropped; only the first 20 bad lines are reported.
export function parseSubscriberText(text: string): { rows: ParsedSubscriber[]; invalid: string[] } {
  const rows: ParsedSubscriber[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  const recordInvalid = (line: string) => {
    if (invalid.length < MAX_INVALID_REPORTED) invalid.push(line.length > MAX_EMAIL_LENGTH ? line.slice(0, MAX_EMAIL_LENGTH) : line);
  };

  let emailIndex = 0;
  let nameIndex = 1;
  let firstContentSeen = false;

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!firstContentSeen) {
      firstContentSeen = true;
      const cells = splitCsvLine(line).map((cell) => cell.toLowerCase());
      if (cells.includes('email')) {
        emailIndex = cells.indexOf('email');
        const nameAt = cells.indexOf('name');
        nameIndex = nameAt >= 0 ? nameAt : emailIndex === 0 ? 1 : -1;
        continue;
      }
    }

    if (line.length > MAX_EMAIL_LENGTH) {
      recordInvalid(line);
      continue;
    }

    const cells = splitCsvLine(line);
    const email = (cells[emailIndex] ?? '').trim().toLowerCase();
    const name = nameIndex >= 0 ? (cells[nameIndex] ?? '').trim() : '';
    if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
      recordInvalid(line);
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    rows.push({ email, name });
  }

  return { rows, invalid };
}

function addDaysIso(nowIso: string, days: number): string {
  const base = Date.parse(nowIso);
  const start = Number.isFinite(base) ? base : Date.now();
  return new Date(start + days * DAY_MS).toISOString();
}

export interface ImportSubscribersResult {
  added: number;
  skipped: number;
  invalid: string[];
  full: number;
}

export async function importSubscribers(
  db: D1Database,
  rows: ParsedSubscriber[],
  source: string,
  now: string,
  invalid: string[] = [],
): Promise<ImportSubscribersResult> {
  const sourceValue = source || 'manual';
  const expiresAt = addDaysIso(now, SUBSCRIPTION_TERM_DAYS);
  let added = 0;
  let skipped = 0;
  let full = 0;

  for (let start = 0; start < rows.length; start += IMPORT_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + IMPORT_CHUNK_SIZE);
    // Each INSERT counts live slots inside the same statement, and the batch runs sequentially
    // in one D1 transaction, so concurrent imports cannot oversell the limit.
    const statements = chunk.map((row) =>
      db
        .prepare(
          `INSERT INTO subscribers (email,name,status,source,created_at,updated_at,expires_at,confirmed_at,renewed_at,reminder_3d_at,reminder_1d_at)
           SELECT ?, ?, 'active', ?, ?, ?, ?, ?, NULL, NULL, NULL
           WHERE NOT EXISTS (SELECT 1 FROM subscribers WHERE email = ?)
             AND (
               (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?)
               + (SELECT COUNT(*) FROM subscription_reservations WHERE expires_at > ?)
             ) < ?
           ON CONFLICT(email) DO NOTHING`,
        )
        .bind(row.email, row.name, sourceValue, now, now, expiresAt, now, row.email, now, now, SUBSCRIBER_LIMIT),
    );
    if (statements.length === 0) continue;
    const results = await db.batch(statements);

    const rejected: ParsedSubscriber[] = [];
    for (let index = 0; index < chunk.length; index += 1) {
      const changes = results[index]?.meta?.changes ?? 0;
      if (changes > 0) added += 1;
      else rejected.push(chunk[index]);
    }
    if (rejected.length === 0) continue;

    // A rejected row either already existed (skipped) or hit the slot limit (full).
    const placeholders = rejected.map(() => '?').join(',');
    const existing = await db
      .prepare(`SELECT email FROM subscribers WHERE email IN (${placeholders})`)
      .bind(...rejected.map((row) => row.email))
      .all<{ email: string }>();
    const existingEmails = new Set((existing.results ?? []).map((row) => String(row.email).toLowerCase()));
    for (const row of rejected) {
      if (existingEmails.has(row.email.toLowerCase())) skipped += 1;
      else full += 1;
    }
  }

  return { added, skipped, invalid, full };
}

export interface SubscriberListOptions {
  q?: string;
  status?: string;
  page?: number;
  pageSize?: number;
  nowIso: string;
}

export interface SubscriberCounts {
  all: number;
  active: number;
  expired: number;
  unsubscribed: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function normalizeStatus(value: string | undefined): SubscriberFilterStatus | null {
  return value === 'active' || value === 'expired' || value === 'unsubscribed' ? value : null;
}

export async function listSubscribers(
  db: D1Database,
  opts: SubscriberListOptions,
): Promise<{ items: SubscriberRow[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, Math.floor(opts.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize ?? 50) || 50));
  const where: string[] = [];
  const params: unknown[] = [];

  const q = (opts.q ?? '').trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    where.push("(email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  const status = normalizeStatus(opts.status);
  if (status === 'active') {
    where.push("status = 'active' AND expires_at > ?");
    params.push(opts.nowIso);
  } else if (status === 'expired') {
    where.push("status = 'active' AND (expires_at IS NULL OR expires_at <= ?)");
    params.push(opts.nowIso);
  } else if (status === 'unsubscribed') {
    where.push("status = 'unsubscribed'");
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM subscribers ${clause}`)
    .bind(...params)
    .first<{ total: number }>();
  const total = totalRow?.total ?? 0;

  const items = await db
    .prepare(`SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .bind(...params, pageSize, (page - 1) * pageSize)
    .all<SubscriberRow>();

  return { items: items.results ?? [], total, page, pageSize };
}

export async function countSubscribers(db: D1Database, nowIso: string): Promise<SubscriberCounts> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM subscribers) AS all_count,
         (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?) AS active,
         (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND (expires_at IS NULL OR expires_at <= ?)) AS expired,
         (SELECT COUNT(*) FROM subscribers WHERE status = 'unsubscribed') AS unsubscribed`,
    )
    .bind(nowIso, nowIso)
    .first<{ all_count: number; active: number; expired: number; unsubscribed: number }>();
  return {
    all: Number(row?.all_count ?? 0),
    active: Number(row?.active ?? 0),
    expired: Number(row?.expired ?? 0),
    unsubscribed: Number(row?.unsubscribed ?? 0),
  };
}

export type SetSubscriberStatusResult = 'updated' | 'full' | 'not-found';

export async function setSubscriberStatus(
  db: D1Database,
  id: number,
  status: SubscriberStatus,
  now: string,
): Promise<SetSubscriberStatusResult> {
  if (status === 'unsubscribed') {
    const result = await db
      .prepare("UPDATE subscribers SET status = 'unsubscribed', updated_at = ? WHERE id = ?")
      .bind(now, id)
      .run();
    return (result.meta?.changes ?? 0) > 0 ? 'updated' : 'not-found';
  }

  const row = await db
    .prepare('SELECT id,status,expires_at FROM subscribers WHERE id = ?')
    .bind(id)
    .first<{ id: number; status: string; expires_at: string | null }>();
  if (!row) return 'not-found';

  if (subscriberState(row, now) === 'active') {
    const result = await db
      .prepare("UPDATE subscribers SET status = 'active', updated_at = ? WHERE id = ?")
      .bind(now, id)
      .run();
    return (result.meta?.changes ?? 0) > 0 ? 'updated' : 'not-found';
  }

  const expiresAt = addDaysIso(now, SUBSCRIPTION_TERM_DAYS);
  const result = await db
    .prepare(
      `UPDATE subscribers
       SET status = 'active',
           expires_at = ?,
           confirmed_at = COALESCE(confirmed_at, ?),
           reminder_3d_at = NULL,
           reminder_1d_at = NULL,
           updated_at = ?
       WHERE id = ?
         AND (status = 'unsubscribed' OR (status = 'active' AND (expires_at IS NULL OR expires_at <= ?)))
         AND (
           (SELECT COUNT(*) FROM subscribers WHERE status = 'active' AND expires_at > ?)
           + (SELECT COUNT(*) FROM subscription_reservations WHERE expires_at > ?)
         ) < ?`,
    )
    .bind(expiresAt, now, now, id, now, now, now, SUBSCRIBER_LIMIT)
    .run();
  if ((result.meta?.changes ?? 0) > 0) return 'updated';

  const latest = await db
    .prepare('SELECT id,status,expires_at FROM subscribers WHERE id = ?')
    .bind(id)
    .first<{ id: number; status: string; expires_at: string | null }>();
  if (!latest) return 'not-found';
  if (subscriberState(latest, now) === 'active') {
    await db
      .prepare("UPDATE subscribers SET status = 'active', updated_at = ? WHERE id = ?")
      .bind(now, id)
      .run();
    return 'updated';
  }
  return 'full';
}

export async function deleteSubscriber(db: D1Database, id: number): Promise<number> {
  const result = await db.prepare('DELETE FROM subscribers WHERE id = ?').bind(id).run();
  return result.meta?.changes ?? 0;
}

export interface ExportedSubscriberRow {
  email: string;
  name: string;
  status: string;
  expires_at: string | null;
  created_at: string;
}

export async function exportRows(db: D1Database, nowIso: string): Promise<ExportedSubscriberRow[]> {
  const result = await db
    .prepare('SELECT email,name,status,expires_at,created_at FROM subscribers ORDER BY created_at DESC, id DESC')
    .all<{ email: string; name: string; status: string; expires_at: string | null; created_at: string }>();
  return (result.results ?? []).map((row) => ({
    email: row.email,
    name: row.name,
    status: subscriberState(row, nowIso),
    expires_at: row.expires_at,
    created_at: row.created_at,
  }));
}

export async function listAllEmails(db: D1Database): Promise<{ id: number; email: string }[]> {
  const result = await db.prepare('SELECT id,email FROM subscribers').all<{ id: number; email: string }>();
  return result.results ?? [];
}

export async function markUnsubscribed(db: D1Database, email: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE subscribers SET status = 'unsubscribed', updated_at = ? WHERE email = ?")
    .bind(new Date().toISOString(), email)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export function escapeCsvField(value: string): string {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}
