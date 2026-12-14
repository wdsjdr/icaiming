// A very small SMTP client for Resend's submission port, plus the MIME builder behind it.
//
// Two halves, deliberately independent:
//   - buildMimeMessage / parseSmtpReplyBuffer are pure and coverable by node:test.
//   - sendMail speaks to smtp.resend.com:465 over Workers sockets (implicit TLS).
//
// The socket module is loaded lazily because `cloudflare:sockets` only exists inside workerd;
// a static import would make this file unloadable by the node test runner, which is also why
// the specifier is kept in a variable (bundlers must not try to resolve it at build time).

import type { Env } from '../../server/r2';

export interface MailAttachment {
  filename: string;
  contentType: string;
  contentBase64: string;
}

export interface OutgoingMail {
  from: { name: string; email: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments?: MailAttachment[];
}

export class SmtpError extends Error {
  stage: string;
  code?: number;

  constructor(stage: string, message: string, code?: number) {
    super(message);
    this.name = 'SmtpError';
    this.stage = stage;
    this.code = code;
  }
}

const SMTP_HOST = 'smtp.resend.com';
const SMTP_PORT = 465;
const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
const STEP_TIMEOUT_MS = 10_000;
const OVERALL_TIMEOUT_MS = 30_000;
const BASE64_LINE_LENGTH = 76;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ENCODER = new TextEncoder();

// ---------------------------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------------------------

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    out += BASE64_ALPHABET[first >> 2];
    out += BASE64_ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    out += second === undefined ? '=' : BASE64_ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    out += third === undefined ? '=' : BASE64_ALPHABET[third & 0x3f];
  }
  return out;
}

function base64OfText(text: string): string {
  return toBase64(ENCODER.encode(text));
}

function wrapBase64(base64: string): string {
  const clean = base64.replace(/\s+/g, '');
  let out = '';
  for (let index = 0; index < clean.length; index += BASE64_LINE_LENGTH) {
    out += `${clean.slice(index, index + BASE64_LINE_LENGTH)}\r\n`;
  }
  return out.endsWith('\r\n') ? out.slice(0, -2) : out;
}

// An encoded-word may not exceed 75 characters, and must not split a multi-byte character:
// so we cut by UTF-8 bytes with room for the `=?UTF-8?B?` / `?=` wrapper (45 keeps us safe).
function encodeWords(value: string): string {
  const words: string[] = [];
  let chunk: number[] = [];
  for (const char of value) {
    const bytes = ENCODER.encode(char);
    if (chunk.length + bytes.length > 45 && chunk.length) {
      words.push(`=?UTF-8?B?${toBase64(new Uint8Array(chunk))}?=`);
      chunk = [];
    }
    for (const byte of bytes) chunk.push(byte);
  }
  if (chunk.length) words.push(`=?UTF-8?B?${toBase64(new Uint8Array(chunk))}?=`);
  return words.join('\r\n ');
}

function needsEncoding(value: string): boolean {
  // Control characters, anything non-ASCII, or a literal "?=" that would confuse a decoder.
  return /[^\x20-\x7e]/.test(value) || value.includes('?=');
}

function encodeHeaderValue(value: string): string {
  const text = value.replace(/[\r\n]+/g, ' ').trim();
  if (!needsEncoding(text)) return text;
  return encodeWords(text);
}

