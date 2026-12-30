import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { aaModelsSchema, animeImagesSchema, animeScheduleSchema, animeSeasonSchema } from '../src/lib/content';
import { collection } from '../src/worker/handlers/api';
import { animeImage, animeImageNamePattern } from '../src/worker/handlers/media';
import worker from '../src/worker/index';
import type { Env } from '../src/server/r2';

const scheduleSample = {
  updatedAt: '2026-11-30T02:00:00Z',
  weekStart: '2026-11-30',
  weekEnd: '2026-12-06',
  items: [
    {
      anilistId: 176496, bgmId: 445717, titleCn: '葬送的芙莉莲 第二季', titleNative: '葬送のフリーレン 第2期',
      titleRomaji: 'Sousou no Frieren 2nd Season', episode: 9, totalEpisodes: 28,
      airingAt: 1764536400, cover: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx176496.jpg',
      color: '#6a8fd8', siteUrl: 'https://anilist.co/anime/176496',
    },
    {
      anilistId: 163134, titleNative: '薬屋のひとりごと 第2期', titleRomaji: 'Kusuriya no Hitorigoto 2nd Season',
      episode: 33, airingAt: 1764540000, cover: '/anime-image/maomao-2-33.webp', siteUrl: 'https://anilist.co/anime/163134',
    },
  ],
};

const seasonSample = {
  updatedAt: '2026-11-30T02:00:00Z', season: 'FALL', year: 2026,
  items: [{
    anilistId: 185660, bgmId: 513129, titleCn: '胆大党 第二季', titleNative: 'ダンダダン 第2期',
    titleRomaji: 'Dandadan 2nd Season', cover: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx185660.jpg',
    score: 82.5, genres: ['Action', 'Comedy'], episodes: 12, popularity: 245000,
    siteUrl: 'https://anilist.co/anime/185660',
  }],
};

const imagesSample = {
  updatedAt: '2026-11-30T02:00:00Z',
  images: [
    { key: 'misc/anime-images/0123456789abcdef.webp', file: '0123456789abcdef.webp', contentType: 'image/webp', width: 640, height: 360, hash: '0123456789abcdef', addedAt: '2026-11-29T18:00:00Z' },
    { key: 'misc/anime-images/fedcba9876543210.jpg', file: 'fedcba9876543210.jpg', contentType: 'image/jpeg', hash: 'fedcba9876543210', addedAt: '2026-11-30T01:00:00Z' },
  ],
};

const legacyModels = {
  updatedAt: '2026-11-30T02:00:00Z',
  source: { name: 'Artificial Analysis', url: 'https://artificialanalysis.ai/', tier: 'primary' },
  stats: { models: 2, baseModels: 2, costModels: 2, medianIntelligence: 55, costMedianIntelligence: 61 },
  items: [
    { slug: 'model-a', name: 'Model A', baseName: 'Model A', baseKey: 'a', creator: 'ACME', effort: null, mode: null, fallback: false, isMax: false, isBestConfig: true, isEfficiencyFrontier: false, intelligence: 60, costPerTask: 0.4, priceInput: 1, priceOutput: 2, releaseDate: '2026-01-01', sourceUrl: 'https://artificialanalysis.ai/models/a' },
    { slug: 'model-b', name: 'Model B', baseName: 'Model B', baseKey: 'b', creator: null, effort: 'high', mode: null, fallback: true, isMax: true, isBestConfig: false, isEfficiencyFrontier: true, intelligence: null, costPerTask: null, priceInput: null, priceOutput: null, releaseDate: null, sourceUrl: 'https://artificialanalysis.ai/models/b' },
  ],
};

