import test from 'node:test';
import assert from 'node:assert/strict';
import { encode } from 'jpeg-js';
import {
  ANIME_INDEX_KEY, MAX_ATTEMPTS, POOL_MAX, byteHash, imageExtension, isKnownImage, rollAnimePool,
  type AnimeImageEntry, type AnimeIndex,
} from '../workers/aggregator/src/sources/anime-image';
import { imageDimensions, imageHash, jpegSize, pngSize, webpSize } from '../workers/aggregator/src/image-hash';
import { runAnimeImages } from '../workers/aggregator/src/tasks';
import type { Env } from '../workers/aggregator/src/types';

/** Deterministic noise with a deliberately non-square size, so the stored width/height are telling. */
function jpeg(seed: number, width = 64, height = 40): ArrayBuffer {
  const data = Buffer.alloc(width * height * 4);
  let state = seed * 2654435761 + 12345;
  for (let i = 0; i < width * height; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    const value = (state >> 16) & 0xff;
    data[i * 4] = value;
    data[i * 4 + 1] = (value * 3) & 0xff;
    data[i * 4 + 2] = (value + seed * 37) & 0xff;
    data[i * 4 + 3] = 255;
  }
  const encoded = encode({ data, width, height }, 90);
  return encoded.data.buffer.slice(encoded.data.byteOffset, encoded.data.byteOffset + encoded.data.byteLength) as ArrayBuffer;
}

function png(width: number, height: number): ArrayBuffer {
  const data = new Uint8Array(33);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  data.set([0, 0, 0, 13], 8);
  data.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(data.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return data.buffer;
}

function webp(width: number, height: number): ArrayBuffer {
  const data = new Uint8Array(30);
  const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) data[offset + i] = text.charCodeAt(i); };
  ascii(0, 'RIFF');
  ascii(8, 'WEBP');
  ascii(12, 'VP8X');
  const put24 = (offset: number, value: number) => { data[offset] = value & 0xff; data[offset + 1] = (value >> 8) & 0xff; data[offset + 2] = (value >> 16) & 0xff; };
  put24(24, width - 1);
  put24(27, height - 1);
  return data.buffer;
}

function bucket(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const puts: string[] = [];
  const deletes: string[] = [];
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
    delete: async (key: string) => { deletes.push(key); store.delete(key); },
  };
  return { fake, store, puts, deletes };
}

function env(fake: ReturnType<typeof bucket>['fake']): Env {
  return { CONTENT_BUCKET: fake as unknown as Env['CONTENT_BUCKET'], UAPI_KEY: 'uapi-test' };
}

/** Serves a stream of pictures: the redirect endpoint, then the CDN file it points at. */
async function withImages<T>(seeds: number[], body: () => Promise<T>): Promise<{ result: T; requests: string[] }> {
  const original = globalThis.fetch;
  const requests: string[] = [];
  let cursor = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.includes('/random/image')) {
      return new Response(null, { status: 302, headers: { Location: `https://cdn.example.test/anime/${cursor}.jpg` } });
    }
    const index = cursor++ % seeds.length;
    return new Response(jpeg(seeds[index]), { headers: { 'Content-Type': 'image/jpeg' } });
  }) as typeof fetch;
  try { return { result: await body(), requests }; } finally { globalThis.fetch = original; }
}

function entry(hash: string, addedAt: string): AnimeImageEntry {
  const file = `${hash}.jpg`;
  return { key: `misc/anime-images/${file}`, file, contentType: 'image/jpeg', width: 64, height: 40, hash, addedAt };
}

function pool(count: number): AnimeIndex {
  const base = Date.UTC(2026, 10, 1);
  return {
    updatedAt: 'x',
    images: Array.from({ length: count }, (_, index) => entry(
      `${String(index + 1).padStart(8, '0')}deadbeef`.slice(0, 16),
      new Date(base + index * 3600000).toISOString(),
    )),
  };
}

test('an empty pool is bootstrapped to eight pictures in one run', async () => {
  const { fake, store, puts } = bucket();
  const now = new Date('2026-12-01T15:30:00.000Z');
  const { result, requests } = await withImages([1, 2, 3, 4, 5, 6, 7, 8], () => rollAnimePool(env(fake), now));

  assert.ok(result);
  assert.equal(result!.added.length, 8);
  assert.equal(result!.evicted.length, 0);
  // Two subrequests per picture, well inside the slot budget.
  assert.equal(requests.length, 16);

  const index = store.get(ANIME_INDEX_KEY) as AnimeIndex;
  assert.equal(index.images.length, 8);
  assert.equal(index.updatedAt, now.toISOString());
  assert.deepEqual(index.images.map((image) => image.addedAt), Array(8).fill(now.toISOString()));

  const first = index.images[0];
  const expectedHash = imageHash(jpeg(1))!;
  assert.equal(first.hash, expectedHash);
  assert.equal(first.file, `${expectedHash}.jpg`); // content-addressed, immutable
  assert.equal(first.key, `misc/anime-images/${expectedHash}.jpg`);
  assert.equal(first.contentType, 'image/jpeg');
  // The real pixels (64x40), not the 9x8 dHash thumbnail.
  assert.equal(first.width, 64);
  assert.equal(first.height, 40);
  assert.equal(first.hash.length, 16);

  assert.deepEqual(puts.filter((key) => key !== ANIME_INDEX_KEY).length, 8);
  assert.ok(puts.includes(ANIME_INDEX_KEY));
});

