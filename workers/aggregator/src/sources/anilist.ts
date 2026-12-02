import { jsonMeta, readExisting, sleep } from '../http';
import { pickBangumiMatch, searchBangumi, BANGUMI_MAP_KEY, type BangumiMap } from './bangumi';
import type { Env } from '../types';

export const SCHEDULE_KEY = 'misc/anime/schedule.json';
export const SEASON_KEY = 'misc/anime/season.json';

// AniList GraphQL answers 403 from Cloudflare egress, so the raw schedule is read from the public
// AniSchedule mirror instead. jsDelivr first (it caches and is usually faster), GitHub raw second.
export const FEED_URLS = [
  'https://cdn.jsdelivr.net/gh/RockinChaos/AniSchedule@master/raw/sub-schedule.json',
  'https://raw.githubusercontent.com/RockinChaos/AniSchedule/master/raw/sub-schedule.json',
] as const;
const USER_AGENT = 'ic-aiming-aggregator/1.0 (+https://github.com/wdsjdr/icaiming)';
export const FEED_TIMEOUT_MS = 15000;

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400000;
export const SCHEDULE_LIMIT = 400;
/** Extra hours past Sunday midnight kept in the file so Monday's early airings survive the rollover. */
export const SCHEDULE_CARRY_SECONDS = 24 * 3600;
export const SEASON_LIMIT = 60;

// Bangumi lookups are one subrequest each; the cache means only new shows cost anything.
// A first sync has ~150 titles to resolve, so the cap is high enough to fill a season in a few runs
// while still keeping the request rate below what api.bgm.tv tolerates.
export const MAX_BANGUMI_LOOKUPS = 24;
export const BANGUMI_LOOKUP_DELAY_MS = 500;
// Anime data is refreshed daily, so an unresolved title is retried the next day (still capped).
export const BANGUMI_RETRY_DAYS = 1;

export type AnimeSeason = 'WINTER' | 'SPRING' | 'SUMMER' | 'FALL';

/** One row of the AniSchedule mirror (`raw/sub-schedule.json`). */
export interface FeedMedia {
  id: number;
  idMal?: number | null;
  title?: { romaji?: string | null; english?: string | null; native?: string | null } | null;
  format?: string | null;
  genres?: string[] | null;
  duration?: number | null;
  episodes?: number | null;
  seasonYear?: number | null;
  coverImage?: { extraLarge?: string | null; medium?: string | null; color?: string | null } | null;
  isAdult?: boolean | null;
  airingSchedule?: { nodes?: FeedAiringNode[] | null } | null;
  unaired?: boolean | null;
}

export interface FeedAiringNode { episode?: number | null; airingAt?: number | null }

export interface ScheduleItem {
  anilistId: number;
  bgmId?: number;
  titleCn?: string;
  titleNative: string;
  titleRomaji: string;
  episode: number;
  totalEpisodes?: number;
  airingAt: number;
  cover: string;
  color?: string;
  siteUrl: string;
  adult?: true;
}

export interface SeasonItem {
  anilistId: number;
  bgmId?: number;
  titleCn?: string;
  titleNative: string;
  titleRomaji: string;
  cover: string;
  color?: string;
  genres: string[];
  episodes?: number;
  nextAiring?: number;
  siteUrl: string;
  adult?: true;
}

/** Beijing week (Monday 00:00 → next Monday 00:00) as unix seconds; UTC+8 has no DST. */
export function beijingWeekRange(now: Date): { start: number; end: number } {
  const beijing = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const daysSinceMonday = (beijing.getUTCDay() + 6) % 7;
  const midnight = Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate()) - daysSinceMonday * DAY_MS;
  const start = (midnight - BEIJING_OFFSET_MS) / 1000;
  return { start, end: start + 7 * 86400 };
}

