/**
 * 客户端入口（由 BaseLayout 全局引入）。
 *
 * 历史上这里集中了所有页面的渲染逻辑；现在按页面拆到 `./pages/*`，
 * 通用工具在 `./shared/*`。每个入口在加载时自行判断 DOM 是否存在，
 * 不匹配的页面上不会产生任何副作用，因此这里一次性引入即可。
 */
import './pages/resources';
import './pages/daily';
import './shared/site';

export { fetchData, fetchOptional } from './shared/fetch';
export { node, link, tags, empty, recover, filterButtons } from './shared/dom';
export { formatTime, beijingToday } from './shared/format';