test('a steady-state run adds exactly one picture, newest last', async () => {
  const initial = pool(10);
  const { fake, store } = bucket({ [ANIME_INDEX_KEY]: initial });
  const { result } = await withImages([99], () => rollAnimePool(env(fake), new Date('2026-12-01T15:30:00.000Z')));

  assert.equal(result!.added.length, 1);
  assert.equal(result!.evicted.length, 0);
  const index = store.get(ANIME_INDEX_KEY) as AnimeIndex;
  assert.equal(index.images.length, 11);
  assert.equal(index.images[10].hash, imageHash(jpeg(99)));
  assert.deepEqual(index.images.slice(0, 10), initial.images);
});

test('the pool is capped at thirty: the oldest entry is evicted and its object deleted', async () => {
  const initial = pool(POOL_MAX);
  const { fake, store, deletes } = bucket({ [ANIME_INDEX_KEY]: initial });
  const { result } = await withImages([42], () => rollAnimePool(env(fake), new Date('2026-12-01T15:30:00.000Z')));

  const oldest = initial.images[0];
  assert.equal(result!.evicted.length, 1);
  assert.equal(result!.evicted[0].key, oldest.key);
  assert.deepEqual(deletes, [oldest.key]);

  const index = store.get(ANIME_INDEX_KEY) as AnimeIndex;
  assert.equal(index.images.length, POOL_MAX);
  assert.equal(index.images[0].hash, initial.images[1].hash);
  assert.equal(index.images[POOL_MAX - 1].hash, imageHash(jpeg(42)));
  assert.ok(!index.images.some((image) => image.key === oldest.key));
});

test('a run that only sees pool pictures changes nothing', async () => {
  const initial = pool(8);
  const { fake, store, puts, deletes } = bucket({ [ANIME_INDEX_KEY]: initial });
  // The single seed is already in the pool, so every attempt is a duplicate.
  const seed = 5;
  const known = imageHash(jpeg(seed))!;
  initial.images[0].hash = known;
  initial.images[0].file = `${known}.jpg`;
  initial.images[0].key = `misc/anime-images/${known}.jpg`;
  const { result, requests } = await withImages([seed], () => rollAnimePool(env(fake), new Date('2026-12-01T15:30:00.000Z')));

  assert.equal(result, null);
  assert.ok(requests.length <= MAX_ATTEMPTS * 2);
  assert.deepEqual(puts, []);
  assert.deepEqual(deletes, []);
  assert.equal(((store.get(ANIME_INDEX_KEY) as AnimeIndex).images[0]).hash, known);
});

test('the task reports a skipped run instead of emptying the pool', async () => {
  const initial = pool(3);
  const known = imageHash(jpeg(7))!;
  initial.images[0].hash = known;
  const { fake, puts } = bucket({ [ANIME_INDEX_KEY]: initial });
  const { result } = await withImages([7], () => runAnimeImages(env(fake)));
  assert.deepEqual(result, { task: 'anime-images', ok: 0, failed: 1, skipped: true });
  assert.deepEqual(puts, []);
});

test('real dimensions come from the file header, for jpeg, png and webp', () => {
  const photo = jpeg(3, 128, 72);
  assert.deepEqual(jpegSize(photo), { width: 128, height: 72 });
  assert.deepEqual(imageDimensions(photo), { width: 128, height: 72 });
  assert.deepEqual(pngSize(png(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(imageDimensions(png(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(webpSize(webp(1024, 576)), { width: 1024, height: 576 });
  assert.deepEqual(imageDimensions(webp(1024, 576)), { width: 1024, height: 576 });
  // Unknown formats are simply omitted, not guessed.
  assert.equal(imageDimensions(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer), null);
  assert.equal(imageExtension('image/png'), 'png');
  assert.equal(imageExtension('image/webp'), 'webp');
  assert.equal(imageExtension('image/jpeg'), 'jpg');
});

test('pictures the dHash decoder cannot read still get a stable content address', () => {
  const bytes = png(12, 9);
  const id = byteHash(bytes);
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(byteHash(bytes), id);
  assert.notEqual(byteHash(png(13, 9)), id);
});

test('isKnownImage compares dHashes with the tolerance used elsewhere', () => {
  assert.equal(isKnownImage(null, ['abcdef0123456789']), false);
  assert.equal(isKnownImage('abcdef0123456789', ['abcdef0123456789']), true);
  assert.equal(isKnownImage('0000000000000000', ['ffffffffffffffff']), false);
});