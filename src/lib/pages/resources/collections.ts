import type { Resources, Downloads } from '../../content';
import { fetchData } from '../../shared/fetch';
import { node, link, tags, empty, recover, filterButtons } from '../../shared/dom';

export async function resources() {
  const target = document.querySelector('[data-resource-list]'); if (!target) return;
  try {
    const data = await fetchData<Resources>('resources'); let selected = '全部';
    const categories = [...new Set(data.items.map((item) => item.category))];
    const search = document.querySelector<HTMLInputElement>('[data-resource-search]')!;
    function render() {
      const q = search.value.trim().toLocaleLowerCase();
      const matched = data.items.filter((item) => (selected === '全部' || selected === item.category) && `${item.title} ${item.description} ${item.tags.join(' ')}`.toLocaleLowerCase().includes(q));
      target!.replaceChildren(...matched.map((item) => {
        const card = link(item.url, '', 'resource-card'); card.append(node('span', item.category.toUpperCase(), 'eyebrow'), node('h2', `${item.title} ↗`), node('p', item.description), tags(item.tags), node('span', new URL(item.url).hostname, 'resource-domain')); return card;
      }));
      if (!matched.length) target!.append(empty('没有匹配的资源，换个关键词试试。'));
      document.querySelector('[data-resource-count]')!.textContent = `${matched.length} 个收藏 / CURATED LINKS`;
      filterButtons(document.querySelector('[data-resource-filters]')!, categories, selected, (value) => { selected = value; render(); });
    }
    search.oninput = render; render();
  } catch (error) { recover(target, resources, error); }
}
export async function downloads() {
  const target = document.querySelector('[data-download-list]'); if (!target) return;
  try {
    const data = await fetchData<Downloads>('downloads');
    if (!data.items.length) { target.replaceChildren(empty('下载资源正在整理。')); return; }
    target.replaceChildren(...data.items.map((item) => {
      const external = Boolean(item.url);
      const card = link(external ? (item.url as string) : `/media/${item.file}?download=1`, '', 'download-card');
      if (external) { card.target = '_blank'; card.rel = 'noopener noreferrer'; }
      card.append(node('span', item.category.toUpperCase(), 'eyebrow'), node('h3', item.title), node('p', item.description), tags(item.tags));
      const meta = [item.size, item.updated?.replaceAll('-', '.')].filter(Boolean).join(' · ');
      if (meta) card.append(node('span', meta, 'download-meta'));
      return card;
    }));
  } catch (error) { recover(target, downloads, error); }
}