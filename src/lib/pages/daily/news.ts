import type { DailyNews } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node } from '../../shared/dom';
import { beijingToday } from '../../shared/format';

const CALENDAR_MONTHS_BACK = 12;
export async function dailyNews() {
  const root = document.querySelector<HTMLElement>('[data-daily]'); if (!root) return;
  const grid = root.querySelector<HTMLElement>('[data-cal-grid]');
  const title = root.querySelector<HTMLElement>('[data-cal-title]');
  const frame = root.querySelector<HTMLElement>('[data-daily-frame]');
  const label = root.querySelector<HTMLElement>('[data-daily-label]');
  const linkEl = root.querySelector<HTMLAnchorElement>('[data-daily-link]');
  const prev = root.querySelector<HTMLButtonElement>('[data-cal-prev]');
  const next = root.querySelector<HTMLButtonElement>('[data-cal-next]');
  const strip = root.querySelector<HTMLElement>('[data-cal-strip]');
  const toggle = root.querySelector<HTMLButtonElement>('[data-cal-toggle]');
  const calendar = root.querySelector<HTMLElement>('.daily-calendar');
  if (!grid || !title) return;
  toggle?.addEventListener('click', () => {
    const open = !calendar?.classList.toggle('is-collapsed');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? '收起月历' : '展开月历';
  });
  let available = new Set<string>();
  let latest = '';
  try {
    const data = await fetchOptional<DailyNews>('daily-news');
    available = new Set(data?.dates ?? []);
    latest = data?.dates?.[0] ?? '';
  } catch { /* 归档尚未开始，按空集合渲染 */ }
  const today = beijingToday();
  const [cy, cm] = today.split('-').map(Number);
  const currentIndex = cy * 12 + (cm - 1);
  const minIndex = currentIndex - CALENDAR_MONTHS_BACK;
  let vy = cy;
  let vm = cm;
  let selected = '';
  const pad = (value: number) => String(value).padStart(2, '0');
  const monthIndex = (year: number, month: number) => year * 12 + (month - 1);
  const show = (value: string) => {
    selected = value;
    [vy, vm] = value.split('-').map(Number);
    if (frame) {
      const image = node('img', '', 'daily-image') as HTMLImageElement;
      image.src = `/daily-image/${value}`; image.alt = `${value} 每日一图`; image.loading = 'lazy';
      frame.replaceChildren(image);
    }
    if (label) label.textContent = `${value} 每日一图`;
    if (linkEl) { linkEl.href = `/daily-image/${value}`; linkEl.removeAttribute('hidden'); }
    render();
  };
  const render = () => {
    title.textContent = `${vy} 年 ${vm} 月`;
    if (prev) prev.disabled = monthIndex(vy, vm) <= minIndex;
    if (next) next.disabled = monthIndex(vy, vm) >= currentIndex;
    const first = new Date(Date.UTC(vy, vm - 1, 1));
    const offset = (first.getUTCDay() + 6) % 7;
    const days = new Date(Date.UTC(vy, vm, 0)).getUTCDate();
    const cells: Node[] = [];
    for (let index = 0; index < offset; index++) cells.push(node('span', '', 'cal-blank'));
    for (let day = 1; day <= days; day++) {
      const value = `${vy}-${pad(vm)}-${pad(day)}`;
      const button = node('button', String(day), 'cal-day');
      button.type = 'button';
      if (value === selected) button.classList.add('is-selected');
      if (value > today) button.disabled = true;
      else if (available.has(value)) { button.classList.add('has'); button.setAttribute('aria-label', `${value} 有每日一图`); button.addEventListener('click', () => show(value)); }
      else button.disabled = true;
      cells.push(button);
    }
    grid.replaceChildren(...cells);
    renderStrip();
  };
  const STRIP_DAYS = 7;
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  // Compact last-7-days picker used on narrow screens in place of the month grid.
  const renderStrip = () => {
    if (!strip) return;
    const [ty, tm, td] = today.split('-').map(Number);
    const base = Date.UTC(ty, tm - 1, td);
    const buttons: Node[] = [];
    for (let back = STRIP_DAYS - 1; back >= 0; back--) {
      const date = new Date(base - back * 86400000);
      const value = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
      const button = node('button', '', 'strip-day') as HTMLButtonElement;
      button.type = 'button';
      button.append(node('span', back === 0 ? '今天' : `周${WEEK[date.getUTCDay()]}`, 'strip-week'), node('span', String(date.getUTCDate()), 'strip-num'));
      if (value === selected) button.classList.add('is-selected');
      if (available.has(value)) { button.classList.add('has'); button.setAttribute('aria-label', `${value} 有每日一图`); button.addEventListener('click', () => show(value)); }
      else button.disabled = true;
      buttons.push(button);
    }
    strip.replaceChildren(...buttons);
  };
  const shift = (delta: number) => {
    const index = monthIndex(vy, vm) + delta;
    if (index < minIndex || index > currentIndex) return;
    vy = Math.floor(index / 12); vm = (index % 12) + 1;
    render();
  };
  prev?.addEventListener('click', () => shift(-1));
  next?.addEventListener('click', () => shift(1));
  const initial = available.has(today) ? today : latest;
  if (initial) show(initial);
  else render();
}