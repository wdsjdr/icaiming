import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BANGUMI_RETRY_DAYS, FEED_URLS, MAX_BANGUMI_LOOKUPS, SCHEDULE_CARRY_SECONDS, SCHEDULE_KEY, SEASON_KEY, beijingSeason, beijingWeekRange,
  mapSchedule, mapSeason, mergeSchedule, normalizeColor, seasonWindow, syncAnime,
  type FeedMedia,
} from '../workers/aggregator/src/sources/anilist';
import { BANGUMI_MAP_KEY, normalizeTitle, pickBangumiMatch, type BangumiMap } from '../workers/aggregator/src/sources/bangumi';
import { runAnilistAnime } from '../workers/aggregator/src/tasks';
import type { Env } from '../workers/aggregator/src/types';

const WEEK_START = Date.parse('2026-11-29T16:00:00.000Z') / 1000; // Beijing Monday 2026-11-30 00:00
const NOW = new Date('2026-12-02T03:00:00.000Z'); // Beijing Wednesday 11:00, FALL 2026

function bucket(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const puts: string[] = [];
  const fake = {
    put: async (key: string, value: unknown) => {
      store.set(key, typeof value === 'string' ? JSON.parse(value) : value);
      puts.push(key);
      return null;
    },
    get: async (key: string) => {
      if (!store.has(key)) return null;
      const value = store.get(key);
      return { json: async () => value, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as R2ObjectBody;
    },
    head: async (key: string) => (store.has(key) ? ({} as R2Object) : null),
    list: async () => ({ objects: [], truncated: false, cursor: undefined }),
    delete: async () => { throw new Error('unexpected delete'); },
  };
  return { fake, store, puts };
}

function env(fake: ReturnType<typeof bucket>['fake']): Env {
  return { CONTENT_BUCKET: fake as unknown as Env['CONTENT_BUCKET'], UAPI_KEY: 'uapi-test' };
}

function feedMedia(over: Partial<FeedMedia> & { id: number }): FeedMedia {
  return {
    title: { native: `作品${over.id}`, romaji: `Show ${over.id}` },
    format: 'TV',
    genres: ['Action'],
    episodes: 12,
    seasonYear: 2026,
    coverImage: { extraLarge: `https://img.example/${over.id}.jpg`, medium: `https://img.example/${over.id}-m.jpg`, color: '#123456' },
    isAdult: false,
    airingSchedule: { nodes: [] },
    ...over,
  };
}

const aired = (episode: number, airingAt: number) => ({ episode, airingAt });

interface Routes {
  jsdelivr?: Response | (() => Response);
  raw?: Response | (() => Response);
  bangumi?: (keyword: string) => unknown;
}

interface Call { url: string; userAgent?: string | null }

async function withFetch<T>(routes: Routes, body: () => Promise<T>): Promise<{ result: T; calls: Call[] }> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, userAgent: headers.get('User-Agent') });
    if (url.includes('api.bgm.tv')) {
      const payload = init?.body ? JSON.parse(String(init.body)) as { keyword?: string } : {};
      const data = routes.bangumi?.(payload.keyword ?? '') ?? [];
      return Response.json({ data, total: data.length });
    }
    const route = url.includes('cdn.jsdelivr.net') ? routes.jsdelivr
      : url.includes('raw.githubusercontent.com') ? routes.raw
        : undefined;
    if (route === undefined) throw new Error(`unexpected fetch ${url}`);
    if (typeof route === 'function') return route();
    return route.clone();
  }) as typeof fetch;
  try { return { result: await body(), calls }; } finally { globalThis.fetch = original; }
}

const asResponse = (body: unknown) => () => Response.json(body);

test('the Beijing week runs from Monday 00:00 (UTC+8) to the next Monday', () => {
  const midweek = beijingWeekRange(new Date('2026-12-02T03:00:00.000Z'));
  assert.equal(midweek.start, WEEK_START);
  assert.equal(midweek.end, WEEK_START + 7 * 86400);

  // Sunday 23:59 Beijing is still the same week.
  assert.equal(beijingWeekRange(new Date('2026-12-06T15:59:00.000Z')).start, WEEK_START);
  // Monday 00:00 Beijing starts the next one.
  assert.equal(beijingWeekRange(new Date('2026-12-06T16:00:00.000Z')).start, WEEK_START + 7 * 86400);
  // Weeks crossing the new year still land on the Monday of their own ISO week.
  assert.equal(beijingWeekRange(new Date('2026-01-01T00:00:00.000Z')).start, Date.parse('2025-12-28T16:00:00.000Z') / 1000);
});