test('anime schedule schema accepts the aggregator payload and rejects broken entries', () => {
  const parsed = animeScheduleSchema.parse(scheduleSample);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[1].totalEpisodes, undefined);
  assert.equal(parsed.items[1].cover, '/anime-image/maomao-2-33.webp');
  assert.equal(parsed.updatedAt, scheduleSample.updatedAt);

  assert.throws(() => animeScheduleSchema.parse({ ...scheduleSample, items: [{ ...scheduleSample.items[0], airingAt: undefined }] }));
  assert.throws(() => animeScheduleSchema.parse({ ...scheduleSample, items: [{ ...scheduleSample.items[0], airingAt: '1764536400' }] }));
  assert.throws(() => animeScheduleSchema.parse({ ...scheduleSample, items: [{ ...scheduleSample.items[0], siteUrl: 'javascript:alert(1)' }] }));
  assert.throws(() => animeScheduleSchema.parse({ ...scheduleSample, items: [{ ...scheduleSample.items[0], color: 'blue' }] }));
  // Timestamps are unix seconds, so a negative value is nonsense.
  assert.throws(() => animeScheduleSchema.parse({ ...scheduleSample, items: [{ ...scheduleSample.items[0], airingAt: -1 }] }));
});

test('anime season schema defaults genres and keeps optional score/episodes', () => {
  const parsed = animeSeasonSchema.parse(seasonSample);
  assert.equal(parsed.season, 'FALL');
  assert.deepEqual(parsed.items[0].genres, ['Action', 'Comedy']);
  const minimal = animeSeasonSchema.parse({
    season: 'winter', year: 2027,
    items: [{ anilistId: 1, titleNative: '作品', titleRomaji: 'Work', cover: 'https://example.com/c.jpg', popularity: 0, siteUrl: 'https://anilist.co/anime/1' }],
  });
  assert.deepEqual(minimal.items[0].genres, []);
  assert.equal(minimal.items[0].score, undefined);
  assert.throws(() => animeSeasonSchema.parse({ ...seasonSample, items: [{ ...seasonSample.items[0], popularity: -3 }] }));
  assert.throws(() => animeSeasonSchema.parse({ ...seasonSample, year: 12 }));
});

test('anime images schema matches the content-addressed pool', () => {
  const parsed = animeImagesSchema.parse(imagesSample);
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.images[0].width, 640);
  assert.equal(parsed.images[1].file, 'fedcba9876543210.jpg');
  assert.equal(parsed.updatedAt, imagesSample.updatedAt);
  // The batched shape is gone; only the flat pool survives.
  assert.equal('batches' in parsed, false);

  // The upstream random-image API mostly hands back AVIF, so the pool schema has to accept it.
  const avif = imagesSample.images[0];
  const avifParsed = animeImagesSchema.parse({ updatedAt: null, images: [{ ...avif, key: 'misc/anime-images/0123456789abcdef.avif', file: '0123456789abcdef.avif', contentType: 'image/avif' }] });
  assert.equal(avifParsed.images[0].file, '0123456789abcdef.avif');

  const entry = imagesSample.images[0];
  for (const bad of [
    { ...entry, key: 'misc/anime-images/../secret.webp' },
    { ...entry, key: 'misc/anime-images/0123456789ABCDEF.webp' },
    { ...entry, key: 'anime-images/0123456789abcdef.webp' },
    { ...entry, file: 'nothex.webp' },
    { ...entry, file: '0123456789abcdef.svg' },
    { ...entry, hash: '' },
    { ...entry, hash: 'zzzz-zzzz' },
    { ...entry, addedAt: undefined },
    { ...entry, contentType: undefined },
  ]) assert.throws(() => animeImagesSchema.parse({ updatedAt: null, images: [bad] }), JSON.stringify(bad));

  const pool = (n: number) => ({
    updatedAt: null,
    images: Array.from({ length: n }, (_, i) => {
      const digest = String(i).padStart(16, '0');
      return { ...entry, key: `misc/anime-images/${digest}.webp`, file: `${digest}.webp`, hash: digest };
    }),
  });
  assert.equal(animeImagesSchema.parse(pool(30)).images.length, 30);
  assert.throws(() => animeImagesSchema.parse(pool(31)));
});