export function beijingSeason(now: Date): { season: AnimeSeason; year: number } {
  const beijing = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const month = beijing.getUTCMonth();
  const season: AnimeSeason = month < 3 ? 'WINTER' : month < 6 ? 'SPRING' : month < 9 ? 'SUMMER' : 'FALL';
  return { season, year: beijing.getUTCFullYear() };
}

const SEASON_INDEX: Record<AnimeSeason, number> = { WINTER: 0, SPRING: 1, SUMMER: 2, FALL: 3 };

/** The current season as a Beijing-time window: [season start, next season start) in unix seconds. */
export function seasonWindow(now: Date): { season: AnimeSeason; year: number; start: number; end: number } {
  const { season, year } = beijingSeason(now);
  const index = SEASON_INDEX[season];
  const start = (Date.UTC(year, index * 3, 1) - BEIJING_OFFSET_MS) / 1000;
  const end = (Date.UTC(year, index * 3 + 3, 1) - BEIJING_OFFSET_MS) / 1000;
  return { season, year, start, end };
}

const nativeOf = (media: FeedMedia) => String(media.title?.native ?? '').trim();
const romajiOf = (media: FeedMedia) => String(media.title?.romaji ?? '').trim();
const coverOf = (media: FeedMedia) => String(media.coverImage?.extraLarge || media.coverImage?.medium || '').trim();
const siteOf = (media: FeedMedia) => `https://anilist.co/anime/${media.id}`;

/** Feeds give colours as `#rrggbb`, `rrggbb`, `#rgb` or `rgb(...)`; the site schema wants `#rrggbb`. */
export function normalizeColor(raw: string | null | undefined): string | undefined {
  const value = String(raw ?? '').trim();
  const long = /^#?([0-9a-f]{6})$/i.exec(value);
  if (long) return `#${long[1].toLowerCase()}`;
  const short = /^#?([0-9a-f]{3})$/i.exec(value);
  if (short) return `#${short[1].split('').map((char) => char + char).join('').toLowerCase()}`;
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(value);
  if (rgb) {
    const parts = [rgb[1], rgb[2], rgb[3]].map((part) => Math.min(255, Number(part)));
    return `#${parts.map((part) => part.toString(16).padStart(2, '0')).join('')}`;
  }
  return undefined;
}

function airingNodes(media: FeedMedia): { episode: number; airingAt: number }[] {
  const nodes = media.airingSchedule?.nodes;
  if (!Array.isArray(nodes)) return [];
  const rows: { episode: number; airingAt: number }[] = [];
  for (const node of nodes) {
    const episode = Number(node?.episode);
    const airingAt = Number(node?.airingAt);
    if (!Number.isFinite(episode) || !Number.isFinite(airingAt)) continue;
    rows.push({ episode, airingAt });
  }
  return rows;
}

/**
 * Every airing inside the Beijing week, one row per episode. The mirror carries TV, ONA, short and
 * long-running shows alike, and Chinese donghua is wanted too, so `format`/origin are not filtered;
 * only adult flag (recorded, not dropped) and a missing native title/cover disqualify a row. `grace`
 * widens the window past Sunday midnight so the next Monday's early airings can be carried over.
 */
