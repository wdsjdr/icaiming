// The letter renderer: Markdown in, the one HTML template from mail/templates/letter.html
// (pasted here so the Worker carries it at runtime) plus a plain-text twin out.
//
// Everything that reaches the markup goes through escapeHtml first, and user Markdown is
// escaped before marked sees it, so a letter can never inject raw HTML into an inbox.

import { marked } from 'marked';

export interface LetterInput {
  subject: string;
  body: string;
  signature?: string;
  date?: string;
  preheader?: string;
}

const SERIF = "Iowan Old Style, Palatino Linotype, Noto Serif CJK SC, Songti SC, SimSun, serif";
const MONO = 'Cascadia Code, Consolas, monospace';
const PREHEADER_LIMIT = 88;

const DEFAULT_SIGNATURE = 'Aiming';
const DEFAULT_FOOTER = '这封信由我本人发出，直接回复即可。';
const DEFAULT_BRAND = 'IC AIMING · LETTER';
const DEFAULT_HOME = 'ICAIMING.CN';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Asia/Shanghai, always. Spacing between digits and 年月日 is part of the house style.
export function formatChineseDate(date?: Date): string {
  const when = date ?? new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(when);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  if (!year || !month || !day) return formatChineseDateFallback(when);
  return `${year} 年 ${month} 月 ${day} 日`;
}

function formatChineseDateFallback(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()} 年 ${shifted.getUTCMonth() + 1} 月 ${shifted.getUTCDate()} 日`;
}

// Markdown -> readable plain text: no fences, no hashes, links become "text (url)".
export function markdownToText(markdown: string): string {
  let text = String(markdown ?? '').replace(/\r\n?/g, '\n');

  // Fenced code blocks: keep the code, drop the fence and any language hint.
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code: string) => code);
  text = text.replace(/~~~[^\n]*\n([\s\S]*?)~~~/g, (_match, code: string) => code);

  // Images before links: ![alt](url) -> alt.
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, '$1');
  // Links: [text](url) -> text（url）; autolinks <https://…> -> the bare url.
  text = text.replace(/\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, label: string, url: string) =>
    label.trim() ? `${label.trim()}（${url}）` : url,
  );
  text = text.replace(/<(https?:\/\/[^>\s]+)>/g, '$1');

  // Headings and blockquotes.
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s{0,3}>\s?/gm, '');

  // Lists: "- item", "* item", "1. item".
  text = text.replace(/^\s{0,3}[-*+]\s+/gm, '');
  text = text.replace(/^\s{0,3}\d+[.)]\s+/gm, '');

  // Horizontal rules.
  text = text.replace(/^\s{0,3}([-*_])\s*(?:\1\s*){2,}$/gm, '');

  // Inline emphasis and code spans.
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  text = text.replace(/(^|[\s(])_([^_\n]+)_/g, '$1$2');

  // Table plumbing: keep cell text, drop separator rows and pipes.
  text = text.replace(/^\s{0,3}\|?[\s:|-]{3,}\|?\s*$/gm, '');
  text = text.replace(/^\s*\|(.*)\|\s*$/gm, (_match, row: string) =>
    row
      .split('|')
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join('  '),
  );

  // Collapse the whitespace Markdown leaves behind.
  const lines = text.split('\n').map((line) => line.replace(/[ \t]+$/g, ''));
  const collapsed: string[] = [];
  for (const line of lines) {
    if (!line.trim() && collapsed.length && !collapsed[collapsed.length - 1]) continue;
    collapsed.push(line);
  }
  return collapsed.join('\n').trim();
}

// First line of the letter, stripped of markup, for the inbox preview row.
function derivePreheader(markdown: string): string {
  const plain = markdownToText(markdown)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => Boolean(line));
  if (!plain) return '';
  const stripped = plain.replace(/[#>*_~`|]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(stripped).slice(0, PREHEADER_LIMIT).join('');
}

