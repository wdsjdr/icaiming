import { errorResponse, HttpError, type Env } from '../../server/r2';
import { isAllowedPublicOrigin, type Handler } from '../shared';

const resendEndpoint = 'https://api.resend.com/emails';
const maxBodyBytes = 16_000;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const fallbackTo = 'contact@icaiming.cn';
const fallbackMailbox = '3043927908@qq.com';
const fallbackFrom = 'IC Aiming <noreply@icaiming.cn>';

// Per-isolate memory throttle, not a durable rate limit: it only has to stop scripted floods.
// The same isolate serves a burst from one address, so three attempts per ten minutes is enough.
const throttleWindowMs = 10 * 60_000;
const throttleLimit = 3;
const throttleHits = new Map<string, number[]>();
export function resetContactThrottle() { throttleHits.clear(); }

function throttle(ip: string) {
  const now = Date.now();
  const hits = (throttleHits.get(ip) ?? []).filter((at) => now - at < throttleWindowMs);
  if (hits.length >= throttleLimit) { throttleHits.set(ip, hits); throw new HttpError(429, '留言太频繁，请稍后再试'); }
  hits.push(now);
  throttleHits.set(ip, hits);
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
const field = (body: Record<string, unknown>, name: string) => typeof body[name] === 'string' ? (body[name] as string).trim() : '';
const cell = (label: string, value: string) => `<tr><td style="padding:5px 0 5px 24px;color:#8a8a86;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:5px 24px 5px 0;color:#111;vertical-align:top">${value}</td></tr>`;

// The message is the only free-form field, so the layout stays a plain table with inline styles.
function buildHtml(name: string, email: string, sentAt: string, message: string) {
  return `<div style="background:#f6f6f4;padding:24px;font:13px/1.7 -apple-system,'Segoe UI',sans-serif;color:#111">
<table role="presentation" style="width:100%;max-width:560px;border-collapse:collapse;background:#fff;border:1px solid #e2e2df;border-radius:6px"><tbody>
<tr><td colspan="2" style="padding:20px 24px 0;font:11px/1.6 'SF Mono',monospace;letter-spacing:.12em;color:#a0a09c;text-transform:uppercase">IC Aiming / Contact</td></tr>
<tr><td colspan="2" style="padding:10px 24px 6px"><strong style="font-size:17px;font-weight:600">新的站点留言</strong></td></tr>
${cell('称呼', escapeHtml(name))}
${cell('邮箱', escapeHtml(email))}
${cell('时间', escapeHtml(sentAt))}
${cell('留言', escapeHtml(message).replace(/\r?\n/g, '<br>'))}
<tr><td colspan="2" style="padding:14px 24px 18px;border-top:1px solid #eee;color:#a0a09c;font-size:12px">直接回复本邮件即可联系留言者。</td></tr>
</tbody></table></div>`;
}

export const contact: Handler = async (request, env) => {
  try {
    if (request.method !== 'POST') throw new HttpError(405, '请求方法不被允许');
    const origin = request.headers.get('Origin');
    if (!isAllowedPublicOrigin(request, origin)) throw new HttpError(403, '请求来源不被允许');
    if (!(request.headers.get('Content-Type') ?? '').includes('application/json')) throw new HttpError(415, '请求格式不正确');
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > maxBodyBytes) throw new HttpError(413, '留言内容过长');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, '请求格式不正确'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, '请求格式不正确');
    const body = parsed as Record<string, unknown>;

    const name = field(body, 'name');
    const email = field(body, 'email');
    const message = field(body, 'message');
    const valid = name.length >= 1 && name.length <= 60 && email.length <= 254 && emailPattern.test(email) && message.length >= 1 && message.length <= 2000;
    if (!valid) throw new HttpError(400, '请填写完整且有效的称呼、邮箱和留言');

    // Honeypot: bots fill every field, so a non-empty `website` gets the success response and no mail.
    if (field(body, 'website')) return Response.json({ ok: true }, { status: 200 });

    throttle(request.headers.get('CF-Connecting-IP') ?? 'unknown');

    const from = env.CONTACT_FROM ?? fallbackFrom;
    const sentAt = new Date().toISOString();
    const subject = `[站点留言] ${name.replaceAll('\r', '').replaceAll('\n', '')}`;
    const html = buildHtml(name, email, sentAt, message);
    const text = `称呼：${name}\n邮箱：${email}\n时间：${sentAt}\n\n${message}`;

    // Cloudflare Email Service is preferred: this account's Workers get an empty 400 from
    // an edge in front of api.resend.com, so the Resend path below is only a fallback.
    if (env.EMAIL) {
      try {
        await env.EMAIL.send({ from, to: env.CONTACT_MAILBOX ?? fallbackMailbox, subject, html, text, replyTo: email });
      } catch (error) {
        const code = (error as { code?: string }).code ?? (error instanceof Error ? error.message : String(error));
        console.error('[contact] email binding', code);
        throw new HttpError(502, '留言发送失败，请稍后重试，或直接发邮件到 contact@icaiming.cn');
      }
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const key = env.RESEND_API_KEY;
    if (!key) { console.error('[contact] RESEND_API_KEY is missing'); throw new HttpError(503, '邮件服务尚未配置', 'MAIL_UNAVAILABLE'); }

    const payload = {
      from,
      to: [env.CONTACT_TO ?? fallbackTo],
      reply_to: email,
      subject,
      html,
      text,
    };

    const response = await fetch(resendEndpoint, {
      method: 'POST',
      // Resend rejects requests without a User-Agent and Workers sends none by default,
      // which on some edges surfaces as a zero-length 400 before the request reaches Resend.
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'icaiming-contact/1.0 (+https://www.icaiming.cn)',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // Never log the visitor's address: only the provider's status and a short excerpt.
      // A missing `cf-ray` means the response came from an edge in front of Resend.
      const detail = await response.text().catch(() => '');
      const ray = response.headers.get('cf-ray') ?? 'no-cf-ray';
      const type = response.headers.get('content-type') ?? 'no-content-type';
      console.error('[contact] resend', response.status, ray, type, detail.slice(0, 300));
      throw new HttpError(502, '留言发送失败，请稍后重试，或直接发邮件到 contact@icaiming.cn');
    }
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return errorResponse(error); }
};
