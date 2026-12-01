/** 每日页的分区导航（滚动高亮）和游戏区的 Epic / Steam 切换。 */
export function dailyNav() {
  const nav = document.querySelector<HTMLElement>('[data-daily-nav-bar]'); if (!nav) return;
  const links = [...nav.querySelectorAll<HTMLAnchorElement>('[data-daily-nav]')];
  const sections = links.map((anchor) => document.getElementById(anchor.dataset.dailyNav ?? '')).filter((section): section is HTMLElement => Boolean(section));
  const mark = (id: string) => links.forEach((anchor) => {
    if (anchor.dataset.dailyNav === id) anchor.setAttribute('aria-current', 'true'); else anchor.removeAttribute('aria-current');
  });
  const inBand = new Map<string, boolean>();
  // The band starts below the sticky bar and ends mid-screen, so the section being read wins.
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) inBand.set(entry.target.id, entry.isIntersecting);
    const first = sections.find((section) => inBand.get(section.id));
    if (first) mark(first.id);
  }, { rootMargin: '-80px 0px -55% 0px' });
  sections.forEach((section) => observer.observe(section));
  links.forEach((anchor) => anchor.addEventListener('click', () => mark(anchor.dataset.dailyNav ?? '')));
}

export function gameTabs() {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-game-tab]')]; if (!tabs.length) return;
  const panels = [...document.querySelectorAll<HTMLElement>('[data-game-panel]')];
  const select = (name: string, focus = false) => {
    tabs.forEach((tab) => {
      const on = tab.dataset.gameTab === name;
      tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    });
    panels.forEach((panel) => { panel.hidden = panel.dataset.gamePanel !== name; });
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => select(tab.dataset.gameTab ?? ''));
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      select(next.dataset.gameTab ?? '', true);
    });
  });
  if (location.hash === '#steam') { select('steam'); document.getElementById('games')?.scrollIntoView(); }
}