const STYLES: Record<string, string> = {
  p: 'margin:0 0 20px',
  h1: `margin:32px 0 12px;font-family:${SERIF};font-size:24px;line-height:1.4;font-weight:400;color:#2f352e`,
  h2: `margin:32px 0 12px;font-family:${SERIF};font-size:20px;line-height:1.5;font-weight:400;color:#2f352e`,
  h3: `margin:26px 0 10px;font-family:${SERIF};font-size:17px;line-height:1.5;font-weight:600;color:#2f352e`,
  a: 'color:#4e6550;text-decoration:underline;text-underline-offset:3px',
  blockquote: 'margin:24px 0;padding:2px 0 2px 18px;border-left:2px solid #c9cbbd;color:#5c635a',
  ul: 'margin:0 0 20px;padding-left:22px',
  ol: 'margin:0 0 20px;padding-left:22px',
  li: 'margin:0 0 8px',
  code: `font-family:${MONO};font-size:13.5px;background:#f0eee4;padding:2px 5px;border-radius:3px`,
  pre: `margin:0 0 20px;padding:14px 16px;background:#f0eee4;border:1px solid #e3e1d6;border-radius:4px;overflow:auto`,
  hr: 'border:0;border-top:1px solid #e3e1d6;margin:28px 0',
  img: 'max-width:100%;height:auto;border:0',
  strong: 'font-weight:600;color:#2f352e',
  table: 'border-collapse:collapse;width:100%;margin:0 0 20px;font-size:14.5px',
  th: 'border:1px solid #dddcd2;padding:8px 10px;text-align:left;font-weight:600',
  td: 'border:1px solid #dddcd2;padding:8px 10px;text-align:left',
};

const PRE_CODE_STYLE = `font-family:${MONO};font-size:13px;line-height:1.7;background:transparent;padding:0`;

const STYLE_TAG = /<(\/?)(p|h1|h2|h3|blockquote|ul|ol|li|pre|code|hr|img|strong|table|th|td|a)\b([^>]*)>/g;

// marked hands back bare tags; mail clients need the styles inline. One pass, so the styles we
// insert are never re-scanned, and <code> inside <pre> gets the flat treatment instead of chips.
function inlineStyles(html: string): string {
  let preDepth = 0;
  return html.replace(STYLE_TAG, (match, closing: string, name: string, attrs: string) => {
    const tag = name.toLowerCase();
    if (closing) {
      if (tag === 'pre') preDepth = Math.max(0, preDepth - 1);
      return match;
    }
    let style = STYLES[tag] ?? '';
    if (tag === 'code' && preDepth > 0) style = PRE_CODE_STYLE;
    if (tag === 'pre') preDepth += 1;
    if (!style) return match;
    if (/\bstyle\s*=/.test(attrs)) return match;
    return `<${name}${attrs} style="${style}">`;
  });
}

function markdownToHtml(markdown: string): string {
  const escaped = String(markdown ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const parsed = marked.parse(escaped, { gfm: true, breaks: true, async: false });
  const html = typeof parsed === 'string' ? parsed : '';
  return inlineStyles(html).trim();
}

function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
}

// The compose form submits a native date input value (YYYY-MM-DD); the letter head
// uses the same Chinese date style as formatChineseDate.
function displayDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const [, year, month, day] = match;
  if (!year || !month || !day) return value;
  return `${Number(year)} 年 ${Number(month)} 月 ${Number(day)} 日`;
}