test('AA models schema stays backward compatible and accepts the new optional fields', () => {
  const legacy = aaModelsSchema.parse(legacyModels);
  assert.equal(legacy.items.length, 2);
  assert.equal(legacy.top20, undefined);
  assert.equal(legacy.items[0].capabilities, undefined);

  const extended = aaModelsSchema.parse({
    ...legacyModels,
    top20: ['model-a', 'model-b'],
    items: legacyModels.items.map((item) => ({
      ...item,
      capabilities: ['vision', 'tool-use'], inputModalities: ['text', 'image'], outputModalities: ['text'],
    })),
  });
  assert.deepEqual(extended.top20, ['model-a', 'model-b']);
  assert.deepEqual(extended.items[1].outputModalities, ['text']);
  assert.throws(() => aaModelsSchema.parse({ ...legacyModels, top20: 'model-a' }));
  assert.throws(() => aaModelsSchema.parse({ ...legacyModels, items: [{ ...legacyModels.items[0], capabilities: 'vision' }] }));
  assert.throws(() => aaModelsSchema.parse({ ...legacyModels, items: [{ ...legacyModels.items[0], sourceUrl: 'ftp://example.com/a' }] }));
});

test('collection handler resolves the new anime keys and still 404s unknown ones', async () => {
  const objects: Record<string, unknown> = {
    'misc/anime/schedule.json': scheduleSample,
    'misc/anime/season.json': seasonSample,
    'misc/anime-images/index.json': imagesSample,
  };
  const requested: string[] = [];
  const env = {
    CONTENT_BUCKET: { get: async (key: string) => { requested.push(key); return key in objects ? { json: async () => objects[key] } : null; } },
  } as unknown as Env;
  const request = new Request('https://site.example/api/anime-schedule');

  for (const [name, key] of [['anime-schedule', 'misc/anime/schedule.json'], ['anime-season', 'misc/anime/season.json'], ['anime-images', 'misc/anime-images/index.json']]) {
    const response = await collection(request, env, [name]);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=60, must-revalidate');
    assert.deepEqual(await response.json(), objects[key]);
  }
  assert.ok(requested.includes('misc/anime/schedule.json'));

  const missing = await collection(request, { CONTENT_BUCKET: { get: async () => null } } as unknown as Env, ['anime-schedule']);
  assert.equal(missing.status, 404);
  const unknown = await collection(request, env, ['anime-unknown']);
  assert.equal(unknown.status, 404);
});

test('worker router exposes anime endpoints and rejects unsafe image names before R2', async () => {
  const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3]);
  const keys = new Map<string, Uint8Array>([['misc/anime-images/0123456789abcdef.webp', bytes]]);
  let lookups = 0;
  const object = (body: Uint8Array) => ({
    body, size: body.length, httpEtag: 'W/"etag-1"', uploaded: new Date('2026-11-30T00:00:00Z'),
    writeHttpMetadata(headers: Headers) { headers.set('Content-Type', 'image/webp'); },
  });
  const env = {
    CONTENT_BUCKET: {
      get: async (key: string) => { lookups++; const value = keys.get(key); return value ? object(value) : null; },
      head: async (key: string) => { lookups++; const value = keys.get(key); return value ? object(value) : null; },
    },
    ASSETS: { fetch: async () => new Response('static fish') },
  } as unknown as Env;

  const ok = await worker.fetch(new Request('https://site.example/anime-image/0123456789abcdef.webp'), env);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'image/webp');
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(ok.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(ok.headers.get('Content-Length'), String(bytes.length));
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), bytes);

  const head = await worker.fetch(new Request('https://site.example/anime-image/0123456789abcdef.webp', { method: 'HEAD' }), env);
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('Content-Length'), String(bytes.length));

  const missing = await worker.fetch(new Request('https://site.example/anime-image/nope-1.webp'), env);
  assert.equal(missing.status, 404);

  // The router pattern cannot even match a slash, but encoded separators reach the handler: both must 404.
  const unsafePaths = ['/anime-image/%2e%2e%2fsecret.webp', '/anime-image/..%5csecret.webp', '/anime-image/Upper.webp', '/anime-image/x.svg', '/anime-image/a.webp%00'];
  for (const path of unsafePaths) {
    const before = lookups;
    const response = await worker.fetch(new Request(`https://site.example${path}`), env);
    assert.equal(response.status, 404, path);
    assert.equal(lookups, before, `${path} must not reach R2`);
  }

  // Unknown API collections stay 404 and the static fallback is untouched.
  assert.equal((await worker.fetch(new Request('https://site.example/api/anime-nope'), env)).status, 404);
  assert.equal(await (await worker.fetch(new Request('https://site.example/elsewhere'), env)).text(), 'static fish');
});

