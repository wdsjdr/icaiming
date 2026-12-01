import { combine } from './combine';
import { beijingDate, dailyNewsKey, isOlderThan, parseDailyNewsKey, shiftDate } from './date';
import { hashDistance, imageHash } from './image-hash';
import { jsonMeta, readExisting, sleep } from './http';
import { githubTrending } from './sources/github';
import { fetchHotboard, parsePlatforms, type HotboardFile } from './sources/hotboard';
import { fetchEpic } from './sources/epic';
import { fetchSteamDeals } from './sources/steam';
import { fetchAaModels } from './sources/aa';
import { AA_MODELS_KEY, syncCapabilities, type AaModelsFile } from './sources/capabilities';
import { rollAnimePool } from './sources/anime-image';
import { syncAnime } from './sources/anilist';
import { fetchSayings, mergePool } from './sources/saying';
import { fetchDailyNewsImage } from './sources/daily-news';
import type { Env, Source, SourcedItem, TaskResult } from './types';

const sources: Source[] = [githubTrending];
const weights: Record<string, number> = { github: 1 };

export async function runRankings(env: Env): Promise<TaskResult> {
  const collected: SourcedItem[] = [];
  let failed = 0;
  for (const source of sources) {
    try {
      const items = await source.fetch();
      collected.push(...items.map((item) => ({ ...item, source: source.name })));
    } catch (error) { failed++; console.error(`[rankings:${source.name}]`, error); }
  }
  if (!collected.length) return { task: 'rankings', ok: 0, failed, skipped: true };
  const combined = combine(collected, weights);
  await env.CONTENT_BUCKET.put('rankings/combined.json', JSON.stringify(combined, null, 2), { httpMetadata: jsonMeta });
  return { task: 'rankings', ok: combined.items.length, failed };
}

