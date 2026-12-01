import { jsonMeta, readExisting, uapi } from '../http';
import type { AaModelItem } from './aa';
import type { Env } from '../types';

export const CAPABILITIES_KEY = 'misc/ai-capabilities.json';
export const AA_MODELS_KEY = 'misc/aa-models.json';
export const TOP_LIMIT = 20;
// A slug the catalog did not know about is retried weekly, in case UAPI adds it later.
export const UNMATCHED_RETRY_DAYS = 7;
// Bump when the matcher changes shape (merge across variants, id-tail matching, prefix stripping):
// every cached entry is then treated as stale, so the next manual trigger re-matches everything.
export const MATCHER_VERSION = 2;

export interface CapabilityFields {
  capabilities?: string[];
  inputModalities?: string[];
  outputModalities?: string[];
}

export interface AaModelsFile {
  updatedAt?: string;
  source?: unknown;
  stats?: unknown;
  top20?: string[];
  items: (AaModelItem & CapabilityFields)[];
}

export interface CapabilityEntry {
  uapisId: string | null;
  capabilities: string[];
  inputModalities: string[];
  outputModalities: string[];
  checkedAt: string;
}

export interface CapabilitiesFile {
  updatedAt: string;
  /** Matcher generation; missing/older means the cached entries were produced by another matcher. */
  version?: number;
  top20Hash: string;
  entries: Record<string, CapabilityEntry>;
}

export interface UapisModel {
  id?: string;
  name?: string;
  provider?: string;
  type?: string;
  input_modalities?: unknown;
  output_modalities?: unknown;
  capabilities?: unknown;
}

/**
 * Hand-written AA slug → UAPI id pairs for the models the name match cannot resolve (rebrands,
 * codenames, providers that spell the family differently). Keep this list short and justified.
 */
export const MANUAL_OVERRIDES: Record<string, string> = {
  // e.g. 'gpt-5-6-terra': 'gpt-5.6-terra',
};

const EFFORT_TOKENS = new Set([
  'reasoning', 'non-reasoning', 'adaptive reasoning', 'thinking', 'thought',
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'max effort', 'default fallback', 'adaptive', 'extended thinking',
]);

const EFFORT_WORDS = /\b(non-reasoning|reasoning|thinking|thought|minimal|low|medium|high|xhigh|max|adaptive)\b/g;
const CREATOR_NOISE = /\b(ai|inc|llc|ltd|corp|corporation|company|research|technologies|labs|lab|team|group)\b/g;

/**
 * Lowercase, drop a short "<provider>: " prefix ("Google: Gemini 2.5 Pro"), drop effort/mode
 * suffixes, then normalise spaces, dots and colons to dashes.
 */
