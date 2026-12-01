import { resources, downloads } from './collections';
import { rankings } from './rankings';
import { hotboard } from './hotboard';
import { aaModels } from './models';

export { resources, downloads } from './collections';
export { rankings } from './rankings';
export { hotboard } from './hotboard';
export { aaModels, aaOverview, aaLevelScatter } from './models';
export type { AaItem, AaPayload } from './models';

function resourceTabs() {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-resource-tabs] [role="tab"]')];
  const panels = [...document.querySelectorAll<HTMLElement>('[data-resource-panels] [role="tabpanel"]')];
  const bar = document.querySelector<HTMLElement>('[data-resource-tabs]');
  if (!tabs.length || !panels.length) return;
  const keys = new Set(panels.map((panel) => panel.dataset.panel ?? ''));
  const loaders: Record<string, () => void> = {
    hot: () => { void hotboard(); void rankings(); },
    models: () => void aaModels(),
    saved: () => { void resources(); void downloads(); }
  };
  // 旧版五个分栏的链接仍然可用：先切到所属分栏，再滚动到对应小节。
  const aliases: Record<string, [string, string]> = {
    trending: ['hot', 'sub-trending'], rankings: ['hot', 'sub-rankings'],
    curated: ['saved', 'sub-curated'], downloads: ['saved', 'sub-downloads']
  };
  const resolve = (key: string | null) => {
    if (!key) return null;
    if (keys.has(key)) return { panel: key, anchor: null as string | null };
    const alias = aliases[key];
    return alias ? { panel: alias[0], anchor: alias[1] } : null;
  };
  const loaded = new Set<string>();
  const activate = (key: string, remember: boolean) => {
    tabs.forEach((tab) => { const active = tab.dataset.panel === key; tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; });
    panels.forEach((panel) => { panel.hidden = panel.dataset.panel !== key; });
    if (!loaded.has(key)) { loaded.add(key); loaders[key]?.(); }
    if (remember) history.replaceState(null, '', `#${key}`);
  };
  const focusTab = (index: number) => { activate(tabs[index].dataset.panel ?? '', true); tabs[index].focus(); };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activate(tab.dataset.panel ?? '', true));
    tab.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight') { event.preventDefault(); focusTab((index + 1) % tabs.length); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); focusTab((index - 1 + tabs.length) % tabs.length); }
      else if (event.key === 'Home') { event.preventDefault(); focusTab(0); }
      else if (event.key === 'End') { event.preventDefault(); focusTab(tabs.length - 1); }
    });
  });
  if (bar) {
    const sync = () => document.documentElement.style.setProperty('--resource-tabs-h', `${bar.offsetHeight}px`);
    sync();
    window.addEventListener('resize', sync, { passive: true });
  }
  const params = new URLSearchParams(location.search);
  const go = (target: { panel: string; anchor: string | null }) => {
    activate(target.panel, false);
    if (target.anchor) requestAnimationFrame(() => document.getElementById(target.anchor as string)?.scrollIntoView({ block: 'start' }));
  };
  go(resolve(params.get('tab')) ?? resolve(location.hash.slice(1)) ?? { panel: 'hot', anchor: null });
  window.addEventListener('hashchange', () => { const next = resolve(location.hash.slice(1)); if (next) go(next); });
}

/** 发现页（src/pages/resources.astro）入口：无对应 DOM 时自动退出。 */
export function initResourcesPage() { resourceTabs(); }

initResourcesPage();