test('animeImage serves bytes from misc/anime-images with real ephemeral Miniflare R2', async (t) => {
  const require = createRequire(import.meta.resolve('wrangler'));
  const { buildSync }: { buildSync(options: object): { outputFiles: { text: string }[] } } = require('esbuild');
  const bundled = buildSync({
    stdin: {
      contents: `
      import { animeImage } from './src/worker/handlers/media';
      export default { async fetch(request, env) {
        const url = new URL(request.url);
        let gets = 0;
        const bucket = new Proxy(env.CONTENT_BUCKET, { get(target, name) {
          if (name === 'get') return (...args) => { gets++; return target.get(...args); };
          const value = Reflect.get(target, name);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        const response = await animeImage(request, { ...env, CONTENT_BUCKET: bucket, LOCAL_DEV: url.searchParams.get('local') }, [url.searchParams.get('file')]);
        response.headers.set('X-Test-Gets', String(gets));
        return response;
      } };
    `,
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const mf = new Miniflare({ modules: true, script: bundled.outputFiles[0].text, r2Buckets: ['CONTENT_BUCKET'] });
  try {
    const bucket = await mf.getR2Bucket('CONTENT_BUCKET');
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    await bucket.put('misc/anime-images/0123456789abcdef.png', bytes, { httpMetadata: { contentType: 'image/png', cacheControl: 'public, max-age=1' } });
    const request = (file: string, method = 'GET', headers?: Record<string, string>, local = false) => mf.dispatchFetch(
      `https://site.example/?file=${encodeURIComponent(file)}&local=${local ? 'true' : ''}`, { method, headers });

    await t.test('GET returns the exact bytes and our cache policy wins over stored metadata', async () => {
      const response = await request('0123456789abcdef.png');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Type'), 'image/png');
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(response.headers.get('ETag'), (await bucket.head('misc/anime-images/0123456789abcdef.png'))?.httpEtag);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    });
    await t.test('avif files are served and fall back to image/avif without stored metadata', async () => {
      const avifBytes = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
      await bucket.put('misc/anime-images/840f99d33a17d511.avif', avifBytes);
      const response = await request('840f99d33a17d511.avif');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Type'), 'image/avif');
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), avifBytes);
    });
    await t.test('conditional requests return 304 and local dev is no-store', async () => {
      const etag = (await bucket.head('misc/anime-images/0123456789abcdef.png'))!.httpEtag;
      for (const method of ['GET', 'HEAD']) {
        const response = await request('0123456789abcdef.png', method, { 'If-None-Match': etag });
        assert.equal(response.status, 304, method);
        assert.equal(response.body, null);
      }
      const local = await request('0123456789abcdef.png', 'GET', undefined, true);
      assert.equal(local.status, 200);
      assert.equal(local.headers.get('Cache-Control'), 'no-store');
      await local.arrayBuffer();
    });
    await t.test('missing files and unsafe names return 404 without reading R2', async () => {
      assert.equal((await request('missing-1.webp')).status, 404);
      for (const file of ['../secret.webp', 'sub/dir.webp', 'UPPER.webp', 'x.svg', 'x.webp%00', '.hidden.webp', '']) {
        const response = await request(file);
        assert.equal(response.status, 404, file);
        assert.equal(response.headers.get('X-Test-Gets'), '0', `${file} must not reach R2`);
      }
    });
  } finally { await mf.dispose(); }
});

test('anime image name matcher is anchored', () => {
  for (const good of ['0123456789abcdef.webp', 'fedcba9876543210.jpeg', '0000000000000000.png', 'x.gif', '840f99d33a17d511.avif', 'a'.repeat(120) + '.jpg']) assert.ok(animeImageNamePattern.test(good), good);
  for (const bad of ['a.webp/', '/a.webp', 'a/b.webp', 'A.webp', 'a.svg', 'a.webp?x=1', 'a.webp ', '.webp', 'a'.repeat(121) + '.jpg']) assert.equal(animeImageNamePattern.test(bad), false, bad);
});