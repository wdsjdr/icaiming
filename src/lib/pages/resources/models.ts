import { fetchOptional } from '../../shared/fetch';
import { node, link, empty, recover } from '../../shared/dom';
import { formatTime } from '../../shared/format';

export type AaItem = {
  slug: string; name: string; baseName: string; baseKey: string; creator: string | null;
  effort: string | null; mode: string | null; fallback: boolean; isMax: boolean;
  isBestConfig: boolean; isEfficiencyFrontier: boolean;
  intelligence: number | null; costPerTask: number | null;
  priceInput: number | null; priceOutput: number | null;
  releaseDate: string | null; sourceUrl: string;
  capabilities?: string[]; inputModalities?: string[]; outputModalities?: string[];
};
export type AaPayload = {
  updatedAt: string;
  source: { name: string; url: string; tier: string };
  stats: { models: number; baseModels: number; costModels: number; medianIntelligence: number | null; costMedianIntelligence: number | null };
  items: AaItem[];
  top20?: string[];
};

const AA_PREVIEW = 12;
const AA_TOP = 20;
const AA_EFFORT_ORDER = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'];
const SVG_NS = 'http://www.w3.org/2000/svg';
const CAPABILITY_LABELS: Record<string, string> = {
  vision: '图像理解', image: '图像理解',
  tools: '工具调用', tool_use: '工具调用', 'tool-use': '工具调用', function_calling: '工具调用', 'function-calling': '工具调用',
  search: '联网搜索', web_search: '联网搜索', 'web-search': '联网搜索',
  reasoning: '深度推理', thinking: '深度推理',
  code: '代码', coding: '代码',
  json: '结构化输出', json_mode: '结构化输出', structured_output: '结构化输出', 'structured-output': '结构化输出',
  long_context: '长上下文', 'long-context': '长上下文'
};
const MODALITY_LABELS: Record<string, string> = { image: '图像', audio: '音频', video: '视频', file: '文件', pdf: 'PDF' };

function aaMoney(value: number | null) {
  if (value == null) return '—';
  if (value === 0) return '免费';
  return `$${value.toFixed(value < 0.1 ? 3 : 2)}`;
}
function aaEffortLabel(item: AaItem) {
  const base = item.effort ? item.effort.toUpperCase() : item.mode ? item.mode.toUpperCase() : '';
  return base && item.fallback ? `${base} · FB` : base;
}
/** 把 UAPI 的能力 / 模态字段整理成中文标签（图像输入与 vision 合并为「图像理解」）。 */
export function aaFeatures(item: AaItem): string[] {
  const out: string[] = [];
  const add = (label: string) => { if (label && !out.includes(label)) out.push(label); };
  for (const cap of item.capabilities ?? []) add(CAPABILITY_LABELS[cap.toLowerCase()] ?? cap);
  for (const mod of item.inputModalities ?? []) {
    const key = mod.toLowerCase();
    if (key === 'image') add('图像理解');
    else if (MODALITY_LABELS[key]) add(`${MODALITY_LABELS[key]}输入`);
  }
  for (const mod of item.outputModalities ?? []) {
    const label = MODALITY_LABELS[mod.toLowerCase()];
    if (label) add(`${label}生成`);
  }
  return out;
}
const byScore = (a: AaItem, b: AaItem) => (b.intelligence ?? -1) - (a.intelligence ?? -1) || (a.costPerTask ?? Infinity) - (b.costPerTask ?? Infinity);
/** Top 20：优先使用聚合器写入的 top20（已合并同一模型的推理等级），旧数据则在前端按同样规则推算。 */
export function aaTop(data: AaPayload): AaItem[] {
  const bySlug = new Map(data.items.map((item) => [item.slug, item]));
  const listed = (data.top20 ?? []).map((slug) => bySlug.get(slug)).filter((item): item is AaItem => item != null);
  if (listed.length) return listed.sort(byScore);
  return data.items
    .filter((item) => item.isBestConfig && item.intelligence != null)
    .sort(byScore)
    .slice(0, AA_TOP);
}
function featureTags(item: AaItem) {
  const features = aaFeatures(item);
  if (!features.length) return null;
  const box = node('span', '', 'model-tags');
  for (const feature of features) box.append(node('span', feature, 'model-tag'));
  return box;
}
function labelWidth(value: string) {
  let width = 0;
  for (const char of value) width += char.charCodeAt(0) > 0x2e80 ? 10 : 6;
  return width;
}
function shortLabel(value: string) { return value.length > 24 ? `${value.slice(0, 23)}…` : value; }