export function mapSchedule(media: FeedMedia[], weekStart: number, weekEnd: number, limit = SCHEDULE_LIMIT, grace = 0): ScheduleItem[] {
  const seen = new Set<string>();
  const items: ScheduleItem[] = [];
  for (const entry of media) {
    const titleNative = nativeOf(entry);
    const cover = coverOf(entry);
    if (!titleNative || !cover) continue;
    for (const node of airingNodes(entry)) {
      if (node.episode <= 0 || node.airingAt < weekStart || node.airingAt >= weekEnd + grace) continue;
      const key = `${entry.id}-${node.episode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const item: ScheduleItem = {
        anilistId: entry.id,
        titleNative,
        titleRomaji: romajiOf(entry) || titleNative,
        episode: node.episode,
        airingAt: node.airingAt,
        cover,
        siteUrl: siteOf(entry),
      };
      if (entry.episodes != null && entry.episodes > 0) item.totalEpisodes = entry.episodes;
      const color = normalizeColor(entry.coverImage?.color);
      if (color) item.color = color;
      if (entry.isAdult === true) item.adult = true;
      items.push(item);
    }
  }
  return items.sort((a, b) => a.airingAt - b.airingAt).slice(0, Math.max(1, limit));
}

const episodeKey = (item: ScheduleItem) => `${item.anilistId}-${item.episode}`;

/**
 * The feed only lists upcoming airings, so a row disappears the moment it has aired. Merge the
 * previous file back in (fresh rows win) to keep the days that already passed this week; rows
 * outside the displayed week are dropped so carry-over extras never leak into the board.
 */
export function mergeSchedule(
  fresh: ScheduleItem[],
  previous: ScheduleItem[] | undefined,
  weekStart: number,
  weekEnd: number,
): ScheduleItem[] {
  const seen = new Set(fresh.map(episodeKey));
  const merged = [...fresh];
  for (const item of previous ?? []) {
    if (!item || !Number.isFinite(item.airingAt) || item.airingAt < weekStart || item.airingAt >= weekEnd) continue;
    const key = episodeKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.sort((a, b) => a.airingAt - b.airingAt);
}

/**
 * Shows whose first airing falls inside the current season window — a stand-in for "premiered this
 * season", since the mirror has no season field. No score or popularity exists upstream, so none is
 * invented; `nextAiring` is what the site sorts and displays instead.
 */
export function mapSeason(media: FeedMedia[], now: Date, limit = SEASON_LIMIT): SeasonItem[] {
  const { start, end } = seasonWindow(now);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const items: SeasonItem[] = [];
  for (const entry of media) {
    const titleNative = nativeOf(entry);
    const cover = coverOf(entry);
    if (!titleNative || !cover) continue;
    const nodes = airingNodes(entry);
    if (!nodes.length) continue;
    const airings = nodes.map((node) => node.airingAt);
    const first = Math.min(...airings);
    if (first < start || first >= end) continue;
    const upcoming = airings.filter((airingAt) => airingAt >= nowSeconds);
    const item: SeasonItem = {
      anilistId: entry.id,
      titleNative,
      titleRomaji: romajiOf(entry) || titleNative,
      cover,
      genres: Array.isArray(entry.genres) ? entry.genres.filter((genre) => typeof genre === 'string' && genre.trim()) : [],
      siteUrl: siteOf(entry),
    };
    if (upcoming.length) item.nextAiring = Math.min(...upcoming);
    if (entry.episodes != null && entry.episodes > 0) item.episodes = entry.episodes;
    const color = normalizeColor(entry.coverImage?.color);
    if (color) item.color = color;
    if (entry.isAdult === true) item.adult = true;
    items.push(item);
  }
  return items
    .sort((a, b) => (a.nextAiring ?? Number.MAX_SAFE_INTEGER) - (b.nextAiring ?? Number.MAX_SAFE_INTEGER))
    .slice(0, Math.max(1, limit));
}

/** First mirror that answers with a JSON array wins; a non-2xx, timeout or parse error falls through. */
export async function fetchFeed(timeout = FEED_TIMEOUT_MS): Promise<FeedMedia[]> {
  let lastError: unknown = null;
  for (const url of FEED_URLS) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) {
        lastError = new Error(`动漫日程源 ${url} 返回 ${response.status}`);
        continue;
      }
      const body = await response.json() as unknown;
      const list = Array.isArray(body) ? body : (body as { media?: unknown } | null)?.media;
      if (!Array.isArray(list)) {
        lastError = new Error(`动漫日程源 ${url} 不是数组`);
        continue;
      }
      return list.filter((entry): entry is FeedMedia => Boolean(entry) && typeof (entry as FeedMedia).id === 'number');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('动漫日程源不可用');
}

function mappingStale(checkedAt: string | undefined, now: number): boolean {
  const parsed = Date.parse(checkedAt ?? '');
  if (!Number.isFinite(parsed)) return true;
  return now - parsed >= BANGUMI_RETRY_DAYS * DAY_MS;
}

export interface AnimeSyncResult { schedule: number; season: number; lookups: number; failed: number }

/**
 * Airing schedule for the Beijing week plus the current season's premieres, both with Bangumi
 * ids/Chinese titles when a confident match exists.
 */
export async function syncAnime(env: Env, now = new Date()): Promise<AnimeSyncResult> {
  const feed = await fetchFeed();
  const { start, end } = beijingWeekRange(now);
  const fresh = mapSchedule(feed, start, end, SCHEDULE_LIMIT, SCHEDULE_CARRY_SECONDS);
  const previous = await readExisting<{ items?: ScheduleItem[] }>(env, SCHEDULE_KEY);
  const scheduleItems = mergeSchedule(fresh, previous?.items, start, end);
  const seasonItems = mapSeason(feed, now);
  const { season, year } = beijingSeason(now);

  // Only shows that made it into a file need a Chinese title; adult entries are skipped entirely.
  const wanted = new Set<number>();
  for (const item of scheduleItems) wanted.add(item.anilistId);
  for (const item of seasonItems) wanted.add(item.anilistId);
  const mediaById = new Map<number, FeedMedia>();
  for (const entry of feed) if (wanted.has(entry.id) && entry.isAdult !== true) mediaById.set(entry.id, entry);

  const map = (await readExisting<BangumiMap>(env, BANGUMI_MAP_KEY)) ?? {};
  let lookups = 0;
  let failed = 0;
  let dirty = false;
  for (const [id, media] of mediaById) {
    if (lookups >= MAX_BANGUMI_LOOKUPS) break;
    const key = String(id);
    const known = map[key];
    if (known && !(known.bgmId === null && mappingStale(known.checkedAt, now.getTime()))) continue;
    const titles = [nativeOf(media), romajiOf(media)].filter(Boolean);
    if (!titles.length) continue;
    lookups++;
    try {
      const subjects = await searchBangumi(titles[0]);
      const match = pickBangumiMatch(subjects, titles);
      map[key] = { bgmId: match?.id ?? null, nameCn: match?.name_cn?.trim() || null, checkedAt: now.toISOString() };
      dirty = true;
    } catch (error) {
      failed++;
      console.error('[anime:bangumi]', error);
    }
    if (lookups < MAX_BANGUMI_LOOKUPS) await sleep(BANGUMI_LOOKUP_DELAY_MS);
  }
  if (dirty) await env.CONTENT_BUCKET.put(BANGUMI_MAP_KEY, JSON.stringify(map, null, 2), { httpMetadata: jsonMeta });

  const withBangumi = <T extends { anilistId: number }>(item: T): T => {
    const known = map[String(item.anilistId)];
    if (!known) return item;
    const extra: { bgmId?: number; titleCn?: string } = {};
    if (known.bgmId != null) extra.bgmId = known.bgmId;
    if (known.nameCn) extra.titleCn = known.nameCn;
    return { ...item, ...extra };
  };

  // An empty board means a bad response: keep the last good file rather than overwrite it.
  if (scheduleItems.length) {
    const file = {
      updatedAt: now.toISOString(),
      weekStart: new Date(start * 1000).toISOString(),
      weekEnd: new Date(end * 1000).toISOString(),
      items: scheduleItems.map(withBangumi),
    };
    await env.CONTENT_BUCKET.put(SCHEDULE_KEY, JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
  }
  if (seasonItems.length) {
    const file = {
      updatedAt: now.toISOString(),
      season,
      year,
      items: seasonItems.map(withBangumi),
    };
    await env.CONTENT_BUCKET.put(SEASON_KEY, JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
  }
  return { schedule: scheduleItems.length, season: seasonItems.length, lookups, failed };
}