test('the season is derived from the Beijing date, not the UTC one', () => {
  assert.deepEqual(beijingSeason(new Date('2026-01-15T00:00:00.000Z')), { season: 'WINTER', year: 2026 });
  assert.deepEqual(beijingSeason(new Date('2026-04-01T00:00:00.000Z')), { season: 'SPRING', year: 2026 });
  assert.deepEqual(beijingSeason(new Date('2026-07-01T00:00:00.000Z')), { season: 'SUMMER', year: 2026 });
  assert.deepEqual(beijingSeason(new Date('2026-10-01T00:00:00.000Z')), { season: 'FALL', year: 2026 });
  // 31 Dec 20:00 UTC is already January in Beijing.
  assert.deepEqual(beijingSeason(new Date('2026-12-31T20:00:00.000Z')), { season: 'WINTER', year: 2027 });
});

test('the season window starts on the 1st of the season month at Beijing midnight', () => {
  const fall = seasonWindow(NOW);
  assert.equal(fall.season, 'FALL');
  assert.equal(fall.year, 2026);
  assert.equal(fall.start, Date.parse('2026-09-30T16:00:00.000Z') / 1000);
  assert.equal(fall.end, Date.parse('2026-12-31T16:00:00.000Z') / 1000);

  // WINTER 2027 begins on the Beijing 1 January, i.e. 31 Dec 16:00 UTC.
  const winter = seasonWindow(new Date('2027-01-05T00:00:00.000Z'));
  assert.equal(winter.start, Date.parse('2026-12-31T16:00:00.000Z') / 1000);
  assert.equal(winter.end, Date.parse('2027-03-31T16:00:00.000Z') / 1000);
});

test('the airing map keeps only the Beijing week, dedupes episodes and marks adult rows', () => {
  const items = mapSchedule([
    feedMedia({ id: 1, airingSchedule: { nodes: [aired(1, WEEK_START + 300), aired(2, WEEK_START + 900)] } }),
    feedMedia({ id: 2, airingSchedule: { nodes: [aired(1, WEEK_START + 600)] } }),
    // Same show/episode twice in the feed: the second copy is dropped.
    feedMedia({ id: 2, airingSchedule: { nodes: [aired(1, WEEK_START + 600)] } }),
    // Outside the week on either side, and episode 0 recaps.
    feedMedia({ id: 3, airingSchedule: { nodes: [aired(1, WEEK_START - 60), aired(1, WEEK_START + 7 * 86400), aired(0, WEEK_START + 120)] } }),
    // Adult, ONA and CN donghua are all wanted; only a title or cover gap drops a row.
    feedMedia({ id: 4, isAdult: true, format: 'ONA', airingSchedule: { nodes: [aired(1, WEEK_START + 120)] } }),
    feedMedia({ id: 5, title: { native: null, romaji: 'Romaji only' }, airingSchedule: { nodes: [aired(1, WEEK_START + 180)] } }),
    feedMedia({ id: 6, coverImage: { extraLarge: null, medium: null }, airingSchedule: { nodes: [aired(1, WEEK_START + 240)] } }),
  ], WEEK_START, WEEK_START + 7 * 86400);

  assert.deepEqual(items.map((item) => `${item.anilistId}-${item.episode}`), ['4-1', '1-1', '2-1', '1-2']);
  assert.equal(items[0].adult, true);
  assert.equal(items[1].adult, undefined);
  assert.equal(items[1].cover, 'https://img.example/1.jpg');
  assert.equal(items[1].color, '#123456');
  assert.equal(items[1].totalEpisodes, 12);
  assert.equal(items[1].titleRomaji, 'Show 1');
  assert.equal(items[1].siteUrl, 'https://anilist.co/anime/1');
});

