// Auth primitives for the mail desk: password check, signed session cookie, login throttling.
// Everything here is pure Web Crypto (crypto.subtle, TextEncoder, btoa/atob) so the exact same
// code runs inside the Worker and inside the Node test runner — no Node-only modules.

const encoder = new TextEncoder();
const SESSION_VERSION = 'v1';
const COOKIE_NAME = 'icaiming_mail';
const REMEMBER_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SHORT_SESSION_SECONDS = 12 * 60 * 60; // 12 hours

export const SESSION_COOKIE_NAME = COOKIE_NAME;
export const REMEMBER_MAX_AGE = REMEMBER_SECONDS;

export interface SessionPayload {
  v: 1;
  iat: number;
  exp: number;
}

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

// Constant-time comparison over the raw bytes: no early exit, no length-dependent branch.
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

async function hmacBytes(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

// Both sides are hashed first so the comparison never depends on the password length.
// An empty input or an empty stored password is always a failure (never "logged in" by accident).
export async function checkPassword(input: string, expected: string): Promise<boolean> {
  if (!input || !expected) return false;
  const [left, right] = await Promise.all([sha256Bytes(input), sha256Bytes(expected)]);
  return timingSafeEqual(left, right);
}

export async function signSession(secret: string, remember: boolean, now = Date.now()): Promise<string> {
  const payload: SessionPayload = {
    v: 1,
    iat: now,
    exp: now + (remember ? REMEMBER_SECONDS : SHORT_SESSION_SECONDS) * 1000,
  };
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await hmacBytes(secret, `${SESSION_VERSION}.${payloadB64}`);
  return `${SESSION_VERSION}.${payloadB64}.${bytesToBase64Url(signature)}`;
}

export async function verifySession(secret: string, value: string, now = Date.now()): Promise<boolean> {
  if (!secret || !value) return false;
  try {
    const parts = value.split('.');
    if (parts.length !== 3) return false;
    const [version, payloadB64, signatureB64] = parts;
    if (version !== SESSION_VERSION || !payloadB64 || !signatureB64) return false;

    const provided = base64UrlToBytes(signatureB64);
    if (!provided) return false;
    const expected = await hmacBytes(secret, `${version}.${payloadB64}`);
    if (!timingSafeEqual(provided, expected)) return false;

    const payloadBytes = base64UrlToBytes(payloadB64);
    if (!payloadBytes) return false;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as Partial<SessionPayload>;
    if (payload.v !== 1) return false;
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number') return false;
    if (!Number.isFinite(payload.exp) || payload.exp <= now) return false;
    return true;
  } catch {
    return false;
  }
}

// Token used by /mail/unsubscribe links: HMAC(secret, "unsubscribe:<email>").
export async function unsubscribeToken(secret: string, email: string): Promise<string> {
  return bytesToBase64Url(await hmacBytes(secret, `unsubscribe:${email.toLowerCase()}`));
}

export async function verifyUnsubscribeToken(secret: string, email: string, token: string): Promise<boolean> {
  if (!secret || !email || !token) return false;
  const provided = base64UrlToBytes(token);
  if (!provided) return false;
  const expected = base64UrlToBytes(await unsubscribeToken(secret, email));
  if (!expected) return false;
  return timingSafeEqual(provided, expected);
}

export function sessionCookie(value: string, remember: boolean, secure: boolean): string {
  const parts = [`${COOKIE_NAME}=${value}`, 'Path=/mail', 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  if (remember) parts.push(`Max-Age=${REMEMBER_SECONDS}`);
  return parts.join('; ');
}

export function clearCookie(secure: boolean): string {
  const parts = [`${COOKIE_NAME}=`, 'Path=/mail', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// Login throttle: at most 5 failures per IP inside a 10-minute sliding window.
const THROTTLE_WINDOW_MS = 10 * 60 * 1000;
const THROTTLE_MAX_FAILURES = 5;

interface ThrottleEntry {
  failures: number;
  firstAt: number;
}

const loginFailures = new Map<string, ThrottleEntry>();

function pruneEntry(ip: string, now: number): ThrottleEntry | null {
  const entry = loginFailures.get(ip);
  if (!entry) return null;
  if (now - entry.firstAt >= THROTTLE_WINDOW_MS) {
    loginFailures.delete(ip);
    return null;
  }
  return entry;
}

export function loginBlocked(ip: string, now = Date.now()): { blocked: boolean; retryAfter: number } {
  const entry = pruneEntry(ip, now);
  if (!entry || entry.failures < THROTTLE_MAX_FAILURES) return { blocked: false, retryAfter: 0 };
  return { blocked: true, retryAfter: Math.max(1, Math.ceil((entry.firstAt + THROTTLE_WINDOW_MS - now) / 1000)) };
}

export function recordLoginFailure(ip: string, now = Date.now()): { blocked: boolean; retryAfter: number } {
  const entry = pruneEntry(ip, now);
  const next: ThrottleEntry = entry ? { failures: entry.failures + 1, firstAt: entry.firstAt } : { failures: 1, firstAt: now };
  loginFailures.set(ip, next);
  if (next.failures < THROTTLE_MAX_FAILURES) return { blocked: false, retryAfter: 0 };
  return { blocked: true, retryAfter: Math.max(1, Math.ceil((next.firstAt + THROTTLE_WINDOW_MS - now) / 1000)) };
}

export function clearLoginFailures(ip: string): void {
  loginFailures.delete(ip);
}

export function resetLoginThrottle(): void {
  loginFailures.clear();
}
