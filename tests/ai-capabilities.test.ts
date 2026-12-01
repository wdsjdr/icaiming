import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITIES_KEY, AA_MODELS_KEY, MANUAL_OVERRIDES, MATCHER_VERSION, applyCapabilities, hashSlugs, isEntryStale, matchUapisModel,
  normalizeModelName, normalizeProvider, pickTop20, syncCapabilities,
  type AaModelsFile, type CapabilitiesFile, type UapisModel,
} from '../workers/aggregator/src/sources/capabilities';
import type { AaModelItem } from '../workers/aggregator/src/sources/aa';
import type { Env } from '../workers/aggregator/src/types';

function item(over: Partial<AaModelItem> & { slug: string; name: string }): AaModelItem {
  return {
    baseName: over.name,
    baseKey: over.name.toLowerCase(),
    creator: 'Acme',
    effort: null,
    mode: null,
    fallback: false,
    isMax: false,
    isBestConfig: true,
    isEfficiencyFrontier: false,
    intelligence: 30,
    costPerTask: 1,
    priceInput: null,
    priceOutput: null,
    releaseDate: null,
    sourceUrl: 'https://artificialanalysis.ai',
    ...over,
  };
}

function bucket(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const writes: string[] = [];
  const removed: string[] = [];
  const fake = {
    put: async (key: string, value: unknown) => {
      store.set(key, typeof value === 'string' ? JSON.parse(value) : value);
      writes.push(key);
      return null;
    },
    get: async (key: string) => {
      if (!store.has(key)) return null;
      const value = store.get(key);
      return { json: async () => value, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as R2ObjectBody;
    },
    head: async (key: string) => (store.has(key) ? ({} as R2Object) : null),
    list: async () => ({ objects: [], truncated: false, cursor: undefined }),
    delete: async (key: string) => { removed.push(key); store.delete(key); },
  };
  return { fake, store, writes, removed };
}

function env(fake: ReturnType<typeof bucket>['fake']): Env {
  return { CONTENT_BUCKET: fake as unknown as Env['CONTENT_BUCKET'], UAPI_KEY: 'uapi-test' };
}

async function withFetch<T>(stub: (url: string, init?: RequestInit) => Response, body: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => stub(String(input), init)) as typeof fetch;
  try { return await body(); } finally { globalThis.fetch = original; }
}

const catalog: UapisModel[] = [
  { id: 'gpt-6-sol', name: 'GPT-6 Sol (high)', provider: 'OpenAI', capabilities: ['vision', 'tools'], input_modalities: ['text', 'image'], output_modalities: ['text'] },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro', provider: 'Google DeepMind', capabilities: ['search'], input_modalities: ['text'], output_modalities: ['text'] },
  { id: 'claude-5-sonnet', name: 'Claude Sonnet 5', provider: 'Anthropic', capabilities: [], input_modalities: ['text'], output_modalities: ['text'] },
];

// Shapes taken from the real catalog: "Google: " display prefixes, provider-prefixed ids, variant
// rows (base/preview/batch, a second vendor spelling) and a TTS row with type "speech".
const geminiCatalog: UapisModel[] = [
  { id: 'google/gemini-2.5-pro', name: 'Google: Gemini 2.5 Pro', provider: 'google', type: 'language', input_modalities: ['audio', 'file', 'image', 'text', 'video'], output_modalities: ['text'], capabilities: ['reasoning', 'structured_output', 'tools'] },
  { id: 'google/gemini-2.5-pro-preview', name: 'Google: Gemini 2.5 Pro Preview 06-05', provider: 'google', type: 'language', input_modalities: ['text'], output_modalities: ['text'] },
  { id: 'gemini-2.5-pro-deepmind', name: 'Google: Gemini 2.5 Pro', provider: 'Google DeepMind', type: 'language', input_modalities: ['video', 'text'], output_modalities: ['text', 'audio'], capabilities: ['long_context'] },
  { id: 'gemini-2.5-pro-preview-tts', name: 'Gemini 2.5 Pro', provider: 'google', type: 'speech', input_modalities: ['text'], output_modalities: ['audio'], capabilities: ['tts'] },
];

const geminiIdentity = { creator: 'Google', baseName: 'Gemini 2.5 Pro', name: 'Gemini 2.5 Pro' };

