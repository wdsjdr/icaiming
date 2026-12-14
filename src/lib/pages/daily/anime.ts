import type { AnimeSchedule, AnimeScheduleItem, AnimeSeason, AnimeSeasonItem } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node, link, empty, recover } from '../../shared/dom';
import { formatTime } from '../../shared/format';
import { adultVisible, onAdultChange } from './adult';

const BEIJING_MS = 8 * 3600 * 1000;
const DAY_MS = 86400000;
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const SEASONS: Record<string, string> = { WINTER: '冬季', SPRING: '春季', SUMMER: '夏季', FALL: '秋季' };
const SEASON_LIMIT = 18;

type Titled = { titleCn?: string; titleNative: string; titleRomaji: string; bgmId?: number; siteUrl: string; cover: string; color?: string; adult?: boolean };

// 成人向条目默认不渲染，只在用户确认开启后进入列表；封面另有模糊处理。
const allowed = (item: { adult?: boolean }) => adultVisible() || !item.adult;

function animeTitle(item: Titled) { return item.titleCn || item.titleNative || item.titleRomaji; }
function animeSubtitle(item: Titled) {
  const main = animeTitle(item);
  return [item.titleNative, item.titleRomaji].find((value) => value && value !== main) ?? '';
}
// Bangumi pages carry the Chinese community info, so they win over AniList when a match exists.
function animeHref(item: Titled) { return item.bgmId ? `https://bgm.tv/subject/${item.bgmId}` : item.siteUrl; }

function coverBox(item: Titled, className: string, adult = false) {
  const box = node('span', '', className);
  if (item.color) box.style.backgroundColor = item.color;
  if (item.cover) {
    const image = node('img', '', '') as HTMLImageElement;
    image.src = item.cover; image.alt = ''; image.loading = 'lazy'; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.remove());
    box.append(image);
  }
  if (adult) box.append(node('span', 'R18', 'adult-badge'));
  return box;
}

function beijingParts(ms: number) {
  const date = new Date(ms + BEIJING_MS);
  return { weekday: (date.getUTCDay() + 6) % 7, hours: date.getUTCHours(), minutes: date.getUTCMinutes() };
}
const pad = (value: number) => String(value).padStart(2, '0');
const beijingMonthDay = (ms: number) => { const date = new Date(ms + BEIJING_MS); return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`; };

function countdown(airingMs: number, now: number) {
  const diff = airingMs - now;
  if (diff <= 0) return '已更新';
  const minutes = Math.ceil(diff / 60000);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分后` : `${hours} 小时后`;
  return `${Math.floor(hours / 24)} 天后`;
}

