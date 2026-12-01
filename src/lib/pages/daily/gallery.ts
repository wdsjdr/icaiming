import type { AnimeImages, AnimeImageEntry } from '../../content';
import { fetchOptional } from '../../shared/fetch';

const AUTOPLAY_MS = 9000;

function shuffled<T>(values: T[], avoidFirst?: T) {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  if (copy.length > 1 && copy[0] === avoidFirst) [copy[0], copy[1]] = [copy[1], copy[0]];
  return copy;
}

/** 页首「每日一图」：从图库池里随机挑一张，可换一张或自动轮播。 */
export async function animeGallery() {
  const hero = document.querySelector<HTMLElement>('[data-daily-hero]'); if (!hero) return;
  const frame = hero.querySelector<HTMLAnchorElement>('[data-hero-frame]');
  const image = hero.querySelector<HTMLImageElement>('[data-hero-image]');
  const backdrop = hero.querySelector<HTMLElement>('[data-hero-backdrop]');
  const caption = hero.querySelector<HTMLElement>('[data-hero-caption]');
  const shuffle = hero.querySelector<HTMLButtonElement>('[data-hero-shuffle]');
  const play = hero.querySelector<HTMLButtonElement>('[data-hero-play]');
  if (!frame || !image || !backdrop || !caption || !shuffle || !play) return;

  let pool: AnimeImageEntry[] = [];
  try { pool = (await fetchOptional<AnimeImages>('anime-images'))?.images ?? []; }
  catch { pool = []; }
  if (!pool.length) {
    hero.classList.add('is-empty');
    caption.textContent = '图库还在积累中，每天会新增一张。';
    return;
  }

  // A shuffled bag shows every image once before any repeats.
  let bag: AnimeImageEntry[] = [];
  let current: AnimeImageEntry | undefined;
  let busy = false;
  const draw = () => { if (!bag.length) bag = shuffled(pool, current); return bag.shift()!; };
  const show = async (entry: AnimeImageEntry) => {
    busy = true;
    const url = `/anime-image/${entry.file}`;
    const loader = new Image(); loader.src = url;
    hero.classList.add('is-loading');
    try { await loader.decode(); } catch { /* 解码失败时仍交给 <img> 自己处理 */ }
    current = entry;
    if (entry.width && entry.height) {
      image.width = entry.width; image.height = entry.height;
      frame.style.setProperty('--art-ratio', `${entry.width} / ${entry.height}`);
    } else frame.style.removeProperty('--art-ratio');
    image.src = url;
    backdrop.style.backgroundImage = `url("${url}")`;
    frame.href = url;
    caption.textContent = `收录于 ${entry.addedAt.slice(0, 10)} · 图库 ${pool.length} 张，每日 +1`;
    hero.classList.remove('is-loading', 'is-empty');
    hero.classList.add('has-art');
    busy = false;
  };
  const step = () => { if (!busy) void show(draw()); };

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let autoplay = !reduced && pool.length > 1;
  let visible = true;
  let timer = 0;
  const schedule = () => {
    window.clearInterval(timer);
    if (autoplay && visible && document.visibilityState === 'visible') timer = window.setInterval(step, AUTOPLAY_MS);
  };
  const syncPlay = () => {
    play.textContent = autoplay ? '暂停轮播' : '自动轮播';
    play.setAttribute('aria-pressed', String(autoplay));
    play.hidden = pool.length < 2;
    shuffle.hidden = pool.length < 2;
  };
  play.addEventListener('click', () => { autoplay = !autoplay; syncPlay(); schedule(); });
  shuffle.addEventListener('click', () => { step(); schedule(); });
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; schedule(); }, { threshold: 0.3 }).observe(frame);
  document.addEventListener('visibilitychange', schedule);

  syncPlay();
  await show(draw());
  schedule();
}
