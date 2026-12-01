export const BANGUMI_MAP_KEY = 'misc/anime/bangumi-map.json';
const SEARCH_URL = 'https://api.bgm.tv/v0/search/subjects';
// A neutral, project-agnostic User-Agent: Bangumi blocks clients that impersonate browsers.
const USER_AGENT = 'site-aggregator/1.0';

export interface BangumiMapping { bgmId: number | null; nameCn: string | null; checkedAt: string }
export type BangumiMap = Record<string, BangumiMapping>;

export interface BangumiSubject {
  id: number;
  name?: string;
  name_cn?: string;
  date?: string;
  type?: number;
}

/** Comparison key for titles: no case, punctuation or spacing differences. */
export function normalizeTitle(raw: string): string {
  return String(raw ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function dayGap(left: string, right: string): number | null {
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.abs(a - b) / 86400000;
}

/**
 * Bangumi search is keyword based and happily returns sequels and spin-offs, so a result only counts
 * when a title matches exactly; the air date then breaks ties between same-named entries.
 */
export function pickBangumiMatch(subjects: BangumiSubject[], titles: string[], airDate?: string | null): BangumiSubject | null {
  const wanted = titles.map(normalizeTitle).filter(Boolean);
  if (!wanted.length) return null;
  let best: BangumiSubject | null = null;
  let bestScore = 0;
  for (const subject of subjects) {
    if (typeof subject?.id !== 'number') continue;
    const names = [subject.name, subject.name_cn].map((name) => normalizeTitle(name ?? '')).filter(Boolean);
    if (!names.some((name) => wanted.includes(name))) continue;
    let score = 10;
    if (airDate && subject.date) {
      const gap = dayGap(airDate, subject.date);
      if (gap != null && gap <= 45) score += 3;
      else if (gap != null && gap <= 180) score += 1;
    }
    if (score > bestScore || (score === bestScore && best && subject.id < best.id)) {
      best = subject;
      bestScore = score;
    }
  }
  return best;
}

/** POST /v0/search/subjects with filter.type [2] = anime. Shape verified against the OpenAPI spec. */
export async function searchBangumi(keyword: string, timeout = 10000): Promise<BangumiSubject[]> {
  const response = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ keyword, filter: { type: [2] }, limit: 10 }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`Bangumi 搜索返回 ${response.status}`);
  const body = await response.json() as { data?: BangumiSubject[] };
  return Array.isArray(body?.data) ? body.data : [];
}