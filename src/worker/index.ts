import type { Env } from '../server/r2';
import type { Handler } from './shared';
import { answerbook, collection, hotboard, postBySlug, postList } from './handlers/api';
import { contact } from './handlers/contact';
import { subscribe } from './handlers/subscribe';
import { mail } from './mail/handlers';
import { articleShellBlocked, blogPost } from './handlers/blog';
import { media, animeImage } from './handlers/media';
import { rss, sitemap } from './handlers/feeds';

// Order matters: fixed /api paths must come before the generic /api/:collection route.
// Captured groups are passed to handlers still percent-encoded; each handler decodes what it needs.
// Methods default to read-only; the contact form is the only route that accepts a POST body.
// 每日新闻暂时屏蔽：/api/daily-news 会落到通用 /api/:collection 返回 404，/daily-image/* 落到静态 404。
// 恢复时把 /api/daily-news 与 /daily-image/([^/]+) 两条路由以及 dailyNews、dailyImage 的 import 加回。
const routes: { pattern: RegExp; handler: Handler; methods?: string[] }[] = [
  { pattern: /^\/api\/posts$/, handler: postList },
  { pattern: /^\/api\/post\/([^/]+)$/, handler: postBySlug },
  { pattern: /^\/api\/answerbook$/, handler: answerbook },
  { pattern: /^\/api\/hotboard$/, handler: hotboard },
  { pattern: /^\/api\/contact$/, handler: contact, methods: ['POST'] },
  { pattern: /^(?:\/api\/subscribe(?:\/status)?|\/api\/internal\/mail-maintenance|\/subscribe\/(?:confirm|renew))$/, handler: subscribe, methods: ['GET', 'HEAD', 'POST'] },
  // The mail desk owns every /mail path (page, assets, API, unsubscribe); keep it ahead of /api/:collection.
  { pattern: /^\/mail(?:\/.*)?$/, handler: mail, methods: ['GET', 'HEAD', 'POST', 'DELETE'] },
  { pattern: /^\/api\/([^/]+)$/, handler: collection },
  { pattern: /^\/blog\/([^/]+)$/, handler: blogPost },
  { pattern: /^\/anime-image\/([^/]+)$/, handler: animeImage },
  { pattern: /^\/media\/(.+)$/, handler: media },
  { pattern: /^\/rss\.xml$/, handler: rss },
  { pattern: /^\/sitemap\.xml$/, handler: sitemap },
  { pattern: /^\/article-shell(?:\/.*)?$/, handler: articleShellBlocked },
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    // mail.icaiming.cn is the letter desk's own hostname: "/" lands on /mail and nothing
    // else of the site answers there. www.icaiming.cn/mail keeps working unchanged.
    if (url.hostname === 'mail.icaiming.cn') {
      if (url.pathname === '/') return Response.redirect(`${url.origin}/mail`, 302);
      if (!url.pathname.startsWith('/mail')) {
        return new Response('Not Found', { status: 404, headers: { 'X-Robots-Tag': 'noindex, nofollow' } });
      }
    }
    try {
      for (const { pattern, handler, methods = ['GET', 'HEAD'] } of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        if (!methods.includes(request.method)) {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: methods.join(', ') } });
        }
        return await handler(request, env, match.slice(1));
      }
      // Everything else (pages, built assets, robots.txt) is served from the static assets binding.
      // Unknown paths resolve to the 404 page through not_found_handling in wrangler.toml.
      return await env.ASSETS.fetch(request);
    } catch (error) {
      // Never let an exception escape as Cloudflare's bare 1101 page.
      console.error('[worker]', pathname, error);
      if (pathname.startsWith('/api/')) return Response.json({ error: '服务暂时不可用，请稍后重试', code: 'INTERNAL' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>服务暂时不可用 — IC Aiming</title><h1>服务暂时不可用</h1><p>页面暂时无法加载，请稍后重试。</p><p><a href="">重新加载</a> · <a href="/">返回首页</a></p></html>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
  },
};
