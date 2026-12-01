import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSteamItem, fetchSteamDeals, mergeSteamDeals } from '../workers/aggregator/src/sources/steam';
import { runSteamDeals } from '../workers/aggregator/src/tasks';
import type { Env } from '../workers/aggregator/src/types';

const SPECIAL = {
  id: 1426210,
  name: '双人成行',
  discounted: true,
  discount_percent: 80,
  original_price: 19800,
  final_price: 3960,
  currency: 'CNY',
  large_capsule_image: 'https://shared.akamai.steamstatic.com/capsule.jpg',
  header_image: 'https://shared.akamai.steamstatic.com/header.jpg',
  discount_expiration: 1796320800,
};

function bucket() {
  const store = new Map<string, unknown>();
  return {
    puts: [] as string[],
    store,
    put: async (key: string, value: unknown) => {
      store.set(key, typeof value === 'string' ? JSON.parse(value) : value);
      (store as unknown as { puts: string[] }).puts ??= [];
      return null;
    },
    get: async () => null,
  };
}

async function withFetch<T>(body: unknown, run: () => Promise<T>, status = 200): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test('cleanSteamItem maps a Steam shelf row into site units', () => {
  const deal = cleanSteamItem(SPECIAL);
  assert.ok(deal);
  assert.equal(deal.appid, 1426210);
  assert.equal(deal.nameZh, '双人成行');
  assert.equal(deal.nameEn, '');
  assert.equal(deal.original, 198);
  assert.equal(deal.final, 39.6);
  assert.equal(deal.discount, 80);
  assert.equal(deal.url, 'https://store.steampowered.com/app/1426210');
  assert.equal(deal.endsAt, new Date(1796320800 * 1000).toISOString());
  assert.equal(deal.reviewPercent, null);
  assert.equal(deal.isLow, false);
});

test('cleanSteamItem keeps header as the cover when no capsule is given', () => {
  const deal = cleanSteamItem({ ...SPECIAL, large_capsule_image: undefined });
  assert.equal(deal?.capsule, 'https://shared.akamai.steamstatic.com/header.jpg');
  assert.equal(deal?.header, 'https://shared.akamai.steamstatic.com/header.jpg');
});

test('cleanSteamItem rejects anything that is not a real discount', () => {
  assert.equal(cleanSteamItem({ ...SPECIAL, final_price: 19800 }), null);
  assert.equal(cleanSteamItem({ ...SPECIAL, final_price: 0, original_price: 0 }), null);
  assert.equal(cleanSteamItem({ ...SPECIAL, id: 0 }), null);
  assert.equal(cleanSteamItem({ ...SPECIAL, name: '  ' }), null);
  assert.equal(cleanSteamItem({ ...SPECIAL, original_price: null }), null);
  assert.equal(cleanSteamItem({ name: 'no id' }), null);
  assert.equal(cleanSteamItem(null), null);
});

test('mergeSteamDeals dedupes by appid and sorts by discount then price', () => {
  const cheap = cleanSteamItem({ ...SPECIAL, id: 1, discount_percent: 90, original_price: 10000, final_price: 1000 });
  const duplicate = cleanSteamItem({ ...SPECIAL, id: 1, discount_percent: 10, original_price: 10000, final_price: 9000 });
  const mid = cleanSteamItem({ ...SPECIAL, id: 2, discount_percent: 50, original_price: 10000, final_price: 5000 });
  const same = cleanSteamItem({ ...SPECIAL, id: 3, discount_percent: 90, original_price: 20000, final_price: 2000 });
  const merged = mergeSteamDeals([[cheap!, mid!], [duplicate!, same!]]);
  assert.deepEqual(merged.map((item) => item.appid), [1, 3, 2]);
  assert.equal(merged[0].discount, 90);
  assert.equal(merged[0].final, 10);
});

test('fetchSteamDeals reads every shelf and ignores non-discounted rows', async () => {
  const payload = {
    specials: { items: [SPECIAL] },
    6: { items: [{ id: 794800, name: 'Clue/Cluedo', discount_percent: 75, original_price: 6600, final_price: 1650, header_image: 'https://x/header.jpg' }] },
    new_releases: { items: [{ ...SPECIAL, id: 999, discount_percent: 0, final_price: 5000, original_price: 5000 }] },
    genres: { items: [] },
    status: {},
  };
  const result = await withFetch(payload, () => fetchSteamDeals());
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items.map((item) => item.appid), [1426210, 794800]);
  assert.equal(result.sourceUpdatedAt, null);
});

test('fetchSteamDeals surfaces an upstream failure', async () => {
  await withFetch({}, async () => {
    await assert.rejects(() => fetchSteamDeals());
  }, 500);
});

test('runSteamDeals writes misc/steam-deals.json', async () => {
  const store = bucket();
  const env = { CONTENT_BUCKET: store } as unknown as Env;
  const payload = { specials: { items: [SPECIAL] } };
  const result = await withFetch(payload, () => runSteamDeals(env));
  assert.equal(result.ok, 1);
  assert.equal(result.failed, 0);
  const file = store.store.get('misc/steam-deals.json') as { items: unknown[]; updatedAt: string; sourceUpdatedAt: null };
  assert.equal(file.items.length, 1);
  assert.equal(file.sourceUpdatedAt, null);
  assert.ok(file.updatedAt);
});

test('runSteamDeals keeps the last good file when the board is empty', async () => {
  const store = bucket();
  const env = { CONTENT_BUCKET: store } as unknown as Env;
  const result = await withFetch({ specials: { items: [] } }, () => runSteamDeals(env));
  assert.equal(result.skipped, true);
  assert.equal(store.store.size, 0);
});

test('runSteamDeals reports the upstream status on failure', async () => {
  const store = bucket();
  const env = { CONTENT_BUCKET: store } as unknown as Env;
  const result = await withFetch({}, () => runSteamDeals(env), 502);
  assert.equal(result.failed, 1);
  assert.match(String(result.error), /502/);
});
