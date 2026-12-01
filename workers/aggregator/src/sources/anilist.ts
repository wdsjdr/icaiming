import { jsonMeta, readExisting, sleep } from '../http';
import { pickBangumiMatch, searchBangumi, BANGUMI_MAP_KEY, type BangumiMap } from './bangumi';
import type { Env } from '../types';

export const SCHEDULE_KEY = 'misc/anime/schedule.json';
export const SEASON_KEY = 'misc/anime/season.json';
const ANILIST_URL = 'https://graphql.anilist.co';
const USER_AGENT = 'site-aggregator/1.0';

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400000;
// A week of Japanese TV is ~150 airings; four pages of 50 is plenty and keeps the slot cheap.
export const MAX_SCHEDULE_PAGES = 4;
export const SCHEDULE_PAGE_SIZE = 50;
export const SEASON_PAGE_SIZE = 30;
// Bangumi lookups are one subrequest each; the cache means only new shows cost anything.
export const MAX_BANGUMI_LOOKUPS = 12;
// Anime data is refreshed daily, so an unresolved title is retried the next day (still capped).
export const BANGUMI_RETRY_DAYS = 1;

export type AnimeSeason = 'WINTER' | 'SPRING' | 'SUMMER' | 'FALL';

export interface AniListMedia {
  id: number;
  title?: { native?: string | null; romaji?: string | null } | null;
  coverImage?: { large?: string | null; color?: string | null } | null;
  episodes?: number | null;
  isAdult?: boolean | null;
  countryOfOrigin?: string | null;
  siteUrl?: string | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  averageScore?: number | null;
  genres?: string[] | null;
  popularity?: number | null;
}

export interface AniListSchedule { airingAt: number; episode: number; media?: AniListMedia | null }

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
}