type ScatterPoint = { item: AaItem; x: number; y: number; top: boolean; front: boolean };
export type ScatterOptions = { width: number; highlight: Set<string>; onOpen: (item: AaItem) => void };

/** 成本 × 智能散点图。viewBox 宽度与容器像素宽度一致，保证移动端文字不被缩小。 */
export function aaOverview(items: AaItem[], options: ScatterOptions) {
  const W = Math.round(Math.min(Math.max(options.width, 300), 1100));
  const compact = W < 560;
  const H = Math.round(Math.min(Math.max(W * (compact ? 0.82 : 0.44), 290), 420));
  const host = node('div', '', 'model-chart-inner');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'model-scatter');
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', '模型成本与智能指数散点图：横轴为单任务成本（对数），纵轴为智能指数');
  host.append(svg);
  const make = (name: string, attrs: Record<string, string | number>) => {
    const element = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    return element;
  };
  const text = (x: number, y: number, value: string, attrs: Record<string, string | number> = {}) => {
    const element = make('text', { x, y, ...attrs });
    element.textContent = value; svg.append(element); return element;
  };

  const points = items.filter((item) => item.isBestConfig && item.intelligence != null && item.costPerTask != null);
  if (points.length < 2) { text(20, 40, '有成本数据的模型不足'); return host; }
  const paid = points.filter((item) => (item.costPerTask as number) > 0);
  const free = points.filter((item) => (item.costPerTask as number) <= 0);

  const padL = compact ? 32 : 44;
  const padR = compact ? 10 : 18;
  const plotT = 30;
  const plotB = H - (compact ? 40 : 44);
  const bandW = free.length ? (compact ? 24 : 32) : 0;
  const plotL = padL + (bandW ? bandW + 10 : 0);
  const plotR = W - padR;

  const ints = points.map((item) => item.intelligence as number);
  const span = Math.max(...ints) - Math.min(...ints);
  const step = span > 60 ? 20 : span > 24 ? 10 : span > 10 ? 5 : 2;
  // Keep points off the axis lines: if the extreme sits on (or near) a tick, extend one step.
  let yMin = Math.floor(Math.min(...ints) / step) * step;
  if (Math.min(...ints) - yMin < step * 0.25) yMin -= step;
  yMin = Math.max(0, yMin);
  let yMax = Math.ceil(Math.max(...ints) / step) * step;
  if (yMax - Math.max(...ints) < step * 0.25) yMax += step;
  if (yMax <= yMin) yMax = yMin + step;
  const Y = (value: number) => plotB - ((value - yMin) / (yMax - yMin)) * (plotB - plotT);
  const costs = paid.map((item) => item.costPerTask as number);
  const lo = costs.length ? Math.floor(Math.log10(Math.min(...costs))) : -2;
  let hi = costs.length ? Math.ceil(Math.log10(Math.max(...costs))) : 0;
  if (hi <= lo) hi = lo + 1;
  const X = (cost: number) => plotL + ((Math.log10(cost) - lo) / (hi - lo)) * (plotR - plotL);

  for (let value = yMin; value <= yMax; value += step) {
    const yy = Y(value);
    svg.append(make('line', { x1: padL, y1: yy, x2: plotR, y2: yy, class: 'grid' }));
    text(padL - 6, yy + 3, String(value), { 'text-anchor': 'end' });
  }
  const decades = hi - lo;
  for (let power = lo; power <= hi; power += 1) {
    const xx = X(10 ** power);
    svg.append(make('line', { x1: xx, y1: plotT, x2: xx, y2: plotB, class: 'grid', opacity: .5 }));
    if (compact && decades > 4 && (power - lo) % 2 === 1) continue;
    text(xx, plotB + 16, `$${power >= 0 ? 10 ** power : (10 ** power).toFixed(-power)}`, { 'text-anchor': 'middle' });
  }
  if (bandW) {
    svg.append(make('rect', { x: padL, y: plotT, width: bandW, height: plotB - plotT, class: 'zero-band' }));
    text(padL + bandW / 2, plotB + 16, '≈$0', { 'text-anchor': 'middle' });
  }
  text(4, 14, '智能指数 ↑');
  if (!compact) text(plotR, 14, '越靠左上越划算', { 'text-anchor': 'end' });
  text((plotL + plotR) / 2, H - 8, compact ? '单任务成本 USD（对数）→' : '单任务成本 USD（对数刻度，越左越省）→', { 'text-anchor': 'middle' });

  const frontier = paid.filter((item) => item.isEfficiencyFrontier).sort((a, b) => (a.costPerTask as number) - (b.costPerTask as number));
  if (frontier.length > 1) {
    svg.append(make('polyline', { points: frontier.map((item) => `${X(item.costPerTask as number)},${Y(item.intelligence as number)}`).join(' '), class: 'frontier-line' }));
  }

  const plotted: ScatterPoint[] = [
    ...paid.map((item) => ({ item, x: X(item.costPerTask as number), y: Y(item.intelligence as number) })),
    ...free.map((item, index) => ({ item, x: padL + bandW / 2 + ((index % 3) - 1) * (bandW / 4), y: Y(item.intelligence as number) }))
  ].map((point) => ({ ...point, top: options.highlight.has(point.item.slug), front: point.item.isEfficiencyFrontier }));
  plotted.sort((a, b) => Number(a.top) - Number(b.top) || Number(a.front) - Number(b.front));

  const tip = node('div', '', 'model-tip');
  tip.hidden = true;
  tip.setAttribute('role', 'status');
  host.append(tip);
  let pinned: AaItem | null = null;
  let pointer = 'mouse';
  const showTip = (point: ScatterPoint, pin: boolean) => {
    pinned = pin ? point.item : null;
    const meta = [point.item.creator, aaEffortLabel(point.item)].filter(Boolean).join(' · ');
    tip.replaceChildren(node('strong', point.item.baseName));
    if (meta) tip.append(node('span', meta, 'tip-meta'));
    tip.append(node('span', `智能 ${(point.item.intelligence as number).toFixed(1)} · ${aaMoney(point.item.costPerTask)} / 任务`, 'tip-stats'));
    const tags = featureTags(point.item);
    if (tags) tip.append(tags);
    if (pin) {
      const button = node('button', '查看各推理等级 →', 'model-tip-open');
      button.type = 'button';
      button.addEventListener('click', () => options.onOpen(point.item));
      tip.append(button);
    }
    tip.classList.toggle('is-pinned', pin);
    tip.hidden = false;
    const scale = svg.getBoundingClientRect().width / W || 1;
    const px = point.x * scale;
    const py = point.y * scale;
    const left = Math.min(Math.max(px - tip.offsetWidth / 2, 4), Math.max(4, host.clientWidth - tip.offsetWidth - 4));
    const above = py - tip.offsetHeight - 12;
    tip.style.left = `${left}px`;
    tip.style.top = `${above < 0 ? py + 12 : above}px`;
  };
  const hideTip = () => { pinned = null; tip.hidden = true; };
  svg.addEventListener('pointerdown', (event) => { pointer = event.pointerType; });
  host.addEventListener('click', (event) => {
    const target = event.target as Element;
    if (!target.closest('.dot') && !target.closest('.model-tip')) hideTip();
  });

  for (const point of plotted) {
    if (point.front) svg.append(make('circle', { cx: point.x, cy: point.y, r: point.top ? 7.5 : 6, class: 'ring' }));
    const dot = make('circle', {
      cx: point.x, cy: point.y,
      r: point.top ? (compact ? 4.2 : 4.6) : point.front ? 3.4 : 2.6,
      class: ['dot', point.top ? 'is-top' : '', point.front ? 'is-front' : ''].filter(Boolean).join(' '),
      'aria-label': `${point.item.baseName}，智能 ${(point.item.intelligence as number).toFixed(1)}，${aaMoney(point.item.costPerTask)}`
    });
    if (point.top || point.front) { dot.setAttribute('tabindex', '0'); dot.setAttribute('role', 'button'); }
    dot.addEventListener('pointerenter', (event) => { if ((event as PointerEvent).pointerType === 'mouse' && !pinned) showTip(point, false); });
    dot.addEventListener('pointerleave', (event) => { if ((event as PointerEvent).pointerType === 'mouse' && !pinned) hideTip(); });
    dot.addEventListener('focus', () => { if (!pinned) showTip(point, false); });
    dot.addEventListener('blur', () => { if (!pinned) hideTip(); });
    dot.addEventListener('click', () => { if (pointer === 'mouse') options.onOpen(point.item); else showTip(point, true); });
    dot.addEventListener('keydown', (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === 'Enter' || key === ' ') { event.preventDefault(); options.onOpen(point.item); }
    });
    svg.append(dot);
  }

  const boxes: Array<[number, number, number, number]> = [];
  const fits = (box: [number, number, number, number]) => box[0] >= 2 && box[2] <= W - 2 && box[1] >= plotT - 12 && box[3] <= plotB
    && !boxes.some((other) => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1]);
  const candidates = plotted
    .filter((point) => point.top || point.front)
    .sort((a, b) => Number(b.front) - Number(a.front) || Number(b.top) - Number(a.top) || (b.item.intelligence as number) - (a.item.intelligence as number))
    .slice(0, compact ? 6 : 16);
  for (const point of candidates) {
    const label = shortLabel(point.item.baseName);
    const width = labelWidth(label);
    const spots: Array<[number, number, 'start' | 'end' | 'middle']> = [
      [point.x + 8, point.y - 4, 'start'], [point.x + 8, point.y + 12, 'start'],
      [point.x - 8, point.y - 4, 'end'], [point.x - 8, point.y + 12, 'end'], [point.x, point.y - 11, 'middle']
    ];
    for (const [tx, ty, anchor] of spots) {
      const left = anchor === 'start' ? tx : anchor === 'end' ? tx - width : tx - width / 2;
      const box: [number, number, number, number] = [left, ty - 10, left + width, ty + 2];
      if (!fits(box)) continue;
      boxes.push(box);
      text(tx, ty, label, { 'text-anchor': anchor, class: point.top ? 'label is-top' : 'label' });
      break;
    }
  }
  return host;
}
export function aaLevelScatter(levels: AaItem[]) {
  const effortRank: Record<string, number> = { 'non-reasoning': 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
  const rows = levels.map((item) => {
    const rank = item.effort ? effortRank[item.effort] : item.mode === 'non-reasoning' ? 0 : null;
    if (rank == null || item.costPerTask == null || !item.intelligence) return null;
    return { item, rank, value: item.costPerTask / item.intelligence };
  }).filter((row): row is { item: AaItem; rank: number; value: number } => row != null).sort((a, b) => a.rank - b.rank);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 640 250');
  svg.setAttribute('class', 'model-scatter model-level-scatter');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '各推理等级的单位智能指数价格：横轴为推理强度，纵轴为每点智能的价格');
  const make = (name: string, attrs: Record<string, string>) => {
    const element = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  };
  const text = (x: number, y: number, value: string, attrs: Record<string, string> = {}) => {
    const element = make('text', { x: String(x), y: String(y), ...attrs });
    element.textContent = value; svg.append(element); return element;
  };
  if (rows.length < 2) { text(20, 110, '可比较的等级不足'); return svg; }
  const maxPrice = Math.max(...rows.map((row) => row.value), 0.001);
  const X = (rank: number) => 58 + (rank / 6) * 546;
  const Y = (value: number) => 204 - (value / maxPrice) * 152;
  for (const tick of [0, maxPrice / 2, maxPrice]) {
    const yy = Y(tick);
    svg.append(make('line', { x1: '58', y1: String(yy), x2: '604', y2: String(yy), class: 'grid', opacity: tick === 0 ? '.8' : '.45' }));
    text(50, yy + 3, tick === 0 ? '$0' : `$${tick.toFixed(tick < 0.1 ? 3 : 2)}`, { 'text-anchor': 'end' });
  }
  for (const row of rows) {
    const xx = X(row.rank);
    svg.append(make('line', { x1: String(xx), y1: '52', x2: String(xx), y2: '204', class: 'grid', opacity: '.35' }));
    text(xx, 224, row.item.effort ? row.item.effort.toUpperCase() : 'NON-REASONING', { 'text-anchor': 'middle' });
  }
  text(331, 246, '推理强度（越右越强）', { 'text-anchor': 'middle' });
  text(14, 128, '每点智能价格（USD，越低越好）', { 'text-anchor': 'middle', transform: 'rotate(-90 14 128)' });
  svg.append(make('polyline', { points: rows.map((row) => `${X(row.rank)},${Y(row.value)}`).join(' '), class: 'frontier-line' }));
  for (const row of rows) {
    const dot = make('circle', {
      cx: String(X(row.rank)),
      cy: String(Y(row.value)),
      r: row.item.isBestConfig ? '4.2' : '3',
      class: row.item.isBestConfig ? 'dot front' : 'dot'
    });
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = `${aaEffortLabel(row.item)} · 智能 ${row.item.intelligence} · 每点 ${aaMoney(row.value)}`;
    dot.append(title); svg.append(dot);
  }
  return svg;
}
export async function aaModels() {
  const board = document.querySelector('[data-aa-board]'); if (!board) return;
  const controls = document.querySelector('[data-aa-controls]');
  const stamp = document.querySelector('[data-aa-updated]');
  const overview = document.querySelector<HTMLDetailsElement>('[data-aa-overview]');
  const chart = document.querySelector<HTMLElement>('[data-aa-chart]');
  const legend = document.querySelector<HTMLElement>('[data-aa-legend]');
  const capsBox = document.querySelector<HTMLElement>('[data-aa-caps]');
  try {
    const data = await fetchOptional<AaPayload>('aa-models');
    if (stamp) stamp.textContent = data?.updatedAt ? `来源 AA · 更新于 ${formatTime(data.updatedAt)}` : '尚未更新';
    if (!data || !data.items.length) { board.replaceChildren(empty('模型数据尚未更新，等待下一次抓取。')); if (overview) overview.hidden = true; return; }

    const top = aaTop(data);
    const featureCount = new Map<string, number>();
    for (const item of top) for (const feature of aaFeatures(item)) featureCount.set(feature, (featureCount.get(feature) ?? 0) + 1);
    const features = [...featureCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')).map(([feature]) => feature);
    const noCost = data.items.filter((item) => item.isBestConfig && item.intelligence != null && item.costPerTask == null).length;

    let view: 'top' | 'intelligence' | 'cost' = 'top';
    let cap = '全部';
    let query = '';
    let showAll = false;
    let expanded = false;
    const matchesCap = (item: AaItem) => cap === '全部' || aaFeatures(item).includes(cap);

    const topButton = node('button', `Top ${top.length}`, 'model-view');
    const intelligenceButton = node('button', '全部模型', 'model-view');
    const costButton = node('button', '性价比', 'model-view');
    const allButton = node('button', '只看主流模型', 'model-toggle');
    allButton.title = '默认隐藏智能指数低于中位数的模型';
    for (const button of [topButton, intelligenceButton, costButton, allButton]) button.type = 'button';
    const sub = node('div', '', 'model-subtabs');
    sub.append(topButton, intelligenceButton, costButton);
    const search = node('input', '', 'model-search') as HTMLInputElement;
    search.type = 'search'; search.placeholder = '搜索模型或创建者'; search.setAttribute('aria-label', '搜索模型或创建者');
    const note = node('span', '', 'model-note');

    const overlay = node('div', '', 'model-drawer');
    overlay.hidden = true; overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', '模型详情');
    const panel = node('div', '', 'model-drawer-panel');
    overlay.append(panel); document.body.append(overlay);
    let lastFocus: HTMLElement | null = null;
    const close = () => { overlay.hidden = true; history.replaceState(null, '', `${location.pathname}?tab=models`); lastFocus?.focus(); };
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !overlay.hidden) close(); });

    const levelsOf = (key: string) => data.items.filter((item) => item.baseKey === key).sort((a, b) => {
      const ra = a.effort ? AA_EFFORT_ORDER.indexOf(a.effort) : 99;
      const rb = b.effort ? AA_EFFORT_ORDER.indexOf(b.effort) : 99;
      return ra - rb || (b.intelligence ?? -1) - (a.intelligence ?? -1);
    });

    const open = (item: AaItem, remember: boolean) => {
      lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const levels = levelsOf(item.baseKey);
      const best = levels.find((level) => level.isBestConfig) ?? item;
      const head = node('div', '', 'model-drawer-head');
      const titleBox = node('div');
      titleBox.append(node('h3', item.baseName));
      const meta = [item.creator, item.releaseDate].filter(Boolean).join(' · ');
      if (meta) titleBox.append(node('p', meta, 'model-drawer-meta'));
      const tags = featureTags(best);
      if (tags) titleBox.append(tags);
      const closeButton = node('button', '×', 'model-close');
      closeButton.type = 'button'; closeButton.setAttribute('aria-label', '关闭'); closeButton.addEventListener('click', close);
      head.append(titleBox, closeButton);
      const kpis = node('div', '', 'model-kpis');
      const kpi = (label: string, value: string) => {
        const box = node('div', '', 'model-kpi');
        box.append(node('span', label), node('strong', value));
        return box;
      };
      kpis.append(
        kpi('最强配置', aaEffortLabel(best) || '—'),
        kpi('智能指数', best.intelligence == null ? '—' : best.intelligence.toFixed(1)),
        kpi('单任务成本', aaMoney(best.costPerTask))
      );
      const levelHead = node('div', '', 'model-level-head');
      levelHead.append(node('span', '等级'), node('span', '智能指数'), node('span', '单任务成本'), node('span', '每点智能'));
      const levelsBox = node('div', '', 'model-levels');
      levelsBox.append(levelHead);
      const maxInt = Math.max(...levels.map((level) => level.intelligence ?? 0), 1);
      for (const level of levels) {
        const row = node('div', '', 'model-level'); if (level.isBestConfig) row.classList.add('is-best');
        const intCell = node('div', '', 'level-int');
        intCell.append(node('span', level.intelligence == null ? '—' : level.intelligence.toFixed(1), 'level-num'));
        const track = node('span', '', 'level-track');
        const fill = node('i');
        fill.style.width = `${Math.max(2, Math.round(((level.intelligence ?? 0) / maxInt) * 100))}%`;
        track.append(fill); intCell.append(track);
        const efficiency = level.costPerTask != null && level.intelligence ? level.costPerTask / level.intelligence : null;
        row.append(
          node('span', aaEffortLabel(level) || level.name, 'level-name'),
          intCell,
          node('span', aaMoney(level.costPerTask), 'level-cost'),
          node('span', aaMoney(efficiency), 'level-eff')
        );
        levelsBox.append(row);
      }
      const footnote = node('p', 'FB = 默认回退配置；每点智能 = 单任务成本 ÷ 智能指数。', 'model-footnote');
      const chartTitle = node('p', '推理强度 × 每点智能价格', 'model-chart-title');
      panel.replaceChildren(head, kpis, levelsBox, chartTitle, aaLevelScatter(levels), footnote, link(item.sourceUrl, '在 Artificial Analysis 查看 ↗', 'model-source'));
      overlay.hidden = false; closeButton.focus();
      if (remember) history.replaceState(null, '', `${location.pathname}?tab=models&model=${encodeURIComponent(item.baseKey)}`);
    };

    let chartWidth = 0;
    const drawChart = () => {
      if (!overview || !chart || !overview.open) return;
      const width = chart.clientWidth;
      if (!width) return;
      chartWidth = width;
      const highlight = new Set(top.filter(matchesCap).map((item) => item.slug));
      chart.replaceChildren(aaOverview(data.items, { width, highlight, onOpen: (item) => open(item, true) }));
    };
    const renderLegend = () => {
      if (!legend) return;
      const entry = (mark: string, label: string) => { const box = node('span'); box.append(node('i', '', `lg ${mark}`), document.createTextNode(label)); return box; };
      const parts = [
        entry('lg-top', cap === '全部' ? `Top ${top.length}` : `Top ${top.length} · ${cap}`),
        entry('lg-front', '效率前沿：同等成本下智能最高'),
        entry('lg-other', '其他模型')
      ];
      const extra = [data.items.some((item) => item.isBestConfig && item.costPerTask === 0) ? '「≈$0」列为免费模型' : '', noCost ? `${noCost} 个模型无成本数据未显示` : ''].filter(Boolean).join(' · ');
      if (extra) parts.push(node('span', extra));
      legend.replaceChildren(...parts);
    };
    const renderCaps = () => {
      if (!capsBox) return;
      if (!features.length) { capsBox.hidden = true; return; }
      capsBox.hidden = false;
      capsBox.replaceChildren(node('span', '能力', 'model-caps-label'), ...['全部', ...features].map((feature) => {
        const button = node('button', feature === '全部' ? '全部' : `${feature} · ${featureCount.get(feature)}`, 'filter');
        button.type = 'button';
        button.setAttribute('aria-pressed', String(feature === cap));
        button.addEventListener('click', () => { cap = feature; expanded = false; renderCaps(); renderLegend(); render(); drawChart(); });
        return button;
      }));
    };

    const row = (item: AaItem, rank: number) => {
      const element = node('button', '', view === 'cost' ? 'model-row is-cost' : 'model-row'); element.type = 'button';
      element.append(node('span', String(rank).padStart(2, '0'), 'model-rank'));
      const name = node('div', '', 'model-name');
      if (item.isEfficiencyFrontier) {
        const mark = node('span', '◆', 'model-frontier');
        mark.title = '效率前沿：同等成本下智能最高';
        name.append(mark);
      }
      name.append(node('strong', item.baseName));
      if (item.creator) name.append(node('span', item.creator, 'model-meta'));
      const tags = featureTags(item);
      if (tags) name.append(tags);
      name.append(node('span', '查看详情 ↗', 'model-open'));
      const maxInt = Math.max(...data.items.map((entry) => entry.intelligence ?? 0), 1);
      const intMetric = node('div', '', 'model-metric');
      intMetric.append(node('span', item.intelligence == null ? '—' : item.intelligence.toFixed(1), 'model-num'));
      const track = node('span', '', 'model-bar');
      const fill = node('i');
      fill.style.width = `${Math.max(2, Math.round(((item.intelligence ?? 0) / maxInt) * 100))}%`;
      track.append(fill); intMetric.append(track);
      const costMetric = node('div', '', 'model-metric');
      costMetric.append(node('span', aaMoney(item.costPerTask), 'model-num'));
      if (view === 'cost') {
        const efficiency = item.costPerTask != null && item.intelligence ? item.costPerTask / item.intelligence : null;
        const effMetric = node('div', '', 'model-metric');
        effMetric.append(node('span', aaMoney(efficiency), 'model-num'));
        element.append(name, costMetric, intMetric, effMetric);
      } else {
        element.append(name, intMetric, costMetric);
      }
      element.addEventListener('click', () => open(item, true));
      return element;
    };

    const render = () => {
      topButton.setAttribute('aria-pressed', String(view === 'top'));
      intelligenceButton.setAttribute('aria-pressed', String(view === 'intelligence'));
      costButton.setAttribute('aria-pressed', String(view === 'cost'));
      allButton.setAttribute('aria-pressed', String(view === 'cost' && !showAll));
      allButton.hidden = view !== 'cost';
      const median = data.stats.costMedianIntelligence;
      let items: AaItem[];
      if (view === 'top') {
        items = [...top];
      } else {
        items = data.items.filter((item) => item.isBestConfig);
        if (view === 'cost') {
          items = items.filter((item) => item.costPerTask != null);
          if (!showAll && median != null) items = items.filter((item) => item.intelligence != null && item.intelligence >= median);
        }
        items.sort((a, b) => view === 'cost'
          ? (a.costPerTask as number) - (b.costPerTask as number) || (b.intelligence ?? -1) - (a.intelligence ?? -1)
          : (b.intelligence ?? -1) - (a.intelligence ?? -1) || (a.costPerTask ?? Infinity) - (b.costPerTask ?? Infinity));
      }
      if (cap !== '全部') items = items.filter(matchesCap);
      if (query) items = items.filter((item) => `${item.baseName} ${item.name} ${item.creator ?? ''}`.toLocaleLowerCase().includes(query));
      const visible = view === 'top' || expanded ? items : items.slice(0, AA_PREVIEW);
      const head = node('div', '', view === 'cost' ? 'model-head is-cost' : 'model-head');
      if (view === 'cost') head.append(node('span', '排名'), node('span', '模型'), node('span', '单任务成本'), node('span', '智能指数'), node('span', '每点智能'));
      else head.append(node('span', '排名'), node('span', '模型'), node('span', '智能指数'), node('span', '单任务成本'));
      const list = node('div', '', 'model-list');
      list.append(...visible.map((item, index) => row(item, view === 'top' ? top.indexOf(item) + 1 : index + 1)));
      if (!items.length) {
        list.append(empty(cap !== '全部' ? `没有带「${cap}」能力的模型。` : view === 'cost' && !showAll ? '没有达到中位数门槛的模型，关闭「只看主流模型」可查看全部。' : '没有匹配的模型。'));
      }
      board.replaceChildren(head, list);
      if (view === 'top') note.textContent = `综合智能前 ${top.length} · 推理等级已合并`;
      else if (view === 'cost') note.textContent = `${items.length} 个模型 · ${showAll ? '全部' : `智能 ≥ ${median == null ? '—' : median.toFixed(1)}`}`;
      else note.textContent = `${data.stats.baseModels} 个模型 · ${data.stats.costModels} 个有成本`;
      if (cap !== '全部' && view !== 'top' && !data.items.some((item) => item.slug && !aaTop(data).includes(item) && aaFeatures(item).length)) note.textContent += ' · 能力数据仅覆盖 Top 20';
      if (view !== 'top' && items.length > AA_PREVIEW) {
        const toggle = node('button', expanded ? '收起 ▴' : `展开全部 ${items.length} 条 ▾`, 'ranking-more');
        toggle.addEventListener('click', () => { expanded = !expanded; render(); });
        board.append(toggle);
      }
    };

    topButton.addEventListener('click', () => { view = 'top'; expanded = false; render(); });
    intelligenceButton.addEventListener('click', () => { view = 'intelligence'; expanded = false; render(); });
    costButton.addEventListener('click', () => { view = 'cost'; expanded = false; render(); });
    allButton.addEventListener('click', () => { showAll = !showAll; expanded = false; render(); });
    search.addEventListener('input', () => { query = search.value.trim().toLocaleLowerCase(); expanded = false; render(); });
    controls?.replaceChildren(sub, search, allButton, note);
    renderCaps();
    renderLegend();
    if (overview && chart) {
      if (window.matchMedia('(max-width: 700px)').matches) overview.open = false;
      overview.hidden = false;
      overview.addEventListener('toggle', () => { if (overview.open && chart.clientWidth !== chartWidth) drawChart(); });
      if ('ResizeObserver' in window) {
        new ResizeObserver(() => { if (Math.abs(chart.clientWidth - chartWidth) > 24) drawChart(); }).observe(chart);
      }
      drawChart();
    }

    render();
    const wanted = new URLSearchParams(location.search).get('model');
    if (wanted) { const match = data.items.find((item) => item.baseKey === wanted); if (match) open(match, false); }
  } catch (error) { recover(board, aaModels, error); }
}