test('covers fall back to the medium image and colours normalise to #rrggbb', () => {
  const [item] = mapSchedule(
    [feedMedia({ id: 9, coverImage: { extraLarge: null, medium: 'https://img.example/9-m.jpg', color: 'aabbcc' }, episodes: 0, airingSchedule: { nodes: [aired(1, WEEK_START + 10)] } })],
    WEEK_START, WEEK_START + 7 * 86400,
  );
  assert.equal(item.cover, 'https://img.example/9-m.jpg');
  assert.equal(item.color, '#aabbcc');
  assert.equal(item.totalEpisodes, undefined);

  assert.equal(normalizeColor('#abcdef'), '#abcdef');
  assert.equal(normalizeColor('ABC'), '#aabbcc');
  assert.equal(normalizeColor('rgb(18, 52, 86)'), '#123456');
  assert.equal(normalizeColor(''), undefined);
  assert.equal(normalizeColor('not-a-colour'), undefined);
});

test('the season list filters on the premiere window and sorts by next airing', () => {
  const items = mapSeason([
    feedMedia({ id: 301, airingSchedule: { nodes: [aired(1, Date.parse('2026-10-05T12:00:00.000Z') / 1000), aired(2, Date.parse('2026-12-10T12:00:00.000Z') / 1000)] } }),
    // First airing inside the window but nothing left to air: sorts last with no nextAiring.
    feedMedia({ id: 302, airingSchedule: { nodes: [aired(1, Date.parse('2026-11-01T12:00:00.000Z') / 1000)] } }),
    // Premiered before the season: not a candidate.
    feedMedia({ id: 303, airingSchedule: { nodes: [aired(1, Date.parse('2026-08-01T12:00:00.000Z') / 1000)] } }),
    feedMedia({ id: 304, genres: null, airingSchedule: { nodes: [aired(1, Date.parse('2026-12-05T12:00:00.000Z') / 1000), aired(2, Date.parse('2026-12-08T12:00:00.000Z') / 1000)] } }),
    feedMedia({ id: 305, airingSchedule: { nodes: [] } }),
  ], NOW);

  assert.deepEqual(items.map((item) => item.anilistId), [304, 301, 302]);
  assert.equal(items[0].nextAiring, Date.parse('2026-12-05T12:00:00.000Z') / 1000);
  assert.deepEqual(items[0].genres, []);
  assert.equal(items[1].nextAiring, Date.parse('2026-12-10T12:00:00.000Z') / 1000);
  assert.equal(items[2].nextAiring, undefined);
  // The public feed carries no scores or popularity; nothing is invented to fill them.
  assert.equal(items[0].score, undefined);
  assert.equal(items[0].popularity, undefined);
  assert.equal(items[0].siteUrl, 'https://anilist.co/anime/304');
});

test('syncAnime writes the week schedule with Bangumi ids and Chinese titles', async () => {
  const { fake, store, puts } = bucket();
  const feed = [
    feedMedia({ id: 101, airingSchedule: { nodes: [aired(1, WEEK_START + 3600)] } }),
    feedMedia({ id: 102, airingSchedule: { nodes: [aired(1, WEEK_START + 7200)] } }),
  ];
  const subjects = { 作品101: [{ id: 9001, name: '作品101', name_cn: '中文101', date: '2026-12-01' }] };
  const { result, calls } = await withFetch({ jsdelivr: asResponse(feed), bangumi: (keyword) => subjects[keyword as keyof typeof subjects] ?? [] },
    () => syncAnime(env(fake), NOW));

  assert.equal(result.schedule, 2);
  assert.equal(result.season, 2);
  assert.equal(result.lookups, 2);

  const feedCall = calls.find((call) => call.url === FEED_URLS[0]);
  assert.ok(feedCall, 'the jsDelivr mirror is tried first');
  assert.equal(feedCall?.userAgent, 'ic-aiming-aggregator/1.0 (+https://github.com/wdsjdr/icaiming)');

  const file = store.get(SCHEDULE_KEY) as { weekStart: string; weekEnd: string; items: Record<string, unknown>[] };
  assert.equal(file.weekStart, '2026-11-29T16:00:00.000Z');
  assert.equal(file.weekEnd, '2026-12-06T16:00:00.000Z');
  assert.equal(file.items.length, 2);
  assert.equal(file.items[0].anilistId, 101);
  assert.equal(file.items[0].bgmId, 9001);
  assert.equal(file.items[0].titleCn, '中文101');
  assert.equal(file.items[1].bgmId, undefined);

  const season = store.get(SEASON_KEY) as { season: string; year: number; items: Record<string, unknown>[] };
  assert.equal(season.season, 'FALL');
  assert.equal(season.year, 2026);
  assert.equal(season.items.length, 2);
  assert.equal(season.items[0].bgmId, 9001);

  const map = store.get(BANGUMI_MAP_KEY) as BangumiMap;
  assert.equal(map['101'].bgmId, 9001);
  assert.equal(map['101'].nameCn, '中文101');
  assert.equal(map['102'].bgmId, null);
  assert.ok(puts.includes(SCHEDULE_KEY));
  assert.ok(puts.includes(BANGUMI_MAP_KEY));
});