export interface SeasonItem {
  anilistId: number;
  bgmId?: number;
  titleCn?: string;
  titleNative: string;
  titleRomaji: string;
  cover: string;
  color?: string;
  score?: number;
  genres: string[];
  episodes?: number;
  popularity: number;
  siteUrl: string;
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

export function isoDate(date: AniListMedia['startDate']): string | null {
  if (!date?.year) return null;
  const month = String(date.month ?? 1).padStart(2, '0');
  const day = String(date.day ?? 1).padStart(2, '0');
  return `${date.year}-${month}-${day}`;
}

const titleOf = (media: AniListMedia, key: 'native' | 'romaji') => String(media.title?.[key] ?? '').trim();
const siteOf = (media: AniListMedia) => media.siteUrl || `https://anilist.co/anime/${media.id}`;

export const isJapaneseAnime = (media: AniListMedia | null | undefined): boolean =>
  Boolean(media) && media!.isAdult !== true && media!.countryOfOrigin === 'JP';

const MEDIA_FIELDS = `
  id
  title { native romaji }
  coverImage { large color }
  episodes
  isAdult
  countryOfOrigin
  siteUrl
  startDate { year month day }
`;

const SCHEDULE_QUERY = `query ($page: Int, $perPage: Int, $from: Int, $to: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
      airingAt
      episode
      media { ${MEDIA_FIELDS} }
    }
  }
}`;

const SEASON_QUERY = `query ($page: Int, $perPage: Int, $season: MediaSeason, $seasonYear: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    media(type: ANIME, season: $season, seasonYear: $seasonYear, sort: POPULARITY_DESC, isAdult: false) {
      ${MEDIA_FIELDS}
      averageScore
      genres
      popularity
    }
  }
}`;

async function anilist<T>(query: string, variables: Record<string, unknown>, timeout = 15000): Promise<T> {
  const response = await fetch(ANILIST_URL, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`AniList 返回 ${response.status}`);
  const body = await response.json() as { data?: T; errors?: { message?: string }[] };
  if (body.errors?.length) throw new Error(`AniList GraphQL：${body.errors[0]?.message ?? 'unknown'}`);
  if (!body.data) throw new Error('AniList 未返回数据');
  return body.data;
}

/** Keep the raw media rows around: the Bangumi lookup needs each show's native title and start date. */
export async function fetchScheduleAiring(from: number, to: number): Promise<AniListSchedule[]> {
  const rows: AniListSchedule[] = [];
  for (let page = 1; page <= MAX_SCHEDULE_PAGES; page++) {
    const data = await anilist<{ Page?: { pageInfo?: { hasNextPage?: boolean } | null; airingSchedules?: AniListSchedule[] } }>(
      SCHEDULE_QUERY, { page, perPage: SCHEDULE_PAGE_SIZE, from, to },
    );
    const current = data.Page;
    rows.push(...(current?.airingSchedules ?? []));
    if (!current?.pageInfo?.hasNextPage) break;
  }
  return rows;
}

export async function fetchSeasonMedia(season: AnimeSeason, year: number): Promise<AniListMedia[]> {
  const data = await anilist<{ Page?: { media?: AniListMedia[] } }>(SEASON_QUERY, {
    page: 1, perPage: SEASON_PAGE_SIZE, season, seasonYear: year,
  });
  return data.Page?.media ?? [];
}

export function mapSchedule(rows: AniListSchedule[], limit = 400): ScheduleItem[] {
  const items: ScheduleItem[] = [];
  for (const row of rows) {
    const media = row.media;
    if (!isJapaneseAnime(media) || !media) continue;
    const titleNative = titleOf(media, 'native') || titleOf(media, 'romaji');
    const cover = String(media.coverImage?.large ?? '').trim();
    if (!titleNative || !cover) continue;
    const item: ScheduleItem = {
      anilistId: media.id,
      titleNative,
      titleRomaji: titleOf(media, 'romaji'),
      episode: Number(row.episode) || 0,
      airingAt: Number(row.airingAt) || 0,
      cover,
      siteUrl: siteOf(media),
    };
    if (media.episodes != null) item.totalEpisodes = media.episodes;
    if (media.coverImage?.color) item.color = media.coverImage.color;
    items.push(item);
  }
  return items.sort((a, b) => a.airingAt - b.airingAt).slice(0, Math.max(1, limit));
}

export function mapSeason(rows: AniListMedia[]): SeasonItem[] {
  const items: SeasonItem[] = [];
  for (const media of rows) {
    if (!isJapaneseAnime(media)) continue;
    const titleNative = titleOf(media, 'native') || titleOf(media, 'romaji');
    const cover = String(media.coverImage?.large ?? '').trim();
    if (!titleNative || !cover) continue;
    const item: SeasonItem = {
      anilistId: media.id,
      titleNative,
      titleRomaji: titleOf(media, 'romaji'),
      cover,
      genres: Array.isArray(media.genres) ? media.genres.filter((genre) => typeof genre === 'string') : [],
      popularity: Number(media.popularity) || 0,
      siteUrl: siteOf(media),
    };
    if (media.averageScore != null) item.score = media.averageScore;
    if (media.episodes != null) item.episodes = media.episodes;
    if (media.coverImage?.color) item.color = media.coverImage.color;
    items.push(item);
  }
  return items;
}

function mappingStale(checkedAt: string | undefined, now: number): boolean {
  const parsed = Date.parse(checkedAt ?? '');
  if (!Number.isFinite(parsed)) return true;
  return now - parsed >= BANGUMI_RETRY_DAYS * DAY_MS;
}

export interface AnimeSyncResult { schedule: number; season: number; lookups: number; failed: number }

/**
 * Airing schedule for the Beijing week plus the current season's popular shows, both with Bangumi
 * ids/Chinese titles when a confident match exists.
 */
export async function syncAnime(env: Env, now = new Date()): Promise<AnimeSyncResult> {
  const { start, end } = beijingWeekRange(now);
  const scheduleRows = await fetchScheduleAiring(start, end);
  const { season, year } = beijingSeason(now);
  const seasonRows = await fetchSeasonMedia(season, year);

  const scheduleItems = mapSchedule(scheduleRows);
  const seasonItems = mapSeason(seasonRows);

  const mediaById = new Map<number, AniListMedia>();
  for (const row of scheduleRows) if (row.media) mediaById.set(row.media.id, row.media);
  for (const media of seasonRows) mediaById.set(media.id, media);

  const map = (await readExisting<BangumiMap>(env, BANGUMI_MAP_KEY)) ?? {};
  let lookups = 0;
  let failed = 0;
  let dirty = false;
  for (const [id, media] of mediaById) {
    if (lookups >= MAX_BANGUMI_LOOKUPS) break;
    const key = String(id);
    const known = map[key];
    if (known && !(known.bgmId === null && mappingStale(known.checkedAt, now.getTime()))) continue;
    const titles = [titleOf(media, 'native'), titleOf(media, 'romaji')].filter(Boolean);
    if (!titles.length) continue;
    lookups++;
    try {
      const subjects = await searchBangumi(titles[0]);
      const match = pickBangumiMatch(subjects, titles, isoDate(media.startDate));
      map[key] = { bgmId: match?.id ?? null, nameCn: match?.name_cn?.trim() || null, checkedAt: now.toISOString() };
      dirty = true;
    } catch (error) {
      failed++;
      console.error('[anime:bangumi]', error);
    }
    if (lookups < MAX_BANGUMI_LOOKUPS) await sleep(250);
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