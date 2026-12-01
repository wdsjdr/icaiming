const STORAGE_KEY = 'icaiming-anime-adult';
let visible = false;
try { visible = window.localStorage.getItem(STORAGE_KEY) === '1'; } catch { visible = false; }

const listeners = new Set<() => void>();

export function adultVisible() { return visible; }

export function onAdultChange(listener: () => void) { listeners.add(listener); }

function sync() {
  document.querySelectorAll<HTMLButtonElement>('[data-adult-toggle]').forEach((button) => {
    button.setAttribute('aria-pressed', String(visible));
    button.classList.toggle('is-on', visible);
    button.title = visible ? '点击隐藏成人向条目' : '点击显示成人向条目（需确认）';
  });
  document.querySelectorAll<HTMLElement>('[data-adult-note]').forEach((element) => { element.hidden = !visible; });
}

function apply(next: boolean) {
  visible = next;
  try { window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0'); } catch { /* 隐私模式下忽略 */ }
  sync();
  listeners.forEach((listener) => listener());
}

// 默认隐藏成人向条目；每次开启都要经过一次确认，状态只记在本地。
export function initAdultToggle() {
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-adult-toggle]');
  if (!buttons.length) return;
  const dialog = document.querySelector<HTMLDialogElement>('[data-adult-gate]');
  const ask = () => {
    if (dialog && typeof dialog.showModal === 'function') { dialog.showModal(); return; }
    if (window.confirm('这些条目来自 AniList 的公开数据，本站只展示标题、播出时间与集数，不提供视频或图片。封面会做模糊处理。请确认你已年满 18 岁，且所在地法律允许浏览此类内容。')) apply(true);
  };
  buttons.forEach((button) => {
    button.addEventListener('click', () => { if (visible) apply(false); else ask(); });
  });
  if (!dialog) { sync(); return; }
  dialog.querySelector('[data-adult-confirm]')?.addEventListener('click', () => { apply(true); dialog.close(); });
  dialog.querySelector('[data-adult-cancel]')?.addEventListener('click', () => dialog.close());
  // 点击遮罩关闭，避免必须找到按钮。
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  sync();
}