export function renderLetter(input: LetterInput): { html: string; text: string; preheader: string; date: string } {
  const subject = String(input.subject ?? '').trim();
  const body = String(input.body ?? '');
  const signature = String(input.signature ?? '').trim() || DEFAULT_SIGNATURE;
  const requestedDate = String(input.date ?? '').trim().slice(0, 40);
  const date = requestedDate ? displayDate(requestedDate) : formatChineseDate();
  const preheader = Array.from(String(input.preheader ?? '').trim() || derivePreheader(body)).slice(0, PREHEADER_LIMIT).join('');

  const bodyHtml = markdownToHtml(body);
  const textBody = paragraphs(markdownToText(body));

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<style>
  body { margin:0; padding:0; background:#efede5; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; color-scheme: light; }
  table { border-collapse:collapse; mso-table-lspace:0pt; mso-table-rspace:0pt; }
  td { padding:0; }
  img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }

  .preheader { display:none !important; visibility:hidden; opacity:0; color:transparent; height:0; width:0; max-height:0; max-width:0; overflow:hidden; font-size:1px; line-height:1px; mso-hide:all; }
  .outer { width:100%; background:#efede5; }
  .outer-pad { padding:36px 12px 44px; }
  .card { width:600px; max-width:600px; background:#fdfcf8; border:1px solid #dddcd2; border-radius:5px; }
  .pad { padding-left:46px; padding-right:46px; }
  .masthead { padding-top:28px; }
  .wordmark { font-family:${MONO}; font-size:11px; font-weight:600; letter-spacing:.34em; color:#4e6550; }
  .date { font-family:${MONO}; font-size:10px; letter-spacing:.12em; color:#8f9184; }
  .rule { height:1px; background:#dddcd2; font-size:0; line-height:0; }
  .rule-thin { height:1px; background:#e6e4d9; font-size:0; line-height:0; }

  .subject { margin:40px 0 0; font-family:${SERIF}; font-size:29px; line-height:1.35; font-weight:400; color:#2f352e; letter-spacing:-.01em; }
  .body { margin-top:20px; font-family:${SERIF}; font-size:16px; line-height:1.95; color:#2f352e; }
  .body p { margin:0 0 20px; }

  .sign { margin-top:34px; }
  .sign-rule { width:34px; height:1px; background:#c9cbbd; margin-bottom:16px; font-size:0; line-height:0; }
  .sign-name { font-family:${SERIF}; font-size:17px; line-height:1.6; color:#2f352e; }
  .sign-note { margin-top:8px; font-family:${MONO}; font-size:9px; letter-spacing:.24em; color:#8f9184; }

  .foot { padding-top:34px; padding-bottom:30px; }
  .foot-text { margin-top:14px; font-family:${MONO}; font-size:9.5px; line-height:1.8; letter-spacing:.08em; color:#8f9184; }
  .foot-muted { margin-top:4px; color:#a8a99c; }

  @media only screen and (max-width:620px) {
    .outer-pad { padding:0 !important; }
    .card { width:100% !important; max-width:100% !important; border:0 !important; border-radius:0 !important; }
    .pad { padding-left:24px !important; padding-right:24px !important; }
    .masthead { padding-top:24px !important; }
    .subject { margin-top:32px !important; font-size:24px !important; }
    .body { font-size:15.5px !important; line-height:1.9 !important; }
    .date { display:none !important; }
  }
</style>
</head>
<body>
<div class="preheader">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="outer">
  <tr>
    <td align="center" class="outer-pad">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="card">
        <tr>
          <td class="pad masthead">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="left" class="wordmark">IC AIMING</td>
                <td align="right" class="date">${escapeHtml(date)}</td>
              </tr>
            </table>
            <div class="rule" style="margin-top:18px"></div>
          </td>
        </tr>
        <tr>
          <td class="pad">
            <h1 class="subject">${escapeHtml(subject)}</h1>
            <div class="body">${bodyHtml}</div>
            <div class="sign">
              <div class="sign-rule"></div>
              <div class="sign-name">${escapeHtml(signature)}</div>
              <div class="sign-note">ICAIMING.CN</div>
            </div>
          </td>
        </tr>
        <tr>
          <td class="pad foot">
            <div class="rule-thin"></div>
            <div class="foot-text">${DEFAULT_FOOTER}</div>
            <div class="foot-text foot-muted">${DEFAULT_BRAND}</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  const text = [textBody, '', '--', signature, DEFAULT_HOME, '', DEFAULT_FOOTER, DEFAULT_BRAND]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { html, text, preheader, date };
}

// ---------------------------------------------------------------------------------------------
// Subscription notices: confirmation and renewal reminders, sharing the letter paper look.
// ---------------------------------------------------------------------------------------------

export type SubscriptionNoticeKind = 'confirm' | 'renew-3d' | 'renew-1d';

export interface SubscriptionNoticeInput {
  kind: SubscriptionNoticeKind;
  link: string;
  expiresAt?: string;
  unsubscribeUrl?: string;
}

const SUBSCRIPTION_SUBJECTS: Record<SubscriptionNoticeKind, string> = {
  confirm: '确认订阅 IC Aiming 的订阅刊',
  'renew-3d': '你的订阅刊名额还有 3 天到期',
  'renew-1d': '你的订阅刊名额明天到期',
};

const SUBSCRIPTION_PREHEADERS: Record<SubscriptionNoticeKind, string> = {
  confirm: '点一下按钮，确认订阅 IC Aiming 的订阅刊。',
  'renew-3d': '订阅刊名额还有 3 天到期，续订可从原到期日顺延 30 天。',
  'renew-1d': '订阅刊名额明天到期，续订可从原到期日顺延 30 天。',
};

export function renderSubscriptionNotice(
  input: SubscriptionNoticeInput,
): { subject: string; html: string; text: string; preheader: string } {
  const kind = input.kind;
  const subject = SUBSCRIPTION_SUBJECTS[kind];
  const preheader = Array.from(SUBSCRIPTION_PREHEADERS[kind]).slice(0, PREHEADER_LIMIT).join('');
  const link = String(input.link ?? '').trim();
  const expiresDate = input.expiresAt ? new Date(input.expiresAt) : null;
  const expiresText = expiresDate && !Number.isNaN(expiresDate.getTime()) ? formatChineseDate(expiresDate) : '';
  const unsubscribeUrl = String(input.unsubscribeUrl ?? '').trim();
  const unsubPrompt = kind === 'confirm' ? '不想再收到订阅邮件？' : '不想再收到提醒？';

  let cta: string;
  let intro: string;
  let detail: string;
  if (kind === 'confirm') {
    cta = '确认订阅';
    intro = '感谢你订阅 IC Aiming 的订阅刊。请点击下面的按钮确认订阅。';
    detail = '确认后名额保留 30 天，到期前会发邮件提醒你续订；之后的新番导视、每日新闻这类内容会发到这个邮箱。如果你没有点过订阅，忽略这封邮件即可，占位会在 24 小时后自动释放。';
  } else if (kind === 'renew-3d') {
    cta = '续订 30 天';
    intro = `你的订阅刊名额还有 3 天到期，到期时间为 ${expiresText || '近期'}。`;
    detail = '续订一次会从原到期日顺延 30 天；如果到期没有续订，名额会自动放出来。';
  } else {
    cta = '续订 30 天';
    intro = `你的订阅刊名额明天到期，到期时间为 ${expiresText || '近期'}，还有不到 1 天。`;
    detail = '续订一次会从原到期日顺延 30 天；如果到期没有续订，名额会自动放出来。';
  }

  const ctaHtml = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px">
                <tr>
                  <td align="center" bgcolor="#4e6550" class="cta-cell" style="border-radius:4px;background:#4e6550">
                    <a href="${escapeHtml(link)}" target="_blank" class="cta-link" style="display:inline-block;padding:12px 26px;font-family:${SERIF};font-size:15px;line-height:1.4;color:#ffffff;text-decoration:none;border-radius:4px">${escapeHtml(cta)}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 6px;font-family:${MONO};font-size:11px;line-height:1.7;color:#8f9184">如果按钮无法点击，请复制下面的链接到浏览器打开：</p>
              <div class="url">${escapeHtml(link)}</div>`;

  const bodyParts: string[] = [`<p>${escapeHtml(intro)}</p>`, ctaHtml, `<p>${escapeHtml(detail)}</p>`];
  if (unsubscribeUrl) {
    bodyParts.push(
      `<p class="unsub">${unsubPrompt}<a href="${escapeHtml(unsubscribeUrl)}" target="_blank" style="color:#4e6550;text-decoration:underline">退订</a></p>`,
    );
  }
  const bodyHtml = bodyParts.join('\n              ');

  const date = formatChineseDate();
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<style>
  body { margin:0; padding:0; background:#efede5; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; color-scheme: light; }
  table { border-collapse:collapse; mso-table-lspace:0pt; mso-table-rspace:0pt; }
  td { padding:0; }
  img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }

  .preheader { display:none !important; visibility:hidden; opacity:0; color:transparent; height:0; width:0; max-height:0; max-width:0; overflow:hidden; font-size:1px; line-height:1px; mso-hide:all; }
  .outer { width:100%; background:#efede5; }
  .outer-pad { padding:36px 12px 44px; }
  .card { width:600px; max-width:600px; background:#fdfcf8; border:1px solid #dddcd2; border-radius:5px; }
  .pad { padding-left:46px; padding-right:46px; }
  .masthead { padding-top:28px; }
  .wordmark { font-family:${MONO}; font-size:11px; font-weight:600; letter-spacing:.34em; color:#4e6550; }
  .date { font-family:${MONO}; font-size:10px; letter-spacing:.12em; color:#8f9184; }
  .rule { height:1px; background:#dddcd2; font-size:0; line-height:0; }
  .rule-thin { height:1px; background:#e6e4d9; font-size:0; line-height:0; }

  .subject { margin:40px 0 0; font-family:${SERIF}; font-size:29px; line-height:1.35; font-weight:400; color:#2f352e; letter-spacing:-.01em; }
  .body { margin-top:20px; font-family:${SERIF}; font-size:16px; line-height:1.95; color:#2f352e; }
  .body p { margin:0 0 20px; }
  .cta-cell { border-radius:4px; }
  .cta-link { display:inline-block; padding:12px 26px; font-family:${SERIF}; font-size:15px; line-height:1.4; color:#ffffff; text-decoration:none; border-radius:4px; }
  .url { margin:0 0 20px; font-family:${MONO}; font-size:12px; line-height:1.7; color:#4e6550; word-break:break-all; }
  .unsub { margin:26px 0 0; font-family:${MONO}; font-size:11px; line-height:1.8; color:#8f9184; }
  .unsub a { color:#4e6550; text-decoration:underline; }

  .foot { padding-top:34px; padding-bottom:30px; }
  .foot-text { margin-top:14px; font-family:${MONO}; font-size:9.5px; line-height:1.8; letter-spacing:.08em; color:#8f9184; }
  .foot-muted { margin-top:4px; color:#a8a99c; }

  @media only screen and (max-width:620px) {
    .outer-pad { padding:0 !important; }
    .card { width:100% !important; max-width:100% !important; border:0 !important; border-radius:0 !important; }
    .pad { padding-left:24px !important; padding-right:24px !important; }
    .masthead { padding-top:24px !important; }
    .subject { margin-top:32px !important; font-size:24px !important; }
    .body { font-size:15.5px !important; line-height:1.9 !important; }
    .date { display:none !important; }
  }
</style>
</head>
<body>
<div class="preheader">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="outer">
  <tr>
    <td align="center" class="outer-pad">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="card">
        <tr>
          <td class="pad masthead">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="left" class="wordmark">IC AIMING</td>
                <td align="right" class="date">${escapeHtml(date)}</td>
              </tr>
            </table>
            <div class="rule" style="margin-top:18px"></div>
          </td>
        </tr>
        <tr>
          <td class="pad">
            <h1 class="subject">${escapeHtml(subject)}</h1>
            <div class="body">
              ${bodyHtml}
            </div>
          </td>
        </tr>
        <tr>
          <td class="pad foot">
            <div class="rule-thin"></div>
            <div class="foot-text">这封邮件由系统自动发出，是订阅相关的通知。</div>
            <div class="foot-text foot-muted">IC AIMING · SUBSCRIPTION</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  const textLines: string[] = [subject, '', intro, `${cta}：${link}`, detail];
  if (unsubscribeUrl) textLines.push('', `${unsubPrompt}退订：${unsubscribeUrl}`);
  textLines.push('', '这封邮件由系统自动发出，是订阅相关的通知。', 'IC AIMING · SUBSCRIPTION');
  const text = textLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  return { subject, html, text, preheader };
}
