import type { FetchFailure } from './fetch';

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const element = document.createElement(tag); element.textContent = text; element.className = className; return element;
}
export function link(href: string, label: string, className = '') {
  const element = node('a', label, className);
  if (/^https?:\/\//.test(href) || /^\/(?!\/)/.test(href) || /^mailto:/.test(href)) element.href = href;
  if (/^https?:\/\//.test(href)) { element.target = '_blank'; element.rel = 'noopener noreferrer'; }
  return element;
}
export function tags(values: string[]) { const box = node('span', '', 'tags'); values.forEach((tag) => box.append(node('span', tag, 'tag'))); return box; }
export function empty(text: string) { return node('p', text, 'empty-state'); }
// TypeError and an aborted/timed-out DOMException are the only failures the browser throws itself.
function transportKind(error?: unknown) {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  return error instanceof TypeError ? 'network' : undefined;
}
export const isTransportError = (error?: unknown) => transportKind(error) !== undefined;
// Visitors on the deployed site can do nothing about a local Worker, so the copy only talks about the network.
export function messageFor(error?: unknown): string {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return '网络连接已断开，请恢复网络后重试。';
  const failure = error as FetchFailure | undefined;
  const kind = failure?.kind ?? transportKind(error);
  if (kind === 'network') return '网络连接失败，请检查网络后重试。';
  if (kind === 'timeout') return '连接超时，网络可能不稳定，请稍后重试。';
  if (failure?.kind === 'http' && typeof failure.status === 'number') {
    if (failure.status >= 500) return '服务暂时不可用，请稍后重试。';
    if (failure.status === 404) return '内容不存在或暂不可用。';
    return '请求未能完成，请稍后重试。';
  }
  return '内容读取失败，请稍后重试。';
}
function isLocalDev() {
  if (typeof location === 'undefined') return false;
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
}
export function recover(target: Element, action: () => Promise<void>, error?: unknown) {
  const box = node('div', '', 'error-state'); box.append(node('p', messageFor(error)));
  if (isLocalDev()) box.append(node('p', '开发模式：请确认本地 Worker 已启动（pnpm dev）。', 'error-detail'));
  const button = node('button', '重试'); button.addEventListener('click', () => { target.replaceChildren(node('p', '正在重试…', 'loading')); void action(); });
  box.append(button); target.replaceChildren(box);
}
export function filterButtons(target: Element, values: string[], current: string, choose: (value: string) => void) {
  target.replaceChildren(...['全部', ...values].map((value) => { const button = node('button', value, 'filter'); button.setAttribute('aria-pressed', String(value === current)); button.addEventListener('click', () => choose(value)); return button; }));
}