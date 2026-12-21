import { dailyNews } from './news';
import { epicFree } from './epic';
import { steamDeals } from './steam';
import { animeSchedule, animeSeason } from './anime';
import { initAdultToggle } from './adult';
import { animeGallery } from './gallery';
import { dailyNav, gameTabs } from './nav';

export { dailyNews } from './news';
export { epicFree } from './epic';
export { steamDeals } from './steam';
export { animeSchedule, animeSeason } from './anime';
export { animeGallery } from './gallery';

/** 每日页（src/pages/daily.astro）入口：新闻日历、番剧、二次元图、限时免费与 Steam 折扣。 */
export function initDailyPage() {
  if (!document.querySelector('[data-daily-hero]')) return;
  dailyNav();
  gameTabs();
  initAdultToggle();
  void Promise.allSettled([dailyNews(), animeSchedule(), animeSeason(), animeGallery(), epicFree(), steamDeals()]);
}

initDailyPage();