export async function animeSchedule() {
  const root = document.querySelector<HTMLElement>('[data-anime-schedule]'); if (!root) return;
  const meta = document.querySelector<HTMLElement>('[data-anime-meta]');
  try {
    const data = await fetchOptional<AnimeSchedule>('anime-schedule');
    if (!data || !data.items.length) { root.replaceChildren(empty('本周放送表尚未同步，稍后再来看看。')); return; }
    const weekStart = Date.parse(data.weekStart);
    const weekEnd = Date.parse(data.weekEnd);
    const days: AnimeScheduleItem[][] = WEEKDAYS.map(() => []);
    // The file carries a day of next-week rows for the Monday rollover; show only the named week.
    for (const item of [...data.items].sort((a, b) => a.airingAt - b.airingAt)) {
      const airing = item.airingAt * 1000;
      if (airing < weekStart || airing >= weekEnd) continue;
      days[beijingParts(airing).weekday].push(item);
    }
    // The file is refreshed once a day; early Monday it can still describe last week.
    const stale = Date.now() >= weekEnd;
    if (meta) meta.textContent = [stale ? '上周放送表 · 等待更新' : '北京时间', data.updatedAt ? `更新于 ${formatTime(data.updatedAt)}` : ''].filter(Boolean).join(' · ');
    const todayIndex = stale ? -1 : beijingParts(Date.now()).weekday;
    let active = Math.max(0, todayIndex);

    const tabs = node('div', '', 'week-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', '按星期查看放送');
    const list = node('div', '', 'air-list'); list.setAttribute('role', 'tabpanel'); list.id = 'anime-day-panel';
    const buttons = WEEKDAYS.map((label, index) => {
      const button = node('button', '', 'week-tab') as HTMLButtonElement;
      button.type = 'button'; button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', list.id);
      const date = new Date(weekStart + index * DAY_MS + BEIJING_MS);
      button.append(node('span', `周${label}`, 'week-tab-day'), node('span', `${date.getUTCMonth() + 1}/${date.getUTCDate()}`, 'week-tab-date'), node('span', String(days[index].length), 'week-tab-count'));
      if (index === todayIndex) { button.classList.add('is-today'); button.title = '今天'; }
      button.addEventListener('click', () => { active = index; render(); });
      button.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        active = (active + (event.key === 'ArrowRight' ? 1 : 6)) % 7; render(); buttons[active].focus();
      });
      return button;
    });
    tabs.append(...buttons);

    // Wide screens get a Mon–Sun timetable; narrow screens fall back to the day tabs above.
    const board = node('div', '', 'week-board'); board.setAttribute('aria-label', '本周放送时间表');
    const columns = WEEKDAYS.map((label, index) => {
      const column = node('section', '', 'board-day');
      if (index === todayIndex) column.classList.add('is-today');
      const date = new Date(weekStart + index * DAY_MS + BEIJING_MS);
      const head = node('header', '', 'board-head');
      head.append(node('span', `周${label}`, 'board-weekday'), node('span', `${date.getUTCMonth() + 1}/${date.getUTCDate()}${index === todayIndex ? ' · 今天' : ''}`, 'board-date'));
      const body = node('div', '', 'board-list');
      column.append(head, body);
      board.append(column);
      return body;
    });
    const card = (item: AnimeScheduleItem, now: number, isNext: boolean) => {
      const airingMs = item.airingAt * 1000;
      const { hours, minutes } = beijingParts(airingMs);
      const element = link(animeHref(item), '', 'board-card');
      if (item.adult) element.classList.add('is-adult');
      if (airingMs <= now) element.classList.add('is-aired');
      if (isNext) element.classList.add('is-next');
      element.title = [animeTitle(item), animeSubtitle(item), isNext ? `下一部 · ${countdown(airingMs, now)}` : ''].filter(Boolean).join('\n');
      const body = node('span', '', 'board-body');
      body.append(
        node('span', `${pad(hours)}:${pad(minutes)}`, 'board-time'),
        node('span', animeTitle(item), 'board-title'),
        node('span', item.totalEpisodes ? `EP ${item.episode} / ${item.totalEpisodes}` : `EP ${item.episode}`, 'board-ep'),
      );
      element.append(coverBox(item, 'board-cover', item.adult), body);
      return element;
    };

    const row = (item: AnimeScheduleItem, now: number, isNext: boolean) => {
      const airingMs = item.airingAt * 1000;
      const { hours, minutes } = beijingParts(airingMs);
      const element = link(animeHref(item), '', 'air-row');
      if (item.adult) element.classList.add('is-adult');
      if (airingMs <= now) element.classList.add('is-aired');
      if (isNext) element.classList.add('is-next');
      const body = node('span', '', 'air-body');
      body.append(node('span', animeTitle(item), 'air-title'));
      const sub = animeSubtitle(item); if (sub) body.append(node('span', sub, 'air-sub'));
      const info = node('span', '', 'air-meta');
      info.append(node('span', item.totalEpisodes ? `第 ${item.episode} 集 / 共 ${item.totalEpisodes}` : `第 ${item.episode} 集`), node('span', isNext ? `下一部 · ${countdown(airingMs, now)}` : countdown(airingMs, now), 'air-status'));
      body.append(info);
      element.append(node('span', `${pad(hours)}:${pad(minutes)}`, 'air-time'), coverBox(item, 'air-cover', item.adult), body);
      return element;
    };
    const render = () => {
      const now = Date.now();
      const shown = days.map((items) => items.filter(allowed));
      buttons.forEach((button, index) => {
        const on = index === active;
        button.setAttribute('aria-selected', String(on));
        button.tabIndex = on ? 0 : -1;
        const count = button.querySelector('.week-tab-count');
        if (count) count.textContent = String(shown[index].length);
      });
      const next = stale ? undefined : shown.flat().filter((item) => item.airingAt * 1000 > now).sort((a, b) => a.airingAt - b.airingAt)[0];
      const items = shown[active];
      columns.forEach((body, index) => body.replaceChildren(...(shown[index].length ? shown[index].map((item) => card(item, now, item === next)) : [node('span', '—', 'board-empty')])));
      list.setAttribute('aria-label', `周${WEEKDAYS[active]}放送`);
      list.replaceChildren(...(items.length ? items.map((item) => row(item, now, item === next)) : [empty(days[active].length ? `周${WEEKDAYS[active]}的更新均为成人向条目，开启「含成人内容」后可见。` : `周${WEEKDAYS[active]}没有追踪中的番剧更新。`)]));
    };
    root.replaceChildren(board, tabs, list); render();
    onAdultChange(render);
    // Countdowns are minute-grained; refresh only while the page is visible.
    window.setInterval(() => { if (document.visibilityState === 'visible') render(); }, 60000);
  } catch (error) { recover(root, animeSchedule, error); }
}

