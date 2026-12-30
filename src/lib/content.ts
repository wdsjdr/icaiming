import { parse } from 'yaml';
import { z } from 'zod';

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const parsed = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === v;
}, '日期无效');
const webLink = z.string().url().refine((v) => ['http:', 'https:'].includes(new URL(v).protocol), '链接须为 HTTP(S) 地址');
const link = z.union([webLink, z.string().regex(/^\/(?!\/)[^\\\s]*$/)]);
export const postSchema = z.object({
  title: z.string().min(1), description: z.string().min(1), date,
  tags: z.array(z.string().min(1)).default([]), draft: z.boolean().default(false),
});
export type Post = z.infer<typeof postSchema> & { slug: string; readingMinutes: number };
export const profileSchema = z.object({
  name: z.string(), tagline: z.string(), bio: z.string(), email: z.string().email(),
  socials: z.array(z.object({ id: z.enum(['github', 'bilibili', 'douyin', 'heybox']), label: z.string(), url: webLink })),
});
export const homeSchema = z.object({ eyebrow: z.string(), introduction: z.string(), status: z.string() });
export const projectsSchema = z.object({ items: z.array(z.object({
  title: z.string(), description: z.string(), status: z.string(), url: link, tags: z.array(z.string()),
})) });
export const resourcesSchema = z.object({ items: z.array(z.object({
  title: z.string(), description: z.string(), category: z.string(), url: webLink, tags: z.array(z.string()),
})) });
const downloadPath = z.string().regex(/^(?:assets|downloads)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, '下载文件路径不合法');
export const downloadsSchema = z.object({ items: z.array(z.object({
  title: z.string().min(1), description: z.string().min(1), category: z.string().min(1),
  file: downloadPath.optional(), url: webLink.optional(),
  size: z.string().optional(), updated: date.optional(), tags: z.array(z.string()).default([]),
}).superRefine((item, ctx) => {
  // Exactly one target: a file hosted on this site, or an external download link.
  if (Boolean(item.file) === Boolean(item.url)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['file'], message: '需恰好填写本地文件（assets/ 或 downloads/）或外部链接其中之一' });
  }
})) });
export const rankingsSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  weights: z.record(z.number()).default({}),
  items: z.array(z.object({
    rank: z.number().int().positive(), name: z.string().min(1), vendor: z.string().optional(),
    score: z.number().min(0).max(1), raw: z.number().optional(),
    sources: z.record(z.number().min(0).max(1)).default({}), url: webLink.optional(),
    tags: z.array(z.string()).default([]),
  })),
});
export const hotboardIndexSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  platforms: z.array(z.object({
    type: z.string().min(1), label: z.string().min(1),
    updateAt: z.string().nullable().default(null), count: z.number().int().nonnegative().default(0),
  })).default([]),
});
export const hotboardSchema = z.object({
  type: z.string().min(1),
  updateAt: z.string().nullable().default(null),
  items: z.array(z.object({
    index: z.number().int().positive(), title: z.string().min(1), hotValue: z.string().default(''),
    url: webLink, cover: webLink.optional(),
  })).default([]),
});
export const epicFreeSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  items: z.array(z.object({
    id: z.string().min(1), title: z.string().min(1), cover: webLink.optional(),
    originalPrice: z.number().optional(), originalPriceDesc: z.string().default(''),
    description: z.string().default(''), seller: z.string().default(''), isFreeNow: z.boolean().default(true),
    freeStartAt: z.number().optional(), freeEndAt: z.number().optional(),
    freeStart: z.string().optional(), freeEnd: z.string().optional(), link: webLink,
  })).default([]),
});
export const steamDealSchema = z.object({
  appid: z.number().int(),
  nameEn: z.string().default(''), nameZh: z.string().default(''),
  url: webLink, capsule: z.string().default(''), header: z.string().default(''),
  original: z.number().min(0).default(0), final: z.number().min(0).default(0),
  discount: z.number().int().min(0).max(100).default(0),
  reviewText: z.string().default(''),
  reviewPercent: z.number().int().min(0).max(100).nullable().default(null),
  reviewCount: z.number().int().nonnegative().default(0),
  rating: z.number().nullable().default(null),
  isLow: z.boolean().default(false), isNewLow: z.boolean().default(false),
  lowPrice: z.number().min(0).nullable().default(null),
  endsAt: z.string().nullable().default(null),
});
export const steamDealsSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  sourceUpdatedAt: z.string().nullable().default(null),
  items: z.array(steamDealSchema).default([]),
});
export const sayingSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  items: z.array(z.string().min(1)).default([]),
});
export const answerbookSchema = z.object({ question: z.string(), answer: z.string().min(1) });
export const dailyNewsSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  dates: z.array(date).default([]),
});
const resumePointSchema = z.object({
  label: z.string().default(''),
  text: z.string().min(1),
});
const resumeEntrySchema = z.object({
  title: z.string(),
  organization: z.string(),
  period: z.string(),
  description: z.string().default(''),
  points: z.array(resumePointSchema).default([]),
});
const resumeLinkSchema = z.object({
  label: z.string(),
  value: z.string(),
  href: z.string().nullable().default(null),
});
const resumeSkillGroupSchema = z.object({
  title: z.string(),
  items: z.array(z.string().min(1)).default([]),
});
const resumeHonorSchema = z.object({
  period: z.string().default(''),
  title: z.string(),
  detail: z.string().default(''),
});
const resumeEvaluationSchema = z.object({
  title: z.string(),
  text: z.string().min(1),
});
export const resumeSchema = z.object({
  name: z.string(), title: z.string(), summary: z.string(),
  links: z.array(resumeLinkSchema).default([]),
  skills: z.array(z.string()).default([]),
  skillGroups: z.array(resumeSkillGroupSchema).default([]),
  experience: z.array(resumeEntrySchema).default([]),
  practice: z.array(resumeEntrySchema).default([]),
  education: z.array(resumeEntrySchema).default([]),
  honors: z.array(resumeHonorSchema).default([]),
  evaluation: z.array(resumeEvaluationSchema).default([]),
  pdf: z.string().regex(/^resume\/[a-zA-Z0-9_-]+\.pdf$/).nullable().default(null),
});
export type Profile = z.infer<typeof profileSchema>;
export type Home = z.infer<typeof homeSchema>;
export type Projects = z.infer<typeof projectsSchema>;
export type Resources = z.infer<typeof resourcesSchema>;
export type Downloads = z.infer<typeof downloadsSchema>;
export type Rankings = z.infer<typeof rankingsSchema>;
export type HotboardIndex = z.infer<typeof hotboardIndexSchema>;
export type Hotboard = z.infer<typeof hotboardSchema>;
export type EpicFree = z.infer<typeof epicFreeSchema>;
export type SteamDeal = z.infer<typeof steamDealSchema>;
export type SteamDeals = z.infer<typeof steamDealsSchema>;
export type Saying = z.infer<typeof sayingSchema>;
export type Answerbook = z.infer<typeof answerbookSchema>;
export type DailyNews = z.infer<typeof dailyNewsSchema>;
export type Resume = z.infer<typeof resumeSchema>;

export function parsePost(raw: string, slug: string) {
  if (!slugPattern.test(slug)) throw new Error(`不合法的文章 slug：${slug}`);
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) throw new Error(`${slug} 缺少 YAML frontmatter`);
  const meta = postSchema.parse(parse(match[1], { schema: 'core', maxAliasCount: 50 }));
  const body = raw.slice(match[0].length);
  if (!body.trim()) throw new Error(`${slug} 正文为空`);
  const readingMinutes = Math.max(1, Math.ceil(body.replace(/\s/g, '').length / 400));
  return { meta: { ...meta, slug, readingMinutes } satisfies Post, body };
}

// Post dates are calendar days in the site time zone (Asia/Shanghai, UTC+8), not UTC:
// a post dated today in China should go live at Beijing midnight rather than at UTC midnight.
const siteDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function siteDate(now: Date) {
  // Build the YYYY-MM-DD string from parts so the result never depends on locale output ordering.
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of siteDateFormatter.formatToParts(now)) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isPublished(post: Pick<Post, 'draft' | 'date'>, now = new Date()) {
  return !post.draft && post.date <= siteDate(now);
}
// Anime data written by the aggregator. Titles fall back across languages, so only the native and
// romaji spellings are guaranteed; covers may be remote CDN URLs or locally served image paths.
const animeColor = z.string().regex(/^#?[0-9a-fA-F]{6}$/, '颜色须为十六进制色值');
// Covers are either remote CDN URLs or locally served /anime-image paths; `link` cannot be reused
// here because its URL refinement throws on relative strings instead of falling through.
const animeCover = z.string().min(1).refine(
  (v) => /^https?:\/\//.test(v) || /^\/(?!\/)/.test(v),
  '封面须为 HTTP(S) 地址或站内路径',
);
const animeTitle = z.object({
  anilistId: z.number().int().positive(),
  bgmId: z.number().int().positive().optional(),
  titleCn: z.string().min(1).optional(),
  titleNative: z.string().min(1),
  titleRomaji: z.string().min(1),
  cover: animeCover,
  color: animeColor.optional(),
  siteUrl: webLink,
  // 成人向条目默认在前端隐藏，只在用户主动开启后显示，封面一律做模糊处理。
  adult: z.boolean().optional(),
});
export const animeScheduleItemSchema = animeTitle.extend({
  episode: z.number().int().nonnegative(),
  totalEpisodes: z.number().int().positive().optional(),
  airingAt: z.number().int().nonnegative(),
});
export const animeScheduleSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  weekStart: z.string().min(1),
  weekEnd: z.string().min(1),
  items: z.array(animeScheduleItemSchema).default([]),
});
export const animeSeasonItemSchema = animeTitle.extend({
  score: z.number().min(0).max(100).optional(),
  genres: z.array(z.string().min(1)).default([]),
  episodes: z.number().int().nonnegative().optional(),
  popularity: z.number().int().nonnegative().optional(),
  // 公开聚合源没有评分/热度，改用下一次播出时间排序与展示。
  nextAiring: z.number().int().nonnegative().optional(),
});
export const animeSeasonSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  season: z.string().min(1),
  year: z.number().int().min(1900).max(2200),
  items: z.array(animeSeasonItemSchema).default([]),
});
// Files are content-addressed by a 16-hex dhash and never rewritten, so the pool is append-only.
const animeImageHash = z.string().regex(/^[0-9a-f]{8,64}$/i, 'hash 须为十六进制');
const animeImageFile = z.string().regex(/^[0-9a-f]{16}\.(?:jpe?g|png|webp|gif|avif)$/, '图片文件名不合法');
export const animeImageEntrySchema = z.object({
  key: z.string().regex(/^misc\/anime-images\/[0-9a-f]{16}\.(?:jpe?g|png|webp|gif|avif)$/, '图片存储路径不合法'),
  file: animeImageFile,
  contentType: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hash: animeImageHash,
  addedAt: z.string().min(1),
});
export const animeImagesSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  images: z.array(animeImageEntrySchema).max(30, '图片池最多保留 30 张').default([]),
});
// Artificial Analysis payload. The top-20 order and the modality metadata are newer additions, so
// they stay optional; unknown future fields are preserved rather than stripped.
export const aaModelSchema = z.object({
  slug: z.string().min(1), name: z.string().min(1), baseName: z.string().default(''), baseKey: z.string().default(''),
  creator: z.string().nullable().default(null), effort: z.string().nullable().default(null), mode: z.string().nullable().default(null),
  fallback: z.boolean().default(false), isMax: z.boolean().default(false),
  isBestConfig: z.boolean().default(false), isEfficiencyFrontier: z.boolean().default(false),
  intelligence: z.number().nullable().default(null), costPerTask: z.number().nullable().default(null),
  priceInput: z.number().nullable().default(null), priceOutput: z.number().nullable().default(null),
  releaseDate: z.string().nullable().default(null), sourceUrl: webLink,
  capabilities: z.array(z.string().min(1)).optional(),
  inputModalities: z.array(z.string().min(1)).optional(),
  outputModalities: z.array(z.string().min(1)).optional(),
}).passthrough();
export const aaModelsSchema = z.object({
  updatedAt: z.string().nullable().default(null),
  source: z.object({ name: z.string().min(1), url: webLink, tier: z.string().default('') }).optional(),
  stats: z.object({
    models: z.number().int().nonnegative().default(0), baseModels: z.number().int().nonnegative().default(0),
    costModels: z.number().int().nonnegative().default(0),
    medianIntelligence: z.number().nullable().default(null), costMedianIntelligence: z.number().nullable().default(null),
  }).optional(),
  top20: z.array(z.string().min(1)).optional(),
  items: z.array(aaModelSchema).default([]),
}).passthrough();
export type AnimeScheduleItem = z.infer<typeof animeScheduleItemSchema>;
export type AnimeSchedule = z.infer<typeof animeScheduleSchema>;
export type AnimeSeasonItem = z.infer<typeof animeSeasonItemSchema>;
export type AnimeSeason = z.infer<typeof animeSeasonSchema>;
export type AnimeImageEntry = z.infer<typeof animeImageEntrySchema>;
export type AnimeImages = z.infer<typeof animeImagesSchema>;
export type AaModel = z.infer<typeof aaModelSchema>;
export type AaModels = z.infer<typeof aaModelsSchema>;