function formatAddress(name: string, email: string): string {
  const address = email.replace(/[\r\n<>,;]/g, '').trim();
  const display = name.replace(/["\r\n]/g, '').trim();
  if (!display) return address;
  if (!needsEncoding(display) && !/[<>,;:]/.test(display)) return `"${display}" <${address}>`;
  return `${encodeWords(display)} <${address}>`;
}

function rfcDate(date: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${days[date.getUTCDay()]}, ${two(date.getUTCDate())} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`;
}

function sanitizeContentType(value: string): string {
  const clean = String(value ?? '').replace(/[\r\n"\\]/g, '').trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(clean) ? clean : 'application/octet-stream';
}

// ---------------------------------------------------------------------------------------------
// MIME
// ---------------------------------------------------------------------------------------------

interface BuiltMessage {
  raw: string;
  messageId: string;
  bytes: number;
}

function encodeSegment(contentType: string, content: string): string {
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(base64OfText(content)),
  ].join('\r\n');
}

function attachmentSegment(attachment: MailAttachment, index: number): string {
  const fallback = `attachment-${index + 1}`;
  const encodedName = encodeURIComponent(attachment.filename || fallback);
  return [
    `Content-Type: ${sanitizeContentType(attachment.contentType)}; name="${fallback}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${fallback}"; filename*=UTF-8''${encodedName}`,
    '',
    wrapBase64(attachment.contentBase64 ?? ''),
  ].join('\r\n');
}

export function buildMimeMessage(mail: OutgoingMail): BuiltMessage {
  const stamp = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const messageId = `<${stamp}@icaiming.cn>`;
  const mixedBoundary = `mixed-${stamp}`;
  const alternativeBoundary = `alt-${stamp}`;

  const to = mail.to.map((address) => formatAddress('', address)).join(', ');
  const cc = (mail.cc ?? []).map((address) => formatAddress('', address)).join(', ');

  const headers: string[] = [
    `From: ${formatAddress(mail.from.name, mail.from.email)}`,
    `To: ${to}`,
    ...(cc ? [`Cc: ${cc}`] : []),
    ...(mail.replyTo ? [`Reply-To: ${formatAddress('', mail.replyTo)}`] : []),
    `Subject: ${encodeHeaderValue(mail.subject)}`,
    `Date: ${rfcDate(new Date())}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'X-Mailer: IC Aiming Mail Desk',
  ];
  // BCC goes into the SMTP envelope only; a header here would hand the blind list to everyone.

  const alternative = [
    `--${alternativeBoundary}`,
    encodeSegment('text/plain', mail.text),
    `--${alternativeBoundary}`,
    encodeSegment('text/html', mail.html),
    `--${alternativeBoundary}--`,
  ].join('\r\n');

  let body: string;
  if (mail.attachments && mail.attachments.length) {
    const parts = [
      `--${mixedBoundary}`,
      `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`,
      '',
      alternative,
    ];
    mail.attachments.forEach((attachment, index) => {
      parts.push(`--${mixedBoundary}`, attachmentSegment(attachment, index));
    });
    parts.push(`--${mixedBoundary}--`);
    body = parts.join('\r\n');
    headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  } else {
    body = alternative;
    headers.push(`Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`);
  }

  const raw = dotStuff(`${headers.join('\r\n')}\r\n\r\n${body}`);
  const bytes = ENCODER.encode(raw).length;
  if (bytes > MAX_MESSAGE_BYTES) throw new SmtpError('size', '信件超过 40MB，无法发送');

  return { raw, messageId, bytes };
}

// CRLF everywhere, and SMTP dot-stuffing so a body line of "." cannot end the DATA block early.
export function dotStuff(message: string): string {
  const normalised = message.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const stuffed = normalised.replace(/(^|\n)\./g, '$1..');
  const joined = stuffed.replace(/\n/g, '\r\n');
  return joined.endsWith('\r\n') ? joined : `${joined}\r\n`;
}

// ---------------------------------------------------------------------------------------------
// Reply parsing
// ---------------------------------------------------------------------------------------------

// SMTP replies are one or more lines. Lines are `250-text` while more follow, and the final one
// is `250 text` (or bare `250`). Anything less than a complete reply is "not ready yet", so the
// caller keeps reading; whatever follows the reply stays in `rest` for the next call.
export function parseSmtpReplyBuffer(buffer: string): { reply: string; rest: string } | null {
  if (!buffer) return null;
  let position = 0;
  while (position < buffer.length) {
    const newline = buffer.indexOf('\n', position);
    if (newline < 0) return null;
    let line = buffer.slice(position, newline);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const match = /^(\d{3})([- ]?)/.exec(line);
    const end = newline + 1;
    if (match && match[2] !== '-') {
      return { reply: buffer.slice(0, end), rest: buffer.slice(end) };
    }
    if (!match && line.trim()) {
      // Not a status line at all; treat the connection as out of protocol.
      return null;
    }
    position = end;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

interface WorkerSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  close(): Promise<void>;
}

type ConnectFn = (
  address: { hostname: string; port: number },
  options?: { secureTransport?: 'on' | 'off' | 'starttls' },
) => WorkerSocket;

async function loadConnect(): Promise<ConnectFn> {
  // Imported lazily: `cloudflare:sockets` only exists inside workerd, and a static import would
  // make this file impossible for the node test runner to load. The specifier is static so
  // workerd can resolve it at runtime (a computed specifier fails module analysis).
  const module = (await import('cloudflare:sockets')) as unknown as { connect?: ConnectFn };
  if (!module || typeof module.connect !== 'function') throw new SmtpError('connect', '发信组件不可用');
  return module.connect;
}

function redact(value: string, secret: string): string {
  if (!secret) return value;
  return value.split(secret).join('***');
}

function trimReply(reply: string, secret: string): string {
  return redact(reply, secret).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function withTimeout<T>(promise: Promise<T>, ms: number, stage: string, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SmtpError(stage, message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

class Session {
  private buffer = '';
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>,
    private readonly deadline: number,
    private readonly secret: string,
  ) {}

  private stepTimeout(): number {
    // Hard 30s ceiling: once the deadline passes, the next wait is cut to its last millisecond
    // and the caller turns that into a timeout error rather than letting the send run on.
    const remaining = this.deadline - Date.now();
    return remaining > 0 ? Math.min(STEP_TIMEOUT_MS, remaining) : 1;
  }

  async write(data: string): Promise<void> {
    await withTimeout(
      this.writer.write(ENCODER.encode(data)),
      this.stepTimeout(),
      'timeout',
      '写入发信服务器超时，请稍后重试',
    );
  }

  async command(line: string, codes: number[], stage: string): Promise<string> {
    await this.write(`${line}\r\n`);
    return this.expect(codes, stage);
  }

  async expect(codes: number[], stage: string): Promise<string> {
    const reply = await this.readReply(stage);
    const code = Number.parseInt(reply.slice(0, 3), 10);
    if (!codes.includes(code)) {
      throw new SmtpError(stage, `与发信服务器通信失败（${stage}）：${trimReply(reply, this.secret)}`, code);
    }
    return reply;
  }

  private async readReply(stage: string): Promise<string> {
    const buffered = parseSmtpReplyBuffer(this.buffer);
    if (buffered) {
      this.buffer = buffered.rest;
      return buffered.reply;
    }
    for (;;) {
      const result = await withTimeout(
        this.reader.read(),
        this.stepTimeout(),
        'timeout',
        '等待发信服务器响应超时，请稍后重试',
      );
      if (result.done) throw new SmtpError(stage, '发信服务器断开了连接');
      this.buffer += this.decoder.decode(result.value, { stream: true });
      const parsed = parseSmtpReplyBuffer(this.buffer);
      if (parsed) {
        this.buffer = parsed.rest;
        return parsed.reply;
      }
    }
  }
}

export async function sendMail(env: Env, mail: OutgoingMail): Promise<{ messageId: string }> {
  const key = (env.RESEND_SMTP_KEY ?? '').trim();
  if (!key) throw new SmtpError('config', '发信密钥尚未配置');

  const { raw, messageId } = buildMimeMessage(mail);
  const deadline = Date.now() + OVERALL_TIMEOUT_MS;

  let connect: ConnectFn;
  try {
    connect = await loadConnect();
  } catch {
    throw new SmtpError('connect', '发信组件在此环境中不可用');
  }

  let socket: WorkerSocket;
  try {
    socket = connect({ hostname: SMTP_HOST, port: SMTP_PORT }, { secureTransport: 'on' });
  } catch (error) {
    throw new SmtpError('connect', `无法连接发信服务器：${redact(errorMessage(error), key).slice(0, 200)}`);
  }

  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const session = new Session(reader, writer, deadline, key);

  try {
    try {
      await withTimeout(socket.opened, STEP_TIMEOUT_MS, 'connect', '连接发信服务器超时，请稍后重试');
    } catch (error) {
      if (error instanceof SmtpError) throw error;
      throw new SmtpError('connect', '与发信服务器的加密连接失败');
    }

    await session.expect([220], 'greeting');
    await session.command('EHLO icaiming.cn', [250], 'ehlo');
    await session.command(`AUTH PLAIN ${base64OfText(`\0resend\0${key}`)}`, [235], 'auth');
    await session.command(`MAIL FROM:<${mail.from.email}>`, [250], 'mail');
    for (const address of [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])]) {
      await session.command(`RCPT TO:<${address}>`, [250, 251], 'rcpt');
    }
    await session.command('DATA', [354], 'data');
    await session.write(raw.endsWith('\r\n') ? `${raw}.\r\n` : `${raw}\r\n.\r\n`);
    await session.expect([250], 'data');
    // The server has accepted the message at this point. A slow or missing QUIT reply must
    // not turn a delivered letter into a reported failure and invite a duplicate retry.
    try {
      await session.command('QUIT', [221], 'quit');
    } catch {
      // Best effort: the message is already accepted.
    }

    return { messageId };
  } catch (error) {
    if (error instanceof SmtpError) {
      error.message = redact(error.message, key);
      throw error;
    }
    throw new SmtpError('connect', `发信失败：${redact(errorMessage(error), key).slice(0, 200)}`);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already be closed by the server.
    }
    try {
      writer.releaseLock();
    } catch {
      // Same.
    }
    try {
      await socket.close();
    } catch {
      // Nothing left to close.
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