test('normalizeModelName strips effort suffixes and normalises spaces/dots', () => {
  assert.equal(normalizeModelName('GPT-6 Sol (high)'), 'gpt-6-sol');
  assert.equal(normalizeModelName('GPT-6 Sol (xhigh)'), 'gpt-6-sol');
  assert.equal(normalizeModelName('Grok 4.7 Reasoning'), 'grok-4-7');
  assert.equal(normalizeModelName('Claude Sonnet 5.5 (Max, Default Fallback)'), 'claude-sonnet-5-5');
  assert.equal(normalizeModelName('Gemini 2.0 Flash Thinking'), 'gemini-2-0-flash');
  // Unknown parentheticals and version numbers stay: different versions must not collapse.
  assert.equal(normalizeModelName("Gemini 2.5 Pro Preview (May '25)"), 'gemini-2-5-pro-preview-(may-\'25)');
  // Catalog display names carry a short "<provider>: " prefix.
  assert.equal(normalizeModelName('Google: Gemini 2.5 Pro'), 'gemini-2-5-pro');
  assert.equal(normalizeModelName('OpenAI: GPT-6 Sol (high)'), 'gpt-6-sol');
  assert.equal(normalizeProvider('Google DeepMind'), 'googledeepmind');
  assert.equal(normalizeProvider('OpenAI Inc.'), 'openai');
});

test('pickTop20 keeps one best configuration per model, ordered by intelligence', () => {
  const items = [
    item({ slug: 'a-max', name: 'A (max)', baseName: 'A', baseKey: 'a', intelligence: 40, isBestConfig: true }),
    item({ slug: 'a-low', name: 'A (low)', baseName: 'A', baseKey: 'a', intelligence: 20, isBestConfig: false }),
    item({ slug: 'b', name: 'B', intelligence: 50, isBestConfig: true }),
    item({ slug: 'c', name: 'C', intelligence: 10, isBestConfig: false }),
  ];
  // The board's best-config flag wins: unpicked variants (and their models) stay out of the top 20.
  assert.deepEqual(pickTop20(items, 2).map((entry) => entry.slug), ['b', 'a-max']);
  assert.deepEqual(pickTop20(items).map((entry) => entry.slug), ['b', 'a-max']);
  // Without flags the grouping still collapses variants of the same base model.
  const unmarked = items.map((entry) => ({ ...entry, isBestConfig: false }));
  assert.deepEqual(pickTop20(unmarked).map((entry) => entry.slug), ['b', 'a-max', 'c']);
  // The list is capped at twenty rows.
  const many = Array.from({ length: 30 }, (_, index) => item({ slug: `m${index}`, name: `M${index}`, intelligence: index }));
  assert.equal(pickTop20(many).length, 20);
});

test('matchUapisModel uses creator + normalised name, with manual overrides first', () => {
  assert.equal(matchUapisModel('gpt-6-sol-high', { creator: 'OpenAI', baseName: 'GPT-6 Sol', name: 'GPT-6 Sol (high)' }, catalog)?.id, 'gpt-6-sol');
  assert.equal(matchUapisModel('gemini-3-pro', { creator: 'Google', baseName: 'Gemini 3 Pro', name: 'Gemini 3 Pro' }, catalog)?.id, 'gemini-3-pro');
  // A name match under the wrong provider is not enough.
  assert.equal(matchUapisModel('x', { creator: 'Meta', baseName: 'Claude Sonnet 5', name: 'Claude Sonnet 5' }, catalog), null);
  // The override wins over a name mismatch and is ignored when its target is missing.
  assert.equal(matchUapisModel('weird-slug', { creator: 'Anthropic', baseName: 'Claude 5', name: 'Claude 5' }, catalog, { 'weird-slug': 'claude-5-sonnet' })?.id, 'claude-5-sonnet');
  assert.equal(matchUapisModel('weird-slug', { creator: 'Anthropic', baseName: 'Claude 5', name: 'Claude 5' }, catalog, { 'weird-slug': 'missing' }), null);
  // The shipped override map is a plain slug→id object, empty unless a real case needs it.
  assert.equal(typeof MANUAL_OVERRIDES, 'object');
});

test('matchUapisModel strips "Google: " prefixes, unions variants and prefers the base row', () => {
  const merged = matchUapisModel('gemini-2-5-pro', geminiIdentity, geminiCatalog);
  assert.ok(merged);
  // Audio and video both survive the merge across the base and the DeepMind variant.
  assert.deepEqual(merged.inputModalities, ['audio', 'file', 'image', 'text', 'video']);
  assert.deepEqual(merged.outputModalities, ['text', 'audio']);
  assert.deepEqual(merged.capabilities, ['reasoning', 'structured_output', 'tools', 'long_context']);
  // The speech (TTS) row must not leak its audio output or capabilities into the chat model.
  assert.ok(!merged.capabilities.includes('tts'));
  // Shortest id among the exact-name rows wins, so -preview/-batch style variants are not picked.
  assert.equal(merged.uapisId, 'google/gemini-2.5-pro');
  assert.equal(merged.id, merged.uapisId);
});

test('matchUapisModel falls back to the id tail when the display name differs', () => {
  const byTail: UapisModel[] = [
    { id: 'google/gemini-2.5-pro', name: 'Vertex flagship chat', provider: 'Google', type: 'language', input_modalities: ['text', 'audio'] },
  ];
  assert.equal(matchUapisModel('gemini-2-5-pro', geminiIdentity, byTail)?.uapisId, 'google/gemini-2.5-pro');
  // Id tails are compared after the same normalisation, so dots and dashes agree.
  const dashed: UapisModel[] = [{ id: 'google/gemini-2-5-pro', name: 'Vertex flagship chat', provider: 'Google' }];
  assert.equal(matchUapisModel('gemini-2-5-pro', geminiIdentity, dashed)?.uapisId, 'google/gemini-2-5-pro');
});

test('matchUapisModel ignores non-chat rows (speech/image/embedding)', () => {
  const speechOnly: UapisModel[] = [
    { id: 'gemini-2.5-pro-preview-tts', name: 'Gemini 2.5 Pro', provider: 'google', type: 'speech', output_modalities: ['audio'] },
  ];
  assert.equal(matchUapisModel('gemini-2-5-pro', geminiIdentity, speechOnly), null);
  const imageOnly: UapisModel[] = [
    { id: 'gemini-2.5-pro-image', name: 'Gemini 2.5 Pro', provider: 'google', type: 'image', output_modalities: ['image'] },
  ];
  assert.equal(matchUapisModel('gemini-2-5-pro', geminiIdentity, imageOnly), null);
  // No type at all is treated as a chat row (older catalog rows omit it).
  const untyped: UapisModel[] = [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', provider: 'google', input_modalities: ['video'] }];
  assert.deepEqual(matchUapisModel('gemini-2-5-pro', geminiIdentity, untyped)?.inputModalities, ['video']);
});

test('isEntryStale retries only unresolved matches, and only after a week', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  assert.equal(isEntryStale(undefined, now), true);
  assert.equal(isEntryStale({ uapisId: 'x', capabilities: [], inputModalities: [], outputModalities: [], checkedAt: '2020-01-01T00:00:00.000Z' }, now), false);
  assert.equal(isEntryStale({ uapisId: null, capabilities: [], inputModalities: [], outputModalities: [], checkedAt: '2026-11-25T00:00:00.000Z' }, now), false);
  assert.equal(isEntryStale({ uapisId: null, capabilities: [], inputModalities: [], outputModalities: [], checkedAt: '2026-11-20T00:00:00.000Z' }, now), true);
});

test('applyCapabilities adds top20 and the optional fields to every row with an entry', () => {
  const file: AaModelsFile = {
    updatedAt: '2026-12-01T00:00:00.000Z',
    items: [item({ slug: 'a', name: 'A' }), item({ slug: 'b', name: 'B' }), item({ slug: 'c', name: 'C' })],
  };
  const merged = applyCapabilities(file, ['a'], {
    a: { uapisId: 'a', capabilities: ['vision'], inputModalities: ['text'], outputModalities: [], checkedAt: 'x' },
    b: { uapisId: 'b', capabilities: ['tools'], inputModalities: ['audio'], outputModalities: [], checkedAt: 'x' },
  });
  assert.deepEqual(merged.top20, ['a']);
  assert.deepEqual(merged.items[0].capabilities, ['vision']);
  assert.deepEqual(merged.items[0].inputModalities, ['text']);
  assert.equal(merged.items[0].outputModalities, undefined);
  // Rows outside the top 20 are decorated too, so cheap models show their tags.
  assert.deepEqual(merged.items[1].capabilities, ['tools']);
  assert.deepEqual(merged.items[1].inputModalities, ['audio']);
  // A row without an entry is left untouched.
  assert.equal(merged.items[2].capabilities, undefined);
});

test('an unchanged top-20 hash never spends a UAPI credit', async () => {
  const items = [item({ slug: 'gpt', name: 'GPT-6 Sol (high)', creator: 'OpenAI', intelligence: 60 })];
  const hash = await hashSlugs(['gpt']);
  const cached: CapabilitiesFile = {
    updatedAt: '2026-11-30T00:00:00.000Z',
    version: MATCHER_VERSION,
    top20Hash: hash,
    entries: { gpt: { uapisId: 'gpt-6-sol', capabilities: ['vision'], inputModalities: ['text'], outputModalities: ['text'], checkedAt: '2026-11-30T00:00:00.000Z' } },
  };
  const { fake, store, writes } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items }, [CAPABILITIES_KEY]: cached });
  const urls: string[] = [];
  const result = await withFetch((url) => { urls.push(url); throw new Error('UAPI must not be called'); },
    () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));

  assert.deepEqual(urls, []);
  assert.equal(result.fetched, false);
  assert.deepEqual(writes, [AA_MODELS_KEY]);
  const written = store.get(AA_MODELS_KEY) as AaModelsFile;
  assert.deepEqual(written.top20, ['gpt']);
  assert.deepEqual(written.items[0].capabilities, ['vision']);
  assert.deepEqual((store.get(CAPABILITIES_KEY) as CapabilitiesFile).top20Hash, hash);
});

test('only the slugs missing from the cache are looked up, with one catalog call', async () => {
  const items = [
    item({ slug: 'gpt', name: 'GPT-6 Sol (high)', creator: 'OpenAI', intelligence: 60 }),
    item({ slug: 'gemini', name: 'Gemini 3 Pro', creator: 'Google', intelligence: 50 }),
  ];
  const cached: CapabilitiesFile = {
    updatedAt: '2026-11-01T00:00:00.000Z',
    version: MATCHER_VERSION,
    top20Hash: 'stale-hash',
    entries: {
      gpt: { uapisId: 'gpt-6-sol', capabilities: ['vision'], inputModalities: ['text'], outputModalities: ['text'], checkedAt: '2026-11-01T00:00:00.000Z' },
    },
  };
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items }, [CAPABILITIES_KEY]: cached });
  const urls: string[] = [];
  const result = await withFetch((url) => {
    urls.push(url);
    return Response.json({ data: catalog, meta: {} });
  }, () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));

  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/ai\/models\?limit=0$/);
  assert.equal(result.fetched, true);
  assert.equal(result.failed, 0);
  const cache = store.get(CAPABILITIES_KEY) as CapabilitiesFile;
  assert.deepEqual(Object.keys(cache.entries).sort(), ['gemini', 'gpt']);
  assert.equal(cache.entries.gpt.checkedAt, '2026-11-01T00:00:00.000Z'); // untouched
  assert.equal(cache.entries.gemini.uapisId, 'gemini-3-pro');
  assert.equal(cache.top20Hash, await hashSlugs(['gpt', 'gemini']));
  const written = store.get(AA_MODELS_KEY) as AaModelsFile;
  assert.deepEqual(written.items[1].capabilities, ['search']);
});

test('a changed hash with no due slugs skips the catalog but rewrites the hash', async () => {
  const items = [item({ slug: 'gpt', name: 'GPT-6 Sol (high)', creator: 'OpenAI', intelligence: 60 })];
  const cached: CapabilitiesFile = {
    updatedAt: '2026-11-30T00:00:00.000Z',
    version: MATCHER_VERSION,
    top20Hash: 'old',
    entries: { gpt: { uapisId: 'gpt-6-sol', capabilities: [], inputModalities: [], outputModalities: [], checkedAt: '2026-11-30T00:00:00.000Z' } },
  };
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items }, [CAPABILITIES_KEY]: cached });
  const result = await withFetch(() => { throw new Error('unexpected fetch'); },
    () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));
  assert.equal(result.fetched, false);
  assert.equal((store.get(CAPABILITIES_KEY) as CapabilitiesFile).top20Hash, await hashSlugs(['gpt']));
});

test('unmatched slugs are cached as null and retried after a week', async () => {
  const items = [item({ slug: 'mystery', name: 'Mystery 9', creator: 'Nobody', intelligence: 5 })];
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items } });
  const first = await withFetch(() => Response.json({ data: catalog }), () =>
    syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));
  assert.equal(first.fetched, true);
  const cache = store.get(CAPABILITIES_KEY) as CapabilitiesFile;
  assert.equal(cache.entries.mystery.uapisId, null);
  assert.deepEqual(cache.entries.mystery.capabilities, []);

  // The same hash on the next day does not call UAPI at all.
  const second = await withFetch(() => { throw new Error('unexpected fetch'); }, () =>
    syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-02T00:00:00.000Z')));
  assert.equal(second.fetched, false);
});

test('every AA row gets capabilities, not just the top 20', async () => {
  const items = Array.from({ length: 25 }, (_, index) =>
    item({ slug: `m${index}`, name: `M${index}`, creator: 'Acme', intelligence: index }));
  const rows: UapisModel[] = Array.from({ length: 25 }, (_, index) => ({
    id: `m${index}`, name: `M${index}`, provider: 'Acme', type: 'language',
    capabilities: ['tools'], input_modalities: ['text'], output_modalities: ['text'],
  }));
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items } });
  const urls: string[] = [];
  const result = await withFetch((url) => { urls.push(url); return Response.json({ data: rows }); },
    () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));

  assert.equal(urls.length, 1); // one catalog call for the whole board
  assert.equal(result.top20.length, 20);
  assert.ok(!result.top20.includes('m0')); // the weakest model is outside the top 20 …
  const written = store.get(AA_MODELS_KEY) as AaModelsFile;
  assert.equal(written.items.length, 25);
  const low = written.items.find((entry) => entry.slug === 'm0');
  assert.ok(low);
  assert.deepEqual(low.capabilities, ['tools']); // … yet still decorated
  assert.deepEqual(low.inputModalities, ['text']);
  const cache = store.get(CAPABILITIES_KEY) as CapabilitiesFile;
  assert.equal(Object.keys(cache.entries).length, 25);
  assert.equal(cache.version, MATCHER_VERSION);
});

test('a stale MATCHER_VERSION makes every cached entry stale and re-matches', async () => {
  const items = [item({ slug: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro', creator: 'Google', intelligence: 60 })];
  const hash = await hashSlugs(['gemini-2-5-pro']);
  const cached: CapabilitiesFile = {
    updatedAt: '2026-11-30T00:00:00.000Z',
    version: MATCHER_VERSION - 1,
    top20Hash: hash, // same shape as today: only the version differs
    entries: {
      'gemini-2-5-pro': { uapisId: 'old-id', capabilities: [], inputModalities: ['text'], outputModalities: ['text'], checkedAt: '2026-11-30T00:00:00.000Z' },
    },
  };
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items }, [CAPABILITIES_KEY]: cached });
  const urls: string[] = [];
  const result = await withFetch((url) => { urls.push(url); return Response.json({ data: geminiCatalog }); },
    () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));

  assert.equal(urls.length, 1);
  assert.equal(result.fetched, true);
  const cache = store.get(CAPABILITIES_KEY) as CapabilitiesFile;
  assert.equal(cache.version, MATCHER_VERSION);
  assert.equal(cache.entries['gemini-2-5-pro'].uapisId, 'google/gemini-2.5-pro');
  assert.deepEqual(cache.entries['gemini-2-5-pro'].inputModalities, ['audio', 'file', 'image', 'text', 'video']);
  const written = store.get(AA_MODELS_KEY) as AaModelsFile;
  assert.deepEqual(written.items[0].inputModalities, ['audio', 'file', 'image', 'text', 'video']);
});

test('a missing entry on a fresh-version cache still triggers the catalog call', async () => {
  const items = [
    item({ slug: 'gpt', name: 'GPT-6 Sol (high)', creator: 'OpenAI', intelligence: 60 }),
    item({ slug: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro', creator: 'Google', intelligence: 50 }),
  ];
  const cached: CapabilitiesFile = {
    updatedAt: '2026-11-30T00:00:00.000Z',
    version: MATCHER_VERSION,
    top20Hash: await hashSlugs(['gpt', 'gemini-2-5-pro']), // hash says "nothing changed"
    entries: {
      gpt: { uapisId: 'gpt-6-sol', capabilities: ['vision'], inputModalities: ['text'], outputModalities: ['text'], checkedAt: '2026-11-30T00:00:00.000Z' },
    },
  };
  const { fake, store } = bucket({ [AA_MODELS_KEY]: { updatedAt: 'x', items }, [CAPABILITIES_KEY]: cached });
  const result = await withFetch(() => Response.json({ data: [...catalog, ...geminiCatalog] }),
    () => syncCapabilities(env(fake), { updatedAt: 'x', items }, new Date('2026-12-01T00:00:00.000Z')));

  assert.equal(result.fetched, true);
  const cache = store.get(CAPABILITIES_KEY) as CapabilitiesFile;
  assert.equal(cache.entries['gemini-2-5-pro'].uapisId, 'google/gemini-2.5-pro');
  assert.equal(cache.entries.gpt.checkedAt, '2026-11-30T00:00:00.000Z');
});