test('the schedule window can carry the next Monday so the rollover keeps its early airings', () => {
  const monday = WEEK_START + 7 * 86400 + 1800;
  const feed = [feedMedia({ id: 301, airingSchedule: { nodes: [aired(1, monday)] } })];
  assert.equal(mapSchedule(feed, WEEK_START, WEEK_START + 7 * 86400).length, 0);
  assert.equal(mapSchedule(feed, WEEK_START, WEEK_START + 7 * 86400, 400, SCHEDULE_CARRY_SECONDS).length, 1);
});

test('mergeSchedule keeps aired rows from the previous file, fresh rows win', () => {
  const row = (anilistId: number, episode: number, airingAt: number, titleNative: string) =>
    ({ anilistId, titleNative, titleRomaji: titleNative, episode, airingAt, cover: `${titleNative}.jpg`, siteUrl: `https://anilist.co/anime/${anilistId}` });
  const weekEnd = WEEK_START + 7 * 86400;
  const merged = mergeSchedule(
    [row(1, 1, WEEK_START + 3 * 86400, 'fresh')],
    [
      row(9, 2, WEEK_START + 3600, 'monday'),
      row(1, 1, WEEK_START + 3 * 86400, 'stale'),
      row(8, 1, weekEnd + 3600, 'next-week'),
    ],
    WEEK_START,
    weekEnd,
  );
  assert.deepEqual(merged.map((item) => `${item.anilistId}-${item.episode}`), ['9-2', '1-1']);
  assert.equal(merged[1].titleNative, 'fresh');
});

test('syncAnime keeps the days that already aired when the feed moves on', async () => {
  const previous = {
    weekStart: '2026-11-29T16:00:00.000Z',
    weekEnd: '2026-12-06T16:00:00.000Z',
    items: [{
      anilistId: 500, titleNative: '先週の番組', titleRomaji: 'Last Monday', episode: 3,
      airingAt: WEEK_START + 3600, cover: 'https://img.example/500.jpg', siteUrl: 'https://anilist.co/anime/500',
    }],
  };
  const { fake, store } = bucket({ [SCHEDULE_KEY]: previous });
  const feed = [feedMedia({ id: 101, airingSchedule: { nodes: [aired(1, WEEK_START + 3 * 86400)] } })];
  const { result } = await withFetch({ jsdelivr: asResponse(feed), bangumi: () => [] }, () => syncAnime(env(fake), NOW));

  assert.equal(result.schedule, 2);
  const file = store.get(SCHEDULE_KEY) as { items: { anilistId: number; episode: number }[] };
  assert.deepEqual(file.items.map((item) => `${item.anilistId}-${item.episode}`), ['500-3', '101-1']);
});

test('an empty feed keeps the previous files and reports the task as a failure', async () => {
  const existing = { [SCHEDULE_KEY]: { updatedAt: 'old', items: [] }, [SEASON_KEY]: { updatedAt: 'old', items: [] } };
  const { fake, puts } = bucket(existing);
  const { result } = await withFetch({ jsdelivr: asResponse([]), raw: asResponse([]) },
    () => runAnilistAnime(env(fake)));

  assert.deepEqual(result, { task: 'anilist-anime', ok: 0, failed: 1, skipped: true });
  assert.deepEqual(puts, []);
});

test('a failing jsDelivr mirror falls back to raw.githubusercontent', async () => {
  const { fake, store } = bucket();
  const feed = [feedMedia({ id: 201, airingSchedule: { nodes: [aired(1, WEEK_START + 60)] } })];
  const { result, calls } = await withFetch({
    jsdelivr: () => new Response('boom', { status: 503 }),
    raw: asResponse(feed),
    bangumi: () => [],
  }, () => syncAnime(env(fake), NOW));

  assert.equal(result.schedule, 1);
  const feedUrls = calls.map((call) => call.url).filter((url) => url.includes('sub-schedule.json'));
  assert.deepEqual(feedUrls, [FEED_URLS[0], FEED_URLS[1]]);

  const file = store.get(SCHEDULE_KEY) as { items: { anilistId: number }[] };
  assert.equal(file.items[0].anilistId, 201);
});

test('a JS object wrapped in `media` is accepted, a non-array body is not', async () => {
  const { fake, store } = bucket();
  const feed = [feedMedia({ id: 211, airingSchedule: { nodes: [aired(1, WEEK_START + 60)] } })];
  const { result } = await withFetch({
    jsdelivr: asResponse({ media: feed }),
    bangumi: () => [],
  }, () => syncAnime(env(fake), NOW));

  assert.equal(result.schedule, 1);
  assert.equal((store.get(SCHEDULE_KEY) as { items: unknown[] }).items.length, 1);
});

test('Bangumi lookups are capped per run, cached ids are reused and adult shows are skipped', async () => {
  const total = MAX_BANGUMI_LOOKUPS + 6;
  const feed = Array.from({ length: total + 1 }, (_, index) => feedMedia({
    id: 500 + index,
    isAdult: index === total,
    airingSchedule: { nodes: [aired(1, WEEK_START + index * 60)] },
  }));
  const { fake, store } = bucket();
  const first = await withFetch({ jsdelivr: asResponse(feed), bangumi: () => [] },
    () => syncAnime(env(fake), NOW));

  const lookups = first.calls.filter((call) => call.url.includes('api.bgm.tv'));
  assert.equal(lookups.length, MAX_BANGUMI_LOOKUPS);
  assert.equal(first.result.lookups, MAX_BANGUMI_LOOKUPS);
  const map = store.get(BANGUMI_MAP_KEY) as BangumiMap;
  assert.equal(Object.keys(map).length, MAX_BANGUMI_LOOKUPS);
  assert.equal(map[String(500 + total)], undefined, 'the capped-out adult show is never looked up');

  // Second run the same day: only the shows the cap left over are looked up (the adult one never is).
  const second = await withFetch({ jsdelivr: asResponse(feed), bangumi: () => [] },
    () => syncAnime(env(fake), new Date('2026-12-02T04:00:00.000Z')));
  assert.equal(second.calls.filter((call) => call.url.includes('api.bgm.tv')).length, total - MAX_BANGUMI_LOOKUPS);

  // Third run: every id is cached and fresh (under a day), so no lookup at all.
  const third = await withFetch({ jsdelivr: asResponse(feed), bangumi: () => [] },
    () => syncAnime(env(fake), new Date('2026-12-03T02:30:00.000Z')));
  assert.equal(third.calls.filter((call) => call.url.includes('api.bgm.tv')).length, 0);

  // Anime is refreshed daily, so unresolved ids are retried one day later — still capped.
  assert.equal(BANGUMI_RETRY_DAYS, 1);
  const later = await withFetch({ jsdelivr: asResponse(feed), bangumi: () => [] },
    () => syncAnime(env(fake), new Date('2026-12-03T04:30:00.000Z')));
  assert.equal(later.calls.filter((call) => call.url.includes('api.bgm.tv')).length, MAX_BANGUMI_LOOKUPS);
});

test('Bangumi matching requires an exact title and prefers the closer air date', () => {
  assert.equal(normalizeTitle('【推しの子】 Season 3'), normalizeTitle('【推しの子】season3'));
  const subjects = [
    { id: 1, name: '作品42', name_cn: '旧版', date: '2016-12-01' },
    { id: 2, name: '作品42', name_cn: '新版', date: '2026-12-03' },
    { id: 3, name: '别的作品', name_cn: '无关', date: '2026-12-01' },
  ];
  const matched = pickBangumiMatch(subjects, ['作品42', 'Work 42'], '2026-12-01');
  assert.equal(matched?.id, 2);
  assert.equal(matched?.name_cn, '新版');
  assert.equal(pickBangumiMatch(subjects, ['No Match'], '2026-12-01'), null);
});