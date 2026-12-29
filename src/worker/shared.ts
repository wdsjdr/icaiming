import { HttpError, type Env } from '../server/r2';

export type Handler = (request: Request, env: Env, params: string[]) => Promise<Response>;

// Public site address used for emails, feeds and same-origin checks. Behind the CDN the
// Worker is reached as origin.icaiming.cn, so request.url.origin is not the visitor-facing one.
export const PUBLIC_SITE_ORIGIN = 'https://www.icaiming.cn';
const PUBLIC_ORIGINS = new Set([PUBLIC_SITE_ORIGIN, 'https://icaiming.cn']);

export function isAllowedPublicOrigin(request: Request, origin: string | null): boolean {
  if (!origin) return true;
  return PUBLIC_ORIGINS.has(origin) || origin === new URL(request.url).origin;
}

// Pages decoded path parameters before they reached the function; keep that behaviour.
export function decodeParam(raw: string): string {
  try { return decodeURIComponent(raw); }
  catch { throw new HttpError(404, '页面不存在'); }
}

// Serves the built 404 page with a 404 status, as Pages did for unknown routes.
export async function notFoundPage(request: Request, env: Env): Promise<Response> {
  const page = await env.ASSETS.fetch(new URL('/404.html', request.url));
  return new Response(page.body, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
