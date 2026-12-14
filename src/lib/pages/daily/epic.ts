import type { EpicFree } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node, link, empty, recover } from '../../shared/dom';

function remaining(endAt?: number) {
  if (!endAt) return '限时免费';
  const days = Math.ceil((endAt - Date.now()) / 86400000);
  return days > 0 ? `剩余 ${days} 天` : '即将结束';
}
export async function epicFree() {
  const target = document.querySelector('[data-epic-free]'); if (!target) return;
  try {
    const data = await fetchOptional<EpicFree>('epic-free');
    const count = document.querySelector('[data-epic-count]');
    if (count) count.textContent = data?.items.length ? String(data.items.length) : '';
    if (!data || !data.items.length) { target.replaceChildren(empty('本周免费游戏尚未更新。')); return; }
    target.replaceChildren(...data.items.map((item) => {
      const card = link(item.link, '', 'epic-card');
      if (item.cover) { const image = node('img', '', 'epic-cover'); image.src = item.cover; image.alt = `${item.title} 封面`; image.loading = 'lazy'; card.append(image); }
      const body = node('div', '', 'epic-body'); body.append(node('h3', item.title));
      const meta = node('div', '', 'epic-meta');
      if (item.originalPriceDesc) meta.append(node('span', item.originalPriceDesc, 'epic-price'));
      meta.append(node('span', remaining(item.freeEndAt), 'epic-timer'));
      body.append(meta);
      if (item.description) body.append(node('p', item.description, 'epic-desc'));
      card.append(body); return card;
    }));
  } catch (error) { recover(target, epicFree, error); }
}