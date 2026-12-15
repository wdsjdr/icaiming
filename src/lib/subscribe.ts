const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_LENGTH = 254;
const STATUS_TIMEOUT = 10_000;
const SUBMIT_TIMEOUT = 15_000;
const REFRESH_INTERVAL = 60_000;
const SLOT_TOTAL_FALLBACK = 80;
const DEFAULT_OK_MESSAGE = '确认邮件已发送，请在 24 小时内点击邮件里的链接完成订阅。';
const DEFAULT_ERROR_MESSAGE = '订阅没有成功，请稍后再试。';
const INVALID_EMAIL_MESSAGE = '请输入有效的邮箱地址。';
export const SUBSCRIBE_PAUSED_MESSAGE = '订阅刊正在准备中，订阅暂未开放。';

type SubscribePayload = {
  ok?: boolean;
  status?: string;
  message?: string;
  error?: string;
  code?: string;
};

export function isValidEmail(value: string): boolean {
  const email = value.trim();
  return email.length > 0 && email.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email);
}

export function submitErrorMessage(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? (error as { name?: unknown }).name
    : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') return '请求超时了，请稍后再试。';
  return '网络连接失败，请检查网络后再试。';
}

/** Coerces a status count from the API into a non-negative integer, or null when unusable. */
export function normalizeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
}

/**
 * Wires the home page subscribe form: slot counter, validation, pending/empty states and
 * submission against /api/subscribe. The server remains the source of truth for the limit.
 */
export function bootSubscribe(): void {
  const form = document.querySelector<HTMLFormElement>('[data-subscribe-form]');
  if (!form || form.dataset.subscribeBound === 'true') return;
  const input = form.querySelector<HTMLInputElement>('input[name="email"]');
  const honeypot = form.querySelector<HTMLInputElement>('input[name="website"]');
  const button = form.querySelector<HTMLButtonElement>('[data-subscribe-button]');
  if (!input || !button) return;
  form.dataset.subscribeBound = 'true';
  const paused = form.dataset.subscribePaused === 'true';

  const remainingEl = form.querySelector<HTMLElement>('[data-subscribe-remaining]');
  const limitEl = form.querySelector<HTMLElement>('[data-subscribe-limit]');
  const slotsEl = form.querySelector<HTMLElement>('[data-subscribe-slots]');
  const statusEl = form.querySelector<HTMLElement>('[data-subscribe-status]');

  let remaining: number | null = null;
  let limit = SLOT_TOTAL_FALLBACK;
  let busy = false;
  let full = false;
  let statusTicket = 0;

  const renderButton = () => {
    if (paused) {
      button.disabled = true;
      button.textContent = '准备中';
      return;
    }
    if (busy) {
      button.disabled = true;
      button.textContent = '发送中…';
      return;
    }
    if (full) {
      button.disabled = true;
      button.textContent = '名额已满';
      return;
    }
    button.disabled = false;
    button.textContent = '订阅';
  };

  const renderSlots = () => {
    if (limitEl) limitEl.textContent = String(limit);
    if (remainingEl) remainingEl.textContent = remaining === null ? '—' : String(remaining);
    slotsEl?.classList.toggle('is-empty', !paused && remaining !== null && remaining <= 0);
  };

  const setStatus = (message: string, tone: '' | 'ok' | 'error' = '') => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.classList.remove('is-ok', 'is-error');
    if (tone === 'ok') statusEl.classList.add('is-ok');
    else if (tone === 'error') statusEl.classList.add('is-error');
  };

  const refreshStatus = async () => {
    const ticket = ++statusTicket;
    try {
      const response = await fetch('/api/subscribe/status', {
        cache: 'no-store',
        signal: AbortSignal.timeout(STATUS_TIMEOUT),
      });
      if (!response.ok) return;
      const payload = await response.json().catch(() => null) as { limit?: unknown; remaining?: unknown } | null;
      if (ticket !== statusTicket || !payload) return;
      const nextRemaining = normalizeCount(payload.remaining);
      if (nextRemaining === null) return;
      const nextLimit = normalizeCount(payload.limit);
      remaining = nextRemaining;
      if (nextLimit !== null && nextLimit > 0) limit = nextLimit;
      full = remaining <= 0;
      form.classList.toggle('is-full', full && !paused);
      renderSlots();
      if (!busy) renderButton();
    } catch {
      // The counter is advisory; failing to refresh must not block submission.
    }
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (paused || busy || full) return;
    const email = input.value.trim();
    if (!isValidEmail(email)) {
      setStatus(INVALID_EMAIL_MESSAGE, 'error');
      input.focus();
      return;
    }
    busy = true;
    renderButton();
    setStatus('');
    try {
      const response = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, website: honeypot?.value ?? '' }),
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT),
      });
      const payload = await response.json().catch(() => null) as SubscribePayload | null;
      if (response.ok && payload?.ok) {
        setStatus(payload.message || DEFAULT_OK_MESSAGE, 'ok');
        form.reset();
        void refreshStatus();
      } else {
        setStatus(payload?.error || DEFAULT_ERROR_MESSAGE, 'error');
        if (payload?.code === 'SUBSCRIPTION_FULL' || response.status === 409) void refreshStatus();
      }
    } catch (error) {
      setStatus(submitErrorMessage(error), 'error');
    } finally {
      busy = false;
      renderButton();
    }
  });

  if (paused) {
    input.disabled = true;
    form.classList.add('is-paused');
    setStatus(SUBSCRIBE_PAUSED_MESSAGE);
  }
  renderButton();
  renderSlots();
  void refreshStatus();
  setInterval(() => { void refreshStatus(); }, REFRESH_INTERVAL);
  window.addEventListener('focus', () => { void refreshStatus(); });
}
