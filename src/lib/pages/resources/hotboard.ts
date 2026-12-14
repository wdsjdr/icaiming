import type { HotboardIndex, Hotboard } from '../../content';
import { fetchOptional } from '../../shared/fetch';
import { node, link, empty, recover } from '../../shared/dom';
import { formatTime } from '../../shared/format';

const HOTBOARD_PREVIEW = 10;
export async function hotboard() {
  const target = document.querySelector('[data-hotboard]'); if (!target) return;
  const tabs = document.querySelector('[data-hotboard-tabs]');
  const meta = document.querySelector('[data-hotboard-updated]');
  try {
    const index = await fetchOptional<HotboardIndex>('hotboard');
    if (!index || !index.platforms.length) { target.replaceChildren(empty('热榜数据尚未更新，等待下一次抓取。')); return; }
    const cache = new Map<string, Hotboard>();
    let selected = index.platforms[0].type;
    let expanded = false;
    const render = (data: Hotboard) => {
      const items = data.items;
      if (!items.length) { target.replaceChildren(empty('这个平台暂时没有数据。')); return; }
      const visible = expanded ? items : items.slice(0, HOTBOARD_PREVIEW);
      target.replaceChildren(...visible.map((item) => {
        const row = link(item.url, '', 'hot-row');
        row.append(node('span', String(item.index).padStart(2, '0'), 'hot-rank'), node('span', item.title, 'hot-title'));
        if (item.hotValue) row.append(node('span', item.hotValue, 'hot-value'));
        return row;
      }));
      if (items.length > HOTBOARD_PREVIEW) {
        const toggle = node('button', expanded ? '收起 ▴' : `展开全部 ${items.length} 条 ▾`, 'hot-more');
        toggle.addEventListener('click', () => { expanded = !expanded; render(data); });
        target.append(toggle);
      }
    };
    const show = async (type: string) => {
      selected = type; expanded = false;
      tabs?.querySelectorAll('button').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.type === type)));
      target.replaceChildren(node('p', '正在读取…', 'loading'));
      try {
        let data = cache.get(type);
        if (!data) { const fetched = await fetchOptional<Hotboard>(`hotboard?type=${type}`); if (!fetched) { if (meta) meta.textContent = ''; target.replaceChildren(empty('这个平台暂时没有数据。')); return; } data = fetched; cache.set(type, data); }
        if (meta) meta.textContent = data.updateAt ? `来源 UAPI · 更新于 ${formatTime(data.updateAt)}` : '';
        render(data);
      } catch (error) { recover(target, () => show(type), error); }
    };
    if (tabs) tabs.replaceChildren(...index.platforms.map((platform) => {
      const button = node('button', platform.label, 'filter'); button.dataset.type = platform.type;
      button.setAttribute('aria-pressed', String(platform.type === selected));
      button.addEventListener('click', () => void show(platform.type));
      return button;
    }));
    await show(selected);
  } catch (error) { recover(target, hotboard, error); }
}