import type { Rankings } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node, link, tags, empty, recover } from '../../shared/dom';
import { formatTime } from '../../shared/format';

function rankingRow(item: Rankings['items'][number]) {
  const row = node('li', '', 'ranking-row');
  row.append(node('span', String(item.rank).padStart(2, '0'), 'ranking-rank'));
  const main = node('div', '', 'ranking-main');
  const title = item.url ? link(item.url, '', 'ranking-name') : node('span', '', 'ranking-name');
  title.append(node('strong', item.name));
  if (item.vendor) title.append(node('span', item.vendor, 'ranking-vendor'));
  main.append(title); if (item.tags.length) main.append(tags(item.tags));
  row.append(main);
  const score = node('div', '', 'ranking-score');
  const bar = node('span', '', 'ranking-bar'); bar.style.width = `${Math.round(item.score * 100)}%`;
  const stars = typeof item.raw === 'number' && item.raw > 0 ? `+${item.raw.toLocaleString('en-US')}` : '—';
  const value = node('span', stars, 'ranking-value');
  if (typeof item.raw === 'number' && item.raw > 0) value.title = 'GitHub Trending 今日新增 star 数';
  score.append(bar, value);
  row.append(score); return row;
}
const RANKING_PREVIEW = 10;
export async function rankings() {
  const target = document.querySelector('[data-rankings]'); if (!target) return;
  const stamp = document.querySelector('[data-rankings-updated]');
  try {
    const data = await fetchOptional<Rankings>('rankings');
    if (stamp) stamp.textContent = data?.updatedAt ? `来源 GitHub · 更新于 ${formatTime(data.updatedAt)}` : '尚未更新';
    if (!data || !data.items.length) { target.replaceChildren(empty('榜单数据尚未更新，等待下一次抓取。')); return; }
    let expanded = false;
    const render = () => {
      const visible = expanded ? data.items : data.items.slice(0, RANKING_PREVIEW);
      const list = node('ol', '', 'ranking-list'); list.append(...visible.map(rankingRow));
      const head = node('div', '', 'ranking-head');
      head.append(node('span', '排名'), node('span', '项目'), node('span', '今日新增 Stars'));
      target.replaceChildren(head, list);
      if (data.items.length > RANKING_PREVIEW) {
        const toggle = node('button', expanded ? '收起 ▴' : `展开全部 ${data.items.length} 条 ▾`, 'ranking-more');
        toggle.addEventListener('click', () => { expanded = !expanded; render(); });
        target.append(toggle);
      }
    };
    render();
  } catch (error) { recover(target, rankings, error); }
}