export async function runHotboard(env: Env): Promise<TaskResult> {
  const platforms = parsePlatforms(env.HOTBOARD_PLATFORMS);
  if (!platforms.length) return { task: 'hotboard', ok: 0, failed: 0, skipped: true };
  const entries: { type: string; label: string; updateAt: string | null; count: number }[] = [];
  let ok = 0; let failed = 0;
  for (const [position, { type, label }] of platforms.entries()) {
    if (position > 0) await sleep(250);
    try {
      const file = await fetchHotboard(env, type);
      await env.CONTENT_BUCKET.put(`misc/hotboard/${type}.json`, JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
      entries.push({ type, label, updateAt: file.updateAt, count: file.items.length });
      ok++;
    } catch (error) {
      console.error(`[hotboard:${type}]`, error); failed++;
      const existing = await readExisting<HotboardFile>(env, `misc/hotboard/${type}.json`);
      entries.push({ type, label, updateAt: existing?.updateAt ?? null, count: existing?.items.length ?? 0 });
    }
  }
  if (ok === 0) return { task: 'hotboard', ok: 0, failed, skipped: true };
  const index = { updatedAt: new Date().toISOString(), platforms: entries };
  await env.CONTENT_BUCKET.put('misc/hotboard/index.json', JSON.stringify(index, null, 2), { httpMetadata: jsonMeta });
  return { task: 'hotboard', ok, failed };
}

export async function runEpic(env: Env): Promise<TaskResult> {
  const items = await fetchEpic(env);
  // An empty list is treated as a bad response: keep the last good file instead of overwriting it.
  if (!items.length) return { task: 'epic', ok: 0, failed: 0, skipped: true };
  const file = { updatedAt: new Date().toISOString(), items };
  await env.CONTENT_BUCKET.put('misc/epic-free.json', JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
  return { task: 'epic', ok: items.length, failed: 0 };
}

export async function runSteamDeals(env: Env): Promise<TaskResult> {
  try {
    const { items, sourceUpdatedAt } = await fetchSteamDeals(env);
    // Same rule as Epic: an empty board is a bad response, keep the last good file.
    if (!items.length) return { task: 'steam-deals', ok: 0, failed: 0, skipped: true };
    const file = { updatedAt: new Date().toISOString(), sourceUpdatedAt, items };
    await env.CONTENT_BUCKET.put('misc/steam-deals.json', JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
    return { task: 'steam-deals', ok: items.length, failed: 0 };
  } catch (error) {
    console.error('[steam-deals]', error);
    return { task: 'steam-deals', ok: 0, failed: 1, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runAaModels(env: Env): Promise<TaskResult> {
  if (!env.AA_API_KEY) {
    console.warn('[aa-models] AA_API_KEY 未配置，跳过');
    return { task: 'aa-models', ok: 0, failed: 0, skipped: true };
  }
  const { items, stats } = await fetchAaModels(env);
  // Like Epic: an empty board is a bad response, keep the last good file.
  if (!items.length) return { task: 'aa-models', ok: 0, failed: 0, skipped: true };
  const file = {
    updatedAt: new Date().toISOString(),
    source: { name: 'Artificial Analysis', url: 'https://artificialanalysis.ai', tier: 'free' },
    stats,
    items,
  };
  await env.CONTENT_BUCKET.put('misc/aa-models.json', JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
  return { task: 'aa-models', ok: items.length, failed: 0 };
}

export async function runCapabilities(env: Env): Promise<TaskResult> {
  const existing = await readExisting<AaModelsFile>(env, AA_MODELS_KEY);
  if (!existing?.items?.length) {
    console.warn('[ai-capabilities] 缺少 misc/aa-models.json，跳过');
    return { task: 'ai-capabilities', ok: 0, failed: 0, skipped: true };
  }
  const { top20, failed } = await syncCapabilities(env, existing);
  return { task: 'ai-capabilities', ok: top20.length, failed };
}

export async function runAnimeImages(env: Env): Promise<TaskResult> {
  const rolled = await rollAnimePool(env);
  // An empty day means a bad upstream response: the pool the frontend already knows stays as is.
  if (!rolled) return { task: 'anime-images', ok: 0, failed: 1, skipped: true };
  console.log('[anime-images]', `新增 ${rolled.added.length} 张，淘汰 ${rolled.evicted.length} 张，尝试 ${rolled.attempts} 次，池内 ${rolled.index.images.length} 张`);
  return { task: 'anime-images', ok: rolled.added.length, failed: 0 };
}

export async function runAnilistAnime(env: Env): Promise<TaskResult> {
  const result = await syncAnime(env);
  if (!result.schedule && !result.season) return { task: 'anilist-anime', ok: 0, failed: 1, skipped: true };
  return { task: 'anilist-anime', ok: result.schedule + result.season, failed: result.failed };
}

// The newest archived dates strictly before `before`, used to spot an upstream response that has not
// changed. Several dates are kept so a gap in the archive does not defeat the comparison.
async function recentNewsDatesBefore(env: Env, before: string, limit: number): Promise<string[]> {
  const dates = new Set<string>();
  let cursor: string | undefined;
  do {
    const listed = await env.CONTENT_BUCKET.list({ prefix: 'misc/daily-news/', cursor });
    for (const object of listed.objects) {
      const date = parseDailyNewsKey(object.key);
      if (date && date < before) dates.add(date);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return [...dates].sort((a, b) => b.localeCompare(a)).slice(0, limit);
}

// Out of 64 bits. Identical pictures stay well under this even after re-encoding; genuinely
// different front pages differ far more.
const SAME_IMAGE_DISTANCE = 6;

async function isStaleImage(env: Env, previousDates: string[], bytes: ArrayBuffer): Promise<boolean> {
  const hash = imageHash(bytes);
  if (!hash) return false;
  for (const date of previousDates) {
    const object = await env.CONTENT_BUCKET.get(dailyNewsKey(date));
    if (!object) continue;
    const known = imageHash(await object.arrayBuffer());
    if (known && hashDistance(hash, known) <= SAME_IMAGE_DISTANCE) return true;
  }
  return false;
}

export async function runDailyNews(env: Env): Promise<TaskResult> {
  const today = beijingDate();
  const key = dailyNewsKey(today);
  let available = Boolean(await env.CONTENT_BUCKET.head(key));
  let stale = false;
  if (!available) {
    // When its live render lags, UAPI keeps serving the previous day's picture (re-rendered, so the
    // bytes differ). A fresh response that looks like a recent archived image means "not updated
    // yet": skip storing it instead of mislabeling yesterday's picture with today's date. The
    // compensation cron retries later.
    const previousDates = await recentNewsDatesBefore(env, today, 3);
    for (let attempt = 0; attempt < 3 && !available; attempt++) {
      if (attempt > 0) await sleep(1500 * attempt);
      try {
        const image = await fetchDailyNewsImage(env);
        if (await isStaleImage(env, previousDates, image.bytes)) { stale = true; break; }
        await env.CONTENT_BUCKET.put(key, image.bytes, { httpMetadata: { contentType: image.contentType } });
        available = true;
      } catch (error) { console.error('[daily-news]', error); }
    }
  }
  if (!available) return { task: 'daily-news', ok: 0, failed: stale ? 0 : 1, skipped: true };
  // Prune snapshots older than the retention window.
  const retention = Math.max(1, Number(env.NEWS_RETENTION_DAYS) || 365);
  const cutoff = shiftDate(today, -retention);
  let cursor: string | undefined;
  do {
    const listed = await env.CONTENT_BUCKET.list({ prefix: 'misc/daily-news/', cursor });
    for (const object of listed.objects) {
      const date = parseDailyNewsKey(object.key);
      if (date && isOlderThan(date, cutoff)) await env.CONTENT_BUCKET.delete(object.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return { task: 'daily-news', ok: 1, failed: 0 };
}

export async function runSaying(env: Env): Promise<TaskResult> {
  const count = Math.max(1, Math.min(50, Number(env.SAYING_COUNT) || 15));
  const cap = Math.max(1, Math.min(200, Number(env.SAYING_POOL) || 60));
  const incoming = await fetchSayings(env, count);
  const existing = await readExisting<{ items?: string[] }>(env, 'misc/saying.json');
  const items = mergePool(existing?.items, incoming, cap);
  if (!items.length) return { task: 'saying', ok: 0, failed: incoming.length ? 0 : 1, skipped: true };
  const file = { updatedAt: new Date().toISOString(), items };
  await env.CONTENT_BUCKET.put('misc/saying.json', JSON.stringify(file, null, 2), { httpMetadata: jsonMeta });
  return { task: 'saying', ok: incoming.length, failed: 0 };
}