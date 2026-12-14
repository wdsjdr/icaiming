// Subscriber bookkeeping for the mail desk: text import parsing plus the D1 queries behind
// /mail/api/subscribers. Kept free of request/response objects so it is easy to test.

import type { D1Database } from '@cloudflare/workers-types';

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_INVALID_REPORTED = 20;
const IMPORT_CHUNK_SIZE = 50;

export type SubscriberStatus = 'active' | 'unsubscribed';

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

export async function importSubscribers(
  db: D1Database,
  rows: ParsedSubscriber[],
  source: string,
  now: string,
): Promise<{ added: number; skipped: number }> {
  const sourceValue = source || 'manual';
  let added = 0;

  for (let start = 0; start < rows.length; start += IMPORT_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + IMPORT_CHUNK_SIZE);
    const statements = chunk.map((row) =>
      db
        .prepare(
          "INSERT INTO subscribers (email,name,status,source,created_at,updated_at) VALUES (?,?,'active',?,?,?) ON CONFLICT(email) DO NOTHING",
        )
        .bind(row.email, row.name, sourceValue, now, now),
    );
    if (statements.length === 0) continue;
    const results = await db.batch(statements);
    for (const result of results) added += result.meta?.changes ?? 0;
  }

  return { added, skipped: rows.length - added };
}

export interface SubscriberListOptions {
  q?: string;
  status?: string;
  page?: number;
  pageSize?: number;
}

export interface SubscriberCounts {
  all: number;
  active: number;
  unsubscribed: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function normalizeStatus(value: string | undefined): SubscriberStatus | null {
  return value === 'active' || value === 'unsubscribed' ? value : null;
}

export async function listSubscribers(
  db: D1Database,
  opts: SubscriberListOptions = {},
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
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM subscribers ${clause}`)
    .bind(...params)
    .first<{ total: number }>();
  const total = totalRow?.total ?? 0;

  const items = await db
    .prepare(`SELECT id,email,name,status,source,created_at,updated_at FROM subscribers ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .bind(...params, pageSize, (page - 1) * pageSize)
    .all<SubscriberRow>();

  return { items: items.results ?? [], total, page, pageSize };
}

export async function countSubscribers(db: D1Database): Promise<SubscriberCounts> {
  const result = await db.prepare('SELECT status, COUNT(*) AS n FROM subscribers GROUP BY status').all<{ status: SubscriberStatus; n: number }>();
  const counts: SubscriberCounts = { all: 0, active: 0, unsubscribed: 0 };
  for (const row of result.results ?? []) {
    counts.all += row.n;
    if (row.status === 'active') counts.active += row.n;
    else if (row.status === 'unsubscribed') counts.unsubscribed += row.n;
  }
  return counts;
}

export async function setSubscriberStatus(db: D1Database, id: number, status: SubscriberStatus): Promise<number> {
  const result = await db
    .prepare('UPDATE subscribers SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, new Date().toISOString(), id)
    .run();
  return result.meta?.changes ?? 0;
}

export async function deleteSubscriber(db: D1Database, id: number): Promise<number> {
  const result = await db.prepare('DELETE FROM subscribers WHERE id = ?').bind(id).run();
  return result.meta?.changes ?? 0;
}

export async function exportRows(db: D1Database): Promise<{ email: string; name: string; status: string; created_at: string }[]> {
  const result = await db
    .prepare('SELECT email,name,status,created_at FROM subscribers ORDER BY created_at DESC, id DESC')
    .all<{ email: string; name: string; status: string; created_at: string }>();
  return result.results ?? [];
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
