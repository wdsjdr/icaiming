import type { SteamDeals } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node, link, empty, recover } from '../../shared/dom';
import { formatTime } from '../../shared/format';

function steamPrice(value: number) { return value === 0 ? '免费' : `¥${Number.isInteger(value) ? value : value.toFixed(2)}`; }

// Steam only hands out a discount end time; anything missing or past it is simply not shown.
function remaining(endsAt: string | null): string | null {
  if (!endsAt) return null;
  const end = Date.parse(endsAt);
  if (Number.isNaN(end)) return null;
  const hours = (end - Date.now()) / 3600000;
  if (hours <= 0) return '已结束';
  if (hours < 24) return `剩余 ${Math.max(1, Math.round(hours))} 小时`;
  return `剩余 ${Math.ceil(hours / 24)} 天`;
}

const STEAM_PAGE = 48;

export async function steamDeals() {
  const target = document.querySelector<HTMLElement>('[data-steam-deals]'); if (!target) return;
  const meta = document.querySelector<HTMLElement>('[data-steam-meta]');
  try {
    const data = await fetchOptional<SteamDeals>('steam-deals');
    const count = document.querySelector('[data-steam-count]');
    if (count) count.textContent = data?.items.length ? String(data.items.length) : '';
    if (meta) {
      const stamp = data?.sourceUpdatedAt || data?.updatedAt;
      meta.textContent = [data?.items.length ? `共 ${data.items.length} 款` : '', stamp ? `更新于 ${formatTime(stamp)}` : ''].filter(Boolean).join(' · ');
    }
    if (!data || !data.items.length) { target.replaceChildren(empty('暂时没有折扣数据，等下一次同步。')); return; }

    const query = node('input', '', 'deal-search') as HTMLInputElement;
    query.type = 'search'; query.placeholder = '搜索游戏名'; query.setAttribute('aria-label', '搜索游戏名');
    const sort = node('select', '', 'deal-sort') as HTMLSelectElement; sort.setAttribute('aria-label', '排序');
    for (const [value, label] of [['discount', '折扣优先'], ['price', '价格最低'], ['ending', '即将结束']] as const) {
      const option = node('option', label) as HTMLOptionElement; option.value = value; sort.append(option);
    }
    const toolbar = node('div', '', 'deal-toolbar'); toolbar.append(query, sort);
    const chips = node('div', '', 'deal-chips');
    const grid = node('div', '', 'deal-grid');
    const summary = node('p', '', 'deal-summary');
    const filters = [['all', '全部'], ['d50', '≥50%'], ['d70', '≥70%'], ['ending', '3 天内结束']] as const;
    let filter = 'all'; let q = ''; let page = 1;

    const endsSoon = (item: SteamDeals['items'][number]) => {
      const end = item.endsAt ? Date.parse(item.endsAt) : NaN;
      return !Number.isNaN(end) && end - Date.now() <= 3 * 86400000;
    };
    const match = (item: SteamDeals['items'][number]) => {
      if (filter === 'd50' && item.discount < 50) return false;
      if (filter === 'd70' && item.discount < 70) return false;
      if (filter === 'ending' && !endsSoon(item)) return false;
      return !q || `${item.nameZh} ${item.nameEn}`.toLocaleLowerCase().includes(q);
    };
    const card = (item: SteamDeals['items'][number]) => {
      const element = link(item.url, '', 'deal-card');
      const cover = item.header || item.capsule;
      if (cover) {
        const image = node('img', '', 'deal-cover'); image.src = cover; image.alt = ''; image.loading = 'lazy';
        image.addEventListener('error', () => { image.style.display = 'none'; }); element.append(image);
      }
      element.append(node('span', item.final === 0 ? '免费' : `-${item.discount}%`, 'deal-badge'), node('h3', item.nameZh || item.nameEn, 'deal-title'));
      const price = node('div', '', 'deal-price'); price.append(node('span', steamPrice(item.final), 'deal-final'));
      if (item.original > item.final) price.append(node('del', `¥${Number.isInteger(item.original) ? item.original : item.original.toFixed(2)}`, 'deal-del'));
      element.append(price);
      const tag = remaining(item.endsAt);
      if (tag) { const tags = node('div', '', 'deal-tags'); tags.append(node('span', tag, 'deal-tag')); element.append(tags); }
      return element;
    };
    const render = () => {
      const filtered = data.items.filter(match).sort((a, b) => {
        if (sort.value === 'price') return a.final - b.final || b.discount - a.discount;
        if (sort.value === 'ending') {
          const left = a.endsAt ? Date.parse(a.endsAt) : Number.POSITIVE_INFINITY;
          const right = b.endsAt ? Date.parse(b.endsAt) : Number.POSITIVE_INFINITY;
          return left - right || b.discount - a.discount;
        }
        return b.discount - a.discount || a.final - b.final;
      });
      const visible = filtered.slice(0, page * STEAM_PAGE);
      const shown: HTMLElement[] = visible.map(card);
      if (!shown.length) shown.push(empty('没有符合条件的折扣。'));
      grid.replaceChildren(...shown);
      if (filtered.length > visible.length) {
        const more = node('button', `加载更多 · 还有 ${filtered.length - visible.length} 款`, 'deal-more') as HTMLButtonElement;
        more.type = 'button'; more.addEventListener('click', () => { page += 1; render(); }); grid.append(more);
      }
      chips.replaceChildren(...filters.map(([value, label]) => {
        const chip = node('button', label, 'deal-chip') as HTMLButtonElement;
        chip.type = 'button'; chip.setAttribute('aria-pressed', String(value === filter));
        chip.addEventListener('click', () => { filter = value; page = 1; render(); }); return chip;
      }));
      summary.textContent = `共 ${filtered.length} 款`;
    };
    query.addEventListener('input', () => { q = query.value.trim().toLocaleLowerCase(); page = 1; render(); });
    sort.addEventListener('change', () => { page = 1; render(); });
    target.replaceChildren(toolbar, chips, grid, summary); render();
  } catch (error) { recover(target, steamDeals, error); }
}
