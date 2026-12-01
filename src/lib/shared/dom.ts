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
export function recover(target: Element, action: () => Promise<void>) {
  const box = node('div', '', 'error-state'); box.append(node('p', '内容暂时无法读取。请确认本地服务已启动，或稍后重试。'));
  const button = node('button', '重新读取'); button.addEventListener('click', () => { target.replaceChildren(node('p', '正在重试…', 'loading')); void action(); });
  box.append(button); target.replaceChildren(box);
}
export function filterButtons(target: Element, values: string[], current: string, choose: (value: string) => void) {
  target.replaceChildren(...['全部', ...values].map((value) => { const button = node('button', value, 'filter'); button.setAttribute('aria-pressed', String(value === current)); button.addEventListener('click', () => choose(value)); return button; }));
}