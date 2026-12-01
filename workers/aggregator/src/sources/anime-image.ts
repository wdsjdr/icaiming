import { jsonMeta, readExisting } from '../http';
import { hashDistance, imageDimensions, imageHash } from '../image-hash';
import type { Env } from '../types';

export const ANIME_PREFIX = 'misc/anime-images/';
export const ANIME_INDEX_KEY = `${ANIME_PREFIX}index.json`;
// The pool the frontend picks from: one new picture a day, bootstrapped to eight, capped at thirty.
export const POOL_MAX = 30;
export const POOL_MIN = 8;
export const MAX_ADDITIONS = 8;
// Each picture needs two subrequests (redirect + bytes); twelve attempts fit the slot budget.
export const MAX_ATTEMPTS = MAX_ADDITIONS + 4;
// Same 64-bit dHash tolerance the daily news snapshot uses.
const SAME_IMAGE_DISTANCE = 6;
const ENDPOINT = 'https://uapis.cn/api/v1/random/image?category=anime';
const USER_AGENT = 'site-aggregator/1.0';

export interface AnimeImageEntry {
  key: string;
  file: string;
  contentType: string;
  /** Real pixel size of the stored file, not the dHash thumbnail. Omitted when unparsable. */
  width?: number;
  height?: number;
  /** dHash; also the file name, so a file is immutable once written. */
  hash: string;
  addedAt: string;
}

export interface AnimeIndex { updatedAt: string; images: AnimeImageEntry[] }

export interface ImageCandidate { bytes: ArrayBuffer; contentType: string }

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export function imageExtension(contentType: string): string {
  return EXTENSIONS[contentType.toLowerCase()] ?? 'jpg';
}

/** Stable 16-hex id for pictures the dHash decoder cannot read (png/webp), so names stay unique. */
export function byteHash(bytes: ArrayBuffer): string {
  const data = new Uint8Array(bytes);
  let a = 0x811c9dc5;
  let b = 0x1000193;
  for (let index = 0; index < data.length; index++) {
    a = Math.imul(a ^ data[index], 0x01000193) >>> 0;
    b = Math.imul(b + data[index], 0x85ebca6b) >>> 0;
  }
  return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).slice(0, 16);
}

function headers(env: Env): Record<string, string> {
  const values: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'image/*' };
  if (env.UAPI_KEY) values.Authorization = `Bearer ${env.UAPI_KEY}`;
  return values;
}

async function readImage(response: Response): Promise<ImageCandidate> {
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) throw new Error(`随机图返回了非图片内容：${contentType || 'unknown'}`);
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength) throw new Error('随机图片为空');
  return { bytes, contentType };
}

/**
 * The random-image endpoint redirects to the file itself, so the hop is followed by hand: the CDN
 * host differs from uapis.cn and the Authorization header must not leak onto it.
 */
export async function fetchRandomAnime(env: Env, timeout = 15000): Promise<ImageCandidate> {
  const response = await fetch(ENDPOINT, { headers: headers(env), redirect: 'manual', signal: AbortSignal.timeout(timeout) });
  const location = response.headers.get('Location') ?? response.headers.get('location');
  if (response.status >= 300 && response.status < 400 && location) {
    const target = new URL(location, ENDPOINT).toString();
    const image = await fetch(target, { headers: { 'User-Agent': USER_AGENT, Accept: 'image/*' }, signal: AbortSignal.timeout(timeout) });
    if (!image.ok) throw new Error(`随机图片下载失败 ${image.status}`);
    return readImage(image);
  }
  if (!response.ok) throw new Error(`随机图接口返回 ${response.status}`);
  return readImage(response);
}

export function isKnownImage(hash: string | null, known: string[], maxDistance = SAME_IMAGE_DISTANCE): boolean {
  if (!hash) return false;
  const usable = known.filter((other) => /^[0-9a-f]{16}$/.test(other));
  return usable.some((other) => hashDistance(hash, other) <= maxDistance);
}

export interface AnimePoolRoll {
  index: AnimeIndex;
  added: AnimeImageEntry[];
  evicted: AnimeImageEntry[];
  attempts: number;
}

/**
 * Adds one fresh picture a day (eight when the pool is still bootstrapping), evicts the oldest once
 * the pool is full, and leaves the index untouched when nothing usable was downloaded.
 */
export async function rollAnimePool(env: Env, now = new Date()): Promise<AnimePoolRoll | null> {
  const existing = await readExisting<AnimeIndex>(env, ANIME_INDEX_KEY);
  const images = [...(existing?.images ?? [])].sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  const target = images.length < POOL_MIN ? POOL_MIN : images.length + 1;
  const want = Math.max(1, Math.min(MAX_ADDITIONS, target - images.length));
  const known = images.map((image) => image.hash).filter(Boolean);
  const addedAt = now.toISOString();

  const collected: { candidate: ImageCandidate; id: string }[] = [];
  let attempts = 0;
  while (attempts < MAX_ATTEMPTS && collected.length < want) {
    attempts++;
    try {
      const candidate = await fetchRandomAnime(env);
      const hash = imageHash(candidate.bytes);
      if (isKnownImage(hash, known)) continue;
      const id = hash ?? byteHash(candidate.bytes);
      if (known.includes(id) || collected.some((entry) => entry.id === id)) continue;
      known.push(id);
      collected.push({ candidate, id });
    } catch (error) { console.error('[anime-images]', error); }
  }
  // Nothing usable means a bad upstream day: the pool the frontend already knows stays as is.
  if (!collected.length) return null;

  const added: AnimeImageEntry[] = [];
  for (const { candidate, id } of collected) {
    const file = `${id}.${imageExtension(candidate.contentType)}`;
    const key = `${ANIME_PREFIX}${file}`;
    await env.CONTENT_BUCKET.put(key, candidate.bytes, { httpMetadata: { contentType: candidate.contentType } });
    const entry: AnimeImageEntry = { key, file, contentType: candidate.contentType, hash: id, addedAt };
    const size = imageDimensions(candidate.bytes);
    if (size) { entry.width = size.width; entry.height = size.height; }
    added.push(entry);
  }

  const pool = [...images, ...added];
  const evicted = pool.length > POOL_MAX ? pool.splice(0, pool.length - POOL_MAX) : [];
  for (const image of evicted) {
    try { await env.CONTENT_BUCKET.delete(image.key); }
    catch (error) { console.error('[anime-images:evict]', error); }
  }

  const index: AnimeIndex = { updatedAt: addedAt, images: pool };
  await env.CONTENT_BUCKET.put(ANIME_INDEX_KEY, JSON.stringify(index, null, 2), { httpMetadata: jsonMeta });
  return { index, added, evicted, attempts };
}