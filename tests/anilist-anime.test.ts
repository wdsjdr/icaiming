import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BANGUMI_RETRY_DAYS, MAX_BANGUMI_LOOKUPS, SCHEDULE_KEY, SEASON_KEY, beijingSeason, beijingWeekRange, mapSchedule, mapSeason, syncAnime,
  type AniListMedia, type AniListSchedule,
} from '../workers/aggregator/src/sources/anilist';
import { BANGUMI_MAP_KEY, normalizeTitle, pickBangumiMatch, type BangumiMap } from '../workers/aggregator/src/sources/bangumi';
import { runAnilistAnime } from '../workers/aggregator/src/tasks';
import type { Env } from '../workers/aggregator/src/types';

const WEEK_START = Date.parse('2026-11-29T16:00:00.000Z') / 1000; // Beijing Monday 2026-11-30 00:00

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

function media(over: Partial<AniListMedia> & { id: number }): AniListMedia {
  return {
    title: { native: `作品${over.id}`, romaji: `Show ${over.id}` },
    coverImage: { large: `https://img.example/${over.id}.jpg`, color: '#123456' },
    episodes: 12,
    isAdult: false,
    countryOfOrigin: 'JP',
    siteUrl: `https://anilist.co/anime/${over.id}`,
    startDate: { year: 2026, month: 12, day: 1 },
    averageScore: 80,
    genres: ['Action'],
    popularity: 1000,
    ...over,
  };
}

function scheduleRow(id: number, airingAt: number, episode = 1): AniListSchedule {
  return { airingAt, episode, media: media({ id }) };
}

interface Recorder { requests: { url: string; body: unknown }[] }

async function withAniList<T>(
  options: { rows?: AniListSchedule[]; season?: AniListMedia[]; subjects?: Record<string, { id: number; name: string; name_cn?: string; date?: string }[]> },
  body: () => Promise<T>,
): Promise<{ result: T; recorder: Recorder }> {
  const original = globalThis.fetch;
  const recorder: Recorder = { requests: [] };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const payload = init?.body ? JSON.parse(String(init.body)) as { query?: string; variables?: Record<string, unknown>; keyword?: string } : {};
    recorder.requests.push({ url, body: payload });
    if (url.includes('graphql.anilist.co')) {
      if (payload.query?.includes('airingSchedules')) {
        return Response.json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: options.rows ?? [] } } });
      }
      return Response.json({ data: { Page: { media: options.season ?? [] } } });
    }
    if (url.includes('api.bgm.tv')) {
      const keyword = payload.keyword ?? '';
      return Response.json({ data: options.subjects?.[keyword] ?? [], total: (options.subjects?.[keyword] ?? []).length });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try { return { result: await body(), recorder }; } finally { globalThis.fetch = original; }
}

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

test('the airing map drops adult and non-Japanese titles and sorts by air time', () => {
  const items = mapSchedule([
    scheduleRow(1, 300),
    scheduleRow(2, 100),
    { airingAt: 200, episode: 1, media: media({ id: 3, countryOfOrigin: 'CN' }) },
    { airingAt: 200, episode: 1, media: media({ id: 4, isAdult: true }) },
    { airingAt: 200, episode: 1, media: media({ id: 5, coverImage: { large: null } }) },
    { airingAt: 200, episode: 1, media: null },
  ]);
  assert.deepEqual(items.map((item) => item.anilistId), [2, 1]);
  assert.equal(items[0].cover, 'https://img.example/2.jpg');
  assert.equal(items[0].totalEpisodes, 12);
  assert.equal(items[0].color, '#123456');
  assert.equal(items[0].siteUrl, 'https://anilist.co/anime/2');
});

test('season rows keep score, genres and popularity, and drop non-JP titles', () => {
  const items = mapSeason([media({ id: 7 }), media({ id: 8, countryOfOrigin: 'US' })]);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    anilistId: 7,
    titleNative: '作品7',
    titleRomaji: 'Show 7',
    cover: 'https://img.example/7.jpg',
    color: '#123456',
    score: 80,
    genres: ['Action'],
    episodes: 12,
    popularity: 1000,
    siteUrl: 'https://anilist.co/anime/7',
  });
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

test('syncAnime writes the week schedule with Bangumi ids and Chinese titles', async () => {
  const { fake, store, puts } = bucket();
  const subjects = { 作品101: [{ id: 9001, name: '作品101', name_cn: '中文101', date: '2026-12-01' }] };
  const now = new Date('2026-12-02T03:00:00.000Z');
  const { result, recorder } = await withAniList({ rows: [scheduleRow(101, WEEK_START + 3600), scheduleRow(102, WEEK_START + 7200)], subjects },
    () => syncAnime(env(fake), now));

  assert.equal(result.schedule, 2);
  const scheduleRequest = recorder.requests.find((request) => String((request.body as { query?: string }).query).includes('airingSchedules'));
  const variables = (scheduleRequest?.body as { variables: { from: number; to: number; page: number } }).variables;
  assert.equal(variables.from, WEEK_START);
  assert.equal(variables.to, WEEK_START + 7 * 86400);
  assert.equal(variables.page, 1);

  const file = store.get(SCHEDULE_KEY) as { weekStart: string; weekEnd: string; items: Record<string, unknown>[] };
  assert.equal(file.weekStart, '2026-11-29T16:00:00.000Z');
  assert.equal(file.weekEnd, '2026-12-06T16:00:00.000Z');
  assert.equal(file.items.length, 2);
  assert.equal(file.items[0].anilistId, 101);
  assert.equal(file.items[0].bgmId, 9001);
  assert.equal(file.items[0].titleCn, '中文101');
  assert.equal(file.items[1].bgmId, undefined);

  const map = store.get(BANGUMI_MAP_KEY) as BangumiMap;
  assert.equal(map['101'].bgmId, 9001);
  assert.equal(map['101'].nameCn, '中文101');
  assert.equal(map['102'].bgmId, null);
  assert.ok(puts.includes(SCHEDULE_KEY));
  assert.ok(puts.includes(BANGUMI_MAP_KEY));
});

test('Bangumi lookups are capped per run and cached ids are reused', async () => {
  const rows = Array.from({ length: 20 }, (_, index) => scheduleRow(200 + index, WEEK_START + index * 60));
  const { fake, store } = bucket();
  const { result, recorder } = await withAniList({ rows, subjects: {} }, () => syncAnime(env(fake), new Date('2026-12-02T03:00:00.000Z')));

  const lookups = recorder.requests.filter((request) => request.url.includes('api.bgm.tv'));
  assert.equal(lookups.length, MAX_BANGUMI_LOOKUPS);
  assert.equal(result.lookups, MAX_BANGUMI_LOOKUPS);
  const map = store.get(BANGUMI_MAP_KEY) as BangumiMap;
  assert.equal(Object.keys(map).length, MAX_BANGUMI_LOOKUPS);
  assert.equal(map['219'], undefined); // the 20th show waits for the next run

  // Second run the same day: the 8 shows the cap left over are picked up, nothing else.
  const second = await withAniList({ rows, subjects: {} }, () => syncAnime(env(fake), new Date('2026-12-02T04:00:00.000Z')));
  assert.equal(second.recorder.requests.filter((request) => request.url.includes('api.bgm.tv')).length, 20 - MAX_BANGUMI_LOOKUPS);

  // Third run: every id is cached and fresh (under a day), so no lookup at all.
  const third = await withAniList({ rows, subjects: {} }, () => syncAnime(env(fake), new Date('2026-12-03T02:30:00.000Z')));
  assert.equal(third.recorder.requests.filter((request) => request.url.includes('api.bgm.tv')).length, 0);

  // Anime is refreshed daily, so unresolved ids are retried one day later — still capped.
  assert.equal(BANGUMI_RETRY_DAYS, 1);
  const later = await withAniList({ rows, subjects: {} }, () => syncAnime(env(fake), new Date('2026-12-03T04:30:00.000Z')));
  assert.equal(later.recorder.requests.filter((request) => request.url.includes('api.bgm.tv')).length, MAX_BANGUMI_LOOKUPS);
});

test('an empty AniList response leaves the previous files alone', async () => {
  const { fake, puts } = bucket({ [SCHEDULE_KEY]: { updatedAt: 'old', items: [] }, [SEASON_KEY]: { updatedAt: 'old', items: [] } });
  const result = await withAniList({ rows: [], season: [] }, () => runAnilistAnime(env(fake)));
  assert.deepEqual(result.result, { task: 'anilist-anime', ok: 0, failed: 1, skipped: true });
  assert.deepEqual(puts, []);
});