export function normalizeModelName(raw: string): string {
  let text = String(raw ?? '').toLowerCase();
  // Catalog display names are prefixed with the vendor ("Google: ", "OpenAI: "). The prefix is only
  // ever a few words, so a bounded run before the first colon is safe to strip.
  const unprefixed = text.replace(/^[^:]{1,40}:\s*/, '');
  if (unprefixed) text = unprefixed;
  text = text.replace(/\(([^()]*)\)/g, (whole, inner: string) => {
    const tokens = inner.split(/[,/+]/).map((token) => token.trim()).filter(Boolean);
    return tokens.length && tokens.every((token) => EFFORT_TOKENS.has(token)) ? ' ' : whole;
  });
  text = text.replace(EFFORT_WORDS, ' ');
  text = text.replace(/[\s._·:]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return text;
}

/** Provider/creator comparison key: letters and digits only, minus boilerplate company words. */
export function normalizeProvider(raw: string): string {
  return String(raw ?? '').toLowerCase().replace(CREATOR_NOISE, ' ').replace(/[^a-z0-9]+/g, '');
}

const cleanList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const text = String(entry ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
};

const FALLBACK_COST = Number.POSITIVE_INFINITY;

function better(a: AaModelItem, b: AaModelItem): boolean {
  const ai = a.intelligence ?? -1;
  const bi = b.intelligence ?? -1;
  if (ai !== bi) return ai > bi;
  return (a.costPerTask ?? FALLBACK_COST) < (b.costPerTask ?? FALLBACK_COST);
}

/** One row per model: the best configuration (reasoning variant when the board marks one). */
export function pickTop20(items: AaModelItem[], limit = TOP_LIMIT): AaModelItem[] {
  const marked = items.filter((item) => item.isBestConfig);
  const pool = marked.length ? marked : items;
  const groups = new Map<string, AaModelItem>();
  for (const item of pool) {
    const key = `${(item.creator ?? '').toLowerCase()}||${item.baseKey || item.baseName?.toLowerCase() || item.slug}`;
    const current = groups.get(key);
    if (!current || better(item, current)) groups.set(key, item);
  }
  return [...groups.values()]
    .sort((a, b) => {
      const diff = (b.intelligence ?? -1) - (a.intelligence ?? -1);
      if (diff) return diff;
      const ac = a.costPerTask ?? FALLBACK_COST;
      const bc = b.costPerTask ?? FALLBACK_COST;
      if (ac !== bc) return ac < bc ? -1 : 1;
      return a.slug.localeCompare(b.slug);
    })
    .slice(0, Math.max(1, limit));
}

/** Stable fingerprint of the ordered leaderboard so an unchanged top 20 never pays for the catalog. */
export async function hashSlugs(slugs: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(slugs.join('\n')));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isEntryStale(entry: CapabilityEntry | undefined, now: number, days = UNMATCHED_RETRY_DAYS): boolean {
  if (!entry) return true;
  if (entry.uapisId !== null) return false;
  const checkedAt = Date.parse(entry.checkedAt);
  if (!Number.isFinite(checkedAt)) return true;
  return now - checkedAt >= days * 86400000;
}

function providersMatch(creator: string, provider: string): boolean {
  if (!creator || !provider) return false;
  if (creator === provider) return true;
  const [long, short] = creator.length >= provider.length ? [creator, provider] : [provider, creator];
  return short.length >= 3 && long.includes(short);
}

export interface ModelIdentity { creator?: string; baseName?: string; name?: string }

/** Merged capabilities of every catalog row that describes one AA model. `id` mirrors `uapisId`. */
export interface MatchedModel {
  id: string;
  uapisId: string;
  capabilities: string[];
  inputModalities: string[];
  outputModalities: string[];
}

// Catalog rows that are not chat/completions of a language model (speech, image, embedding, …) must
// never contribute their modalities to a leaderboard row. Unknown/blank types are treated as chat.
const CHAT_TYPES = new Set(['language', 'multimodal', 'chat']);

function isChatRow(model: UapisModel): boolean {
  const type = String(model.type ?? '').trim().toLowerCase();
  return !type || CHAT_TYPES.has(type);
}

/** `google/gemini-2.5-pro` → `gemini-2.5-pro`; the tail is what matches an AA display name. */
function idTail(id: string): string {
  const parts = String(id ?? '').split('/');
  return parts[parts.length - 1] ?? '';
}

function mergeRow(into: Omit<MatchedModel, 'id' | 'uapisId'>, model: UapisModel): void {
  for (const value of cleanList(model.capabilities)) if (!into.capabilities.includes(value)) into.capabilities.push(value);
  for (const value of cleanList(model.input_modalities)) if (!into.inputModalities.includes(value)) into.inputModalities.push(value);
  for (const value of cleanList(model.output_modalities)) if (!into.outputModalities.includes(value)) into.outputModalities.push(value);
}

/**
 * Match an AA row against the UAPI catalog: manual override first, then creator + normalised name
 * (either the display name or the id tail, so `google/gemini-2.5-pro` matches "Gemini 2.5 Pro").
 * Every matching row is merged into one result so variant rows (base/preview/deepmind) contribute
 * their own capabilities; `uapisId` is the most representative row.
 */
export function matchUapisModel(
  slug: string,
  identity: ModelIdentity,
  catalog: UapisModel[],
  overrides: Record<string, string> = MANUAL_OVERRIDES,
): MatchedModel | null {
  const usable = catalog.filter((model) => typeof model.id === 'string' && model.id.trim());
  const override = overrides[slug];
  if (override) {
    const forced = usable.find((model) => model.id === override);
    if (!forced) return null;
    const merged = { capabilities: [] as string[], inputModalities: [] as string[], outputModalities: [] as string[] };
    mergeRow(merged, forced);
    const id = String(forced.id);
    return { id, uapisId: id, ...merged };
  }
  const creator = normalizeProvider(identity.creator ?? '');
  const base = normalizeModelName(identity.baseName ?? '');
  const name = normalizeModelName(identity.name ?? '');
  const targets = new Set([base, name].filter(Boolean));
  if (!targets.size) return null;
  const rows: UapisModel[] = [];
  for (const model of usable) {
    if (!isChatRow(model)) continue;
    if (!providersMatch(creator, normalizeProvider(model.provider ?? ''))) continue;
    const rowName = normalizeModelName(model.name ?? '');
    const rowTail = normalizeModelName(idTail(model.id ?? ''));
    if ((rowName && targets.has(rowName)) || (rowTail && targets.has(rowTail))) rows.push(model);
  }
  if (!rows.length) return null;
  const rank = (model: UapisModel): number => {
    const rowName = normalizeModelName(model.name ?? '');
    if (base && rowName === base) return 0;
    if (name && rowName === name) return 1;
    return 2;
  };
  const best = [...rows].sort((a, b) => {
    const byName = rank(a) - rank(b);
    if (byName) return byName;
    // Shortest id wins: base models beat -batch/-preview/-search variants.
    const lengthDiff = String(a.id).length - String(b.id).length;
    if (lengthDiff) return lengthDiff;
    return String(a.id).localeCompare(String(b.id));
  })[0];
  const merged = { capabilities: [] as string[], inputModalities: [] as string[], outputModalities: [] as string[] };
  for (const row of rows) mergeRow(merged, row);
  const id = String(best.id);
  return { id, uapisId: id, ...merged };
}

export async function fetchUapisCatalog(env: Env): Promise<UapisModel[]> {
  const body = await uapi<{ data?: UapisModel[] }>(env, '/ai/models?limit=0', 20000);
  return Array.isArray(body?.data) ? body.data : [];
}

/** Copy the cached capabilities onto every leaderboard row that has an entry and record the ordered top 20. */
export function applyCapabilities(file: AaModelsFile, slugs: string[], entries: Record<string, CapabilityEntry>): AaModelsFile {
  const items = file.items.map((item) => {
    const entry = entries[item.slug];
    if (!entry) return item;
    const next: AaModelItem & CapabilityFields = { ...item };
    delete next.capabilities;
    delete next.inputModalities;
    delete next.outputModalities;
    if (entry.capabilities.length) next.capabilities = [...entry.capabilities];
    if (entry.inputModalities.length) next.inputModalities = [...entry.inputModalities];
    if (entry.outputModalities.length) next.outputModalities = [...entry.outputModalities];
    return next;
  });
  return { ...file, top20: [...slugs], items };
}

export interface CapabilitiesSync {
  top20: string[];
  fetched: boolean;
  failed: number;
}

/**
 * Keep `misc/ai-capabilities.json` and every row of `misc/aa-models.json` in step. The UAPI catalog
 * costs credits, so it is fetched once per run and only when some slug has no fresh entry (new
 * leaderboard row, matcher version bump) or an unresolved slug is due for a retry.
 */
export async function syncCapabilities(env: Env, file: AaModelsFile, now = new Date()): Promise<CapabilitiesSync> {
  const top = pickTop20(file.items);
  const slugs = top.map((item) => item.slug);
  const hash = await hashSlugs(slugs);
  const cached = await readExisting<CapabilitiesFile>(env, CAPABILITIES_KEY);
  const versionStale = (cached?.version ?? 1) !== MATCHER_VERSION;
  const previous = versionStale ? {} : (cached?.entries ?? {});
  const changed = cached?.top20Hash !== hash;

  // Capabilities are matched for the whole board, not just the top 20: cheap models still show tags.
  const identities = new Map<string, AaModelItem>();
  for (const item of file.items) {
    if (item.slug && !identities.has(item.slug)) identities.set(item.slug, item);
  }
  const entries: Record<string, CapabilityEntry> = {};
  const due: string[] = [];
  for (const [slug, entry] of Object.entries(previous)) {
    // Cached rows whose model left the board are dropped; the rest are kept and applied.
    if (!identities.has(slug)) continue;
    entries[slug] = entry;
  }
  for (const slug of identities.keys()) {
    if (isEntryStale(previous[slug], now.getTime())) due.push(slug);
  }

  let fetched = false;
  let failed = 0;
  if (due.length) {
    try {
      const catalog = await fetchUapisCatalog(env);
      fetched = true;
      const checkedAt = now.toISOString();
      for (const slug of due) {
        const item = identities.get(slug);
        if (!item) continue;
        const match = matchUapisModel(slug, item, catalog);
        entries[slug] = {
          uapisId: match?.uapisId ?? null,
          capabilities: match ? [...match.capabilities] : [],
          inputModalities: match ? [...match.inputModalities] : [],
          outputModalities: match ? [...match.outputModalities] : [],
          checkedAt,
        };
      }
    } catch (error) {
      failed++;
      console.error('[ai-capabilities]', error);
    }
  }

  // Rewrite the cache when it actually moved, but never record a version bump over a failed fetch.
  if ((fetched || due.length === 0) && (fetched || changed || versionStale)) {
    const cache: CapabilitiesFile = { updatedAt: now.toISOString(), version: MATCHER_VERSION, top20Hash: hash, entries };
    await env.CONTENT_BUCKET.put(CAPABILITIES_KEY, JSON.stringify(cache, null, 2), { httpMetadata: jsonMeta });
  }

  const merged = applyCapabilities(file, slugs, entries);
  await env.CONTENT_BUCKET.put(AA_MODELS_KEY, JSON.stringify(merged, null, 2), { httpMetadata: jsonMeta });
  return { top20: slugs, fetched, failed };
}