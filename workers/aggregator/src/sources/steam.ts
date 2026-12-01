import type { Env } from '../types';

// The Steam store API is the only usable source from Cloudflare: CheapShark blocks Workers outright,
// IsThereAnyDeal needs a key, and AniList-style blocks taught us not to scrape. Two consequences vs the
// original private-API version: no historical low and no review percentage, so those fields stay empty.

const USER_AGENT = 'ic-aiming-aggregator/1.0 (+https://github.com/wdsjdr/icaiming)';

export interface SteamDeal {
  appid: number; nameEn: string; nameZh: string; url: string;
  capsule: string; header: string; original: number; final: number;
  discount: number; reviewText: string; reviewPercent: number | null;
  reviewCount: number; rating: number | null; isLow: boolean; isNewLow: boolean;
  lowPrice: number | null; endsAt: string | null;
}

const number = (value: unknown) => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const text = (value: unknown) => (value == null ? '' : String(value).trim());
// Prices arrive in 分 (cents); the site works in 元.
const yuan = (cents: number) => Math.round(cents) / 100;

// featuredcategories mixes discounted boards with full-price shelves (new releases, top sellers),
// so anything that is not actually cheaper than list price is dropped here.
export function cleanSteamItem(raw: unknown): SteamDeal | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const appid = number(row.id);
  if (appid === null || !Number.isInteger(appid) || appid <= 0) return null;
  const name = text(row.name);
  if (!name) return null;
  const originalCents = number(row.original_price);
  const finalCents = number(row.final_price);
  if (originalCents === null || finalCents === null) return null;
  if (originalCents <= 0 || finalCents < 0 || finalCents >= originalCents) return null;
  const header = text(row.header_image);
  const capsule = text(row.large_capsule_image) || header;
  const endSeconds = number(row.discount_expiration);
  const fallbackDiscount = Math.round((1 - finalCents / originalCents) * 100);
  return {
    appid,
    nameEn: '',
    nameZh: name,
    url: `https://store.steampowered.com/app/${appid}`,
    capsule,
    header: header || capsule,
    original: yuan(originalCents),
    final: yuan(finalCents),
    discount: Math.min(100, Math.max(1, Math.round(number(row.discount_percent) ?? fallbackDiscount))),
    reviewText: '',
    reviewPercent: null,
    reviewCount: 0,
    rating: null,
    isLow: false,
    isNewLow: false,
    lowPrice: null,
    endsAt: endSeconds !== null && endSeconds > 0 ? new Date(endSeconds * 1000).toISOString() : null,
  };
}

// Dedupe by appid (the same game can sit in several shelves), then show the steepest discounts first.
export function mergeSteamDeals(lists: SteamDeal[][]): SteamDeal[] {
  const merged = new Map<number, SteamDeal>();
  for (const list of lists) {
    for (const item of list) if (!merged.has(item.appid)) merged.set(item.appid, item);
  }
  return [...merged.values()]
    .sort((a, b) => b.discount - a.discount || a.final - b.final)
    .slice(0, 200);
}

export async function fetchSteamDeals(_env?: Env): Promise<{ items: SteamDeal[]; sourceUpdatedAt: string | null }> {
  const response = await fetch('https://store.steampowered.com/api/featuredcategories?cc=cn&l=schinese', {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Steam 商店接口返回 ${response.status}`);
  const data = (await response.json()) as Record<string, unknown>;
  const lists: SteamDeal[][] = [];
  for (const shelf of Object.values(data)) {
    if (typeof shelf !== 'object' || shelf === null) continue;
    const items = (shelf as { items?: unknown }).items;
    if (!Array.isArray(items)) continue;
    lists.push(items.map(cleanSteamItem).filter((item): item is SteamDeal => item !== null));
  }
  return { items: mergeSteamDeals(lists), sourceUpdatedAt: null };
}