export async function animeSeason() {
  const root = document.querySelector<HTMLElement>('[data-anime-season]'); if (!root) return;
  const heading = document.querySelector<HTMLElement>('[data-season-title]');
  try {
    const data = await fetchOptional<AnimeSeason>('anime-season');
    if (!data || !data.items.length) { root.replaceChildren(empty('本季新番列表尚未同步。')); return; }
    if (heading) heading.textContent = `${data.year} 年${SEASONS[data.season] ?? data.season}新番`;
    // 公开镜像没有热度字段，改为按最近播出排序，评分缺失时不显示徽章。
    const order = (list: AnimeSeasonItem[]) => [...list].sort((a, b) => {
      const byNext = (a.nextAiring ?? Number.MAX_SAFE_INTEGER) - (b.nextAiring ?? Number.MAX_SAFE_INTEGER);
      return byNext || (b.popularity ?? 0) - (a.popularity ?? 0);
    });
    let expanded = false;
    const card = (item: AnimeSeasonItem, rank: number) => {
      const element = link(animeHref(item), '', 'season-card');
      if (item.adult) element.classList.add('is-adult');
      const cover = coverBox(item, 'season-cover', item.adult);
      cover.append(node('span', String(rank).padStart(2, '0'), 'season-rank'));
      if (item.score) cover.append(node('span', `★ ${(item.score / 10).toFixed(1)}`, 'season-score'));
      element.append(cover, node('span', animeTitle(item), 'season-title'));
      const facts = [
        item.genres.slice(0, 2).join(' / '),
        item.episodes ? `${item.episodes} 集` : '',
        item.nextAiring ? `${beijingMonthDay(item.nextAiring * 1000)} 更新` : '',
      ].filter(Boolean).join(' · ');
      if (facts) element.append(node('span', facts, 'season-meta'));
      return element;
    };
    const grid = node('div', '', 'season-grid');
    const more = node('button', '', 'season-more') as HTMLButtonElement; more.type = 'button';
    more.addEventListener('click', () => { expanded = !expanded; render(); if (!expanded) root.scrollIntoView({ block: 'nearest' }); });
    const render = () => {
      const items = order(data.items.filter(allowed));
      grid.classList.toggle('is-expanded', expanded);
      grid.replaceChildren(...items.map((item, index) => { const element = card(item, index + 1); if (index >= SEASON_LIMIT) element.classList.add('is-extra'); return element; }));
      more.hidden = items.length <= SEASON_LIMIT;
      more.textContent = expanded ? '收起' : `展开全部 ${items.length} 部`;
    };
    root.replaceChildren(grid, more); render();
    onAdultChange(render);
  } catch (error) { recover(root, animeSeason, error); }
}
