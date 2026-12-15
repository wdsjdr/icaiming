// Mail desk interactions: login, the composer (preview, attachments, drafts), the subscriber
// book and the sent log. No inline handlers, no dependencies, everything rendered as text.

const $ = (id) => document.getElementById(id);

const loginView = $('login-view');
const appView = $('app-view');
const loginForm = $('login-form');
const loginStatus = $('login-status');
const loginButton = $('login-submit');
const passwordInput = $('login-password');
const rememberInput = $('login-remember');
const logoutButton = $('logout-button');

const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL = 10 * 1024 * 1024;

const LIMIT_MESSAGE = '最多 6 个附件，单个 ≤10MB，合计 ≤10MB。';

const subscriberState = { page: 1, pageSize: 50, q: '', status: '', token: 0 };

let draftId = '';
let attachments = [];
let previewHtml = '';
let previewToken = 0;
let previewTimer = 0;
let searchTimer = 0;
let sessionReady = false;

/* Plumbing */

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = body && typeof body === 'object' && body.error ? body.error : `请求失败（${response.status}）`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return body;
}

function postJson(path, payload, method = 'POST') {
  return api(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function setStatus(element, message, kind = '') {
  if (!element) return;
  element.textContent = message;
  element.classList.remove('is-error', 'is-ok');
  if (kind) element.classList.add(kind);
}

function showLogin() {
  sessionReady = false;
  appView.hidden = true;
  loginView.hidden = false;
  closeDrawer();
  window.setTimeout(() => passwordInput.focus(), 0);
}

function showApp() {
  sessionReady = true;
  loginView.hidden = true;
  appView.hidden = false;
}

function handleError(element, error) {
  if (error && error.status === 401) {
    showLogin();
    setStatus(loginStatus, '会话已过期，请重新登录。', 'is-error');
    return;
  }
  setStatus(element, (error && error.message) || '操作失败', 'is-error');
}

function clockLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function byteLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

/* Tabs */

const tabs = Array.from(document.querySelectorAll('.tab'));
const views = Array.from(document.querySelectorAll('[data-view]'));

function selectView(name) {
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  }
  for (const view of views) view.hidden = view.dataset.view !== name;
  if (name === 'subscribers') loadSubscribers();
  if (name === 'sent') loadSent();
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectView(tab.dataset.tab));
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const index = tabs.indexOf(tab);
    const next = event.key === 'ArrowRight'
      ? (index + 1) % tabs.length
      : (index - 1 + tabs.length) % tabs.length;
    tabs[next].focus();
    selectView(tabs[next].dataset.tab);
  });
}

/* Login / logout / health */

async function loadHealth() {
  try {
    await api('/mail/api/health');
    const select = $('compose-from');
    const labels = { admin: 'Aiming', letter: 'IC Aiming' };
    select.textContent = '';
    for (const identity of ['admin', 'letter']) {
      const option = document.createElement('option');
      option.value = identity;
      option.textContent = labels[identity];
      select.append(option);
    }
  } catch (error) {
    if (error && error.status === 401) return;
    // The identity select keeps its defaults; sending would surface the same problem.
  }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  setStatus(loginStatus, '正在验证…');
  try {
    await postJson('/mail/api/login', {
      password: passwordInput.value,
      remember: rememberInput.checked,
    });
    passwordInput.value = '';
    setStatus(loginStatus, '');
    showApp();
    await Promise.all([loadHealth(), loadSubscribers()]);
    refreshPreview();
  } catch (error) {
    setStatus(loginStatus, (error && error.message) || '登录失败', 'is-error');
  } finally {
    loginButton.disabled = false;
  }
});

logoutButton.addEventListener('click', async () => {
  try {
    await postJson('/mail/api/logout', {});
  } catch {
    // A failed logout still drops the local view; the cookie expires on its own.
  }
  setStatus(loginStatus, '');
  showLogin();
});

/* Composer state */

function composePayload() {
  return {
    from: $('compose-from').value,
    to: $('compose-to').value.trim(),
    cc: $('compose-cc').value.trim(),
    bcc: $('compose-bcc').value.trim(),
    subject: $('compose-subject').value.trim(),
    body: $('compose-body').value,
    signature: $('compose-signature').value.trim(),
    date: $('compose-date').value,
    preheader: $('compose-preheader').value.trim(),
  };
}

function isComposeEmpty(payload) {
  return !payload.to && !payload.subject && !payload.body.trim();
}

function countRecipients(payload) {
  const seen = new Set();
  for (const field of [payload.to, payload.cc, payload.bcc]) {
    for (const part of String(field || '').split(/[,;\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) seen.add(trimmed.toLowerCase());
    }
  }
  return seen.size;
}

/* Preview */

const previewFrame = $('compose-preview');
const previewStatus = $('compose-preview-status');
const previewOpen = $('compose-preview-open');

const PREVIEW_PLACEHOLDER = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>信件预览</title>
<style>html,body{margin:0;height:100%}body{display:grid;place-items:center;background:#fdfcf8;color:#8f9184;font-family:"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px}p{margin:0}</style>
</head><body><p>写下主题与正文，预览会出现在这里。</p></body></html>`;

function schedulePreview() {
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(refreshPreview, 400);
}

let previewReady = false;

function renderPreview(html, ready = false) {
  previewHtml = html;
  previewReady = ready;
  if (previewFrame) previewFrame.srcdoc = html;
}

async function refreshPreview() {
  const payload = composePayload();
  if (!payload.subject || !payload.body.trim()) {
    renderPreview(PREVIEW_PLACEHOLDER);
    return;
  }
  const token = ++previewToken;
  try {
    const data = await postJson('/mail/api/preview', {
      subject: payload.subject,
      body: payload.body,
      signature: payload.signature,
      date: payload.date,
      preheader: payload.preheader,
    });
    if (token !== previewToken) return;
    renderPreview(data.html, true);
    setStatus(previewStatus, '');
  } catch (error) {
    if (token !== previewToken) return;
    if (error && error.status === 401) {
      showLogin();
      setStatus(loginStatus, '会话已过期，请重新登录。', 'is-error');
      return;
    }
    setStatus(previewStatus, (error && error.message) || '预览失败', 'is-error');
  }
}

previewOpen.addEventListener('click', () => {
  if (!previewReady) {
    setStatus(previewStatus, '写下主题与正文后再打开预览。', 'is-error');
    return;
  }
  const blob = new Blob([previewHtml], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const opened = window.open(url, '_blank');
  if (!opened) {
    URL.revokeObjectURL(url);
    setStatus(previewStatus, '浏览器拦截了新窗口。', 'is-error');
    return;
  }
  // Revoke once the reader closes the tab; the timer is bounded so it never leaks.
  let ticks = 0;
  const watch = window.setInterval(() => {
    ticks += 1;
    if (opened.closed || ticks > 1200) {
      window.clearInterval(watch);
      URL.revokeObjectURL(url);
    }
  }, 500);
});

const composeInputs = ['compose-to', 'compose-cc', 'compose-bcc', 'compose-subject', 'compose-body', 'compose-signature', 'compose-date', 'compose-preheader'];
for (const id of composeInputs) {
  const node = $(id);
  if (node) node.addEventListener('input', schedulePreview);
}

/* Attachments */

const attachmentInput = $('compose-attachments');
const attachmentList = $('compose-attachment-list');
const composeStatus = $('compose-status');

function attachmentTotal() {
  return attachments.reduce((sum, item) => sum + item.size, 0);
}

function renderAttachments() {
  attachmentList.textContent = '';
  attachments.forEach((item, index) => {
    const li = element('li', 'chip');
    li.append(element('span', 'chip-name', item.filename), element('span', 'chip-size', byteLabel(item.size)));
    const remove = element('button', 'chip-remove', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', `移除附件 ${item.filename}`);
    remove.addEventListener('click', () => {
      attachments.splice(index, 1);
      renderAttachments();
    });
    li.append(remove);
    attachmentList.append(li);
  });
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

attachmentInput.addEventListener('change', async () => {
  const files = Array.from(attachmentInput.files || []);
  attachmentInput.value = '';
  if (!files.length) return;

  for (const file of files) {
    if (attachments.length >= MAX_ATTACHMENTS) {
      setStatus(composeStatus, LIMIT_MESSAGE, 'is-error');
      break;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setStatus(composeStatus, `${file.name} 超过 10MB。`, 'is-error');
      continue;
    }
    if (attachments.some((item) => item.filename === file.name && item.size === file.size)) {
      setStatus(composeStatus, `${file.name} 已经在附件里了。`, 'is-error');
      continue;
    }
    if (attachmentTotal() + file.size > MAX_ATTACHMENTS_TOTAL) {
      setStatus(composeStatus, `附件合计超过 10MB，${file.name} 未加入。`, 'is-error');
      continue;
    }
    try {
      const contentBase64 = await readAsBase64(file);
      attachments.push({
        filename: file.name,
        contentType: file.type || 'application/octet-stream',
        contentBase64,
        size: file.size,
      });
      setStatus(composeStatus, '');
    } catch (error) {
      setStatus(composeStatus, (error && error.message) || '读取附件失败', 'is-error');
    }
  }
  renderAttachments();
});

function clearAttachments() {
  attachments = [];
  renderAttachments();
}

/* Drafts */

const drawer = $('draft-drawer');
const draftList = $('draft-list');
const draftStatus = $('draft-status');
const drawerToggle = $('compose-drafts');

function setDrawer(open) {
  drawer.hidden = !open;
  drawerToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) loadDrafts();
}

function closeDrawer() {
  if (!drawer || drawer.hidden) return;
  drawer.hidden = true;
  drawerToggle.setAttribute('aria-expanded', 'false');
}

drawerToggle.addEventListener('click', () => setDrawer(drawer.hidden));
$('draft-drawer-close').addEventListener('click', closeDrawer);

function renderDrafts(items) {
  draftList.textContent = '';
  if (!items.length) {
    draftList.append(element('p', 'muted', '草稿箱是空的。'));
    return;
  }
  for (const item of items) {
    const row = element('div', 'draft-item');
    const open = element('button', 'draft-open');
    open.type = 'button';
    open.append(
      element('span', 'draft-subject', item.subject || '（无主题）'),
      element('span', 'draft-meta', `${item.to || '（无收件人）'} · ${clockLabel(item.updatedAt)}`),
    );
    open.addEventListener('click', () => loadDraft(item.id));

    const remove = element('button', 'btn small danger', '删除');
    remove.type = 'button';
    remove.addEventListener('click', () => deleteDraft(item));

    row.append(open, remove);
    draftList.append(row);
  }
}

async function loadDrafts() {
  setStatus(draftStatus, '加载中…');
  try {
    const data = await api('/mail/api/drafts');
    renderDrafts(Array.isArray(data.items) ? data.items : []);
    setStatus(draftStatus, '');
  } catch (error) {
    handleError(draftStatus, error);
  }
}

async function loadDraft(id) {
  setStatus(draftStatus, '正在打开草稿…');
  try {
    const data = await api(`/mail/api/drafts/${encodeURIComponent(id)}`);
    const payload = (data && data.payload) || {};
    $('compose-from').value = payload.from === 'letter' ? 'letter' : 'admin';
    $('compose-to').value = payload.to || '';
    $('compose-cc').value = payload.cc || '';
    $('compose-bcc').value = payload.bcc || '';
    $('compose-subject').value = payload.subject || '';
    $('compose-body').value = payload.body || '';
    if (typeof payload.signature === 'string') $('compose-signature').value = payload.signature;
    if (payload.date) $('compose-date').value = payload.date;
    $('compose-preheader').value = payload.preheader || '';
    draftId = data.id || id;
    clearAttachments();
    setStatus(composeStatus, '草稿已打开；附件不会存入草稿。', 'is-ok');
    closeDrawer();
    refreshPreview();
  } catch (error) {
    handleError(draftStatus, error);
  }
}

async function deleteDraft(item) {
  if (!window.confirm(`删除草稿「${item.subject || '（无主题）'}」？`)) return;
  try {
    await api(`/mail/api/drafts/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    if (draftId === item.id) draftId = '';
    await loadDrafts();
  } catch (error) {
    handleError(draftStatus, error);
  }
}

$('compose-save').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const payload = composePayload();
  if (isComposeEmpty(payload)) {
    setStatus(composeStatus, '空信不用存草稿。', 'is-error');
    return;
  }
  button.disabled = true;
  setStatus(composeStatus, '正在保存草稿…');
  try {
    const body = { payload };
    if (draftId) body.id = draftId;
    const result = await postJson('/mail/api/drafts', body);
    draftId = result.id;
    setStatus(composeStatus, `草稿已保存 · ${clockLabel(result.updatedAt)}`, 'is-ok');
    if (!drawer.hidden) await loadDrafts();
  } catch (error) {
    handleError(composeStatus, error);
  } finally {
    button.disabled = false;
  }
});

/* Sending */

const sendButton = $('compose-send');

function resetComposer() {
  $('compose-to').value = '';
  $('compose-cc').value = '';
  $('compose-bcc').value = '';
  $('compose-subject').value = '';
  $('compose-body').value = '';
  $('compose-preheader').value = '';
  draftId = '';
  clearAttachments();
  refreshPreview();
}

async function sendLetter() {
  const payload = composePayload();
  if (!payload.to) {
    setStatus(composeStatus, '先填收件人。', 'is-error');
    $('compose-to').focus();
    return;
  }
  if (!payload.subject) {
    setStatus(composeStatus, '先填主题。', 'is-error');
    $('compose-subject').focus();
    return;
  }
  if (!payload.body.trim()) {
    setStatus(composeStatus, '先写正文。', 'is-error');
    $('compose-body').focus();
    return;
  }

  const count = countRecipients(payload);
  if (!window.confirm(`将发送给 ${count} 位收件人，确认发送？`)) return;

  sendButton.disabled = true;
  setStatus(composeStatus, '正在发送…');
  try {
    const result = await postJson('/mail/api/send', {
      identity: payload.from,
      to: payload.to,
      cc: payload.cc,
      bcc: payload.bcc,
      subject: payload.subject,
      body: payload.body,
      signature: payload.signature,
      date: payload.date,
      preheader: payload.preheader,
      attachments: attachments.map(({ filename, contentType, contentBase64 }) => ({ filename, contentType, contentBase64 })),
    });
    const messageId = result && result.messageId ? ` · messageId ${result.messageId}` : '';
    setStatus(composeStatus, `已发送${messageId}`, 'is-ok');
    resetComposer();
    loadSent();
  } catch (error) {
    handleError(composeStatus, error);
  } finally {
    sendButton.disabled = false;
  }
}

$('compose-form').addEventListener('submit', (event) => {
  event.preventDefault();
  sendLetter();
});

document.addEventListener('keydown', (event) => {
  if (!sessionReady) return;
  if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return;
  if (appView.hidden || $('view-compose').hidden) return;
  event.preventDefault();
  if (!sendButton.disabled) sendLetter();
});

/* Subscribers */

function cell(text) {
  const td = document.createElement('td');
  td.textContent = text;
  return td;
}

function shortDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || '';
  return date.toISOString().slice(0, 10);
}

const expiryFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function expiryLabel(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return expiryFormatter.format(date);
}

function effectiveStatus(item) {
  if (item.status === 'unsubscribed') return 'unsubscribed';
  if (item.status === 'active' && item.expires_at && Date.parse(item.expires_at) > Date.now()) return 'active';
  return 'expired';
}

const STATUS_LABELS = { active: '有效', expired: '已过期', unsubscribed: '已退订' };

function renderSubscriberSlots(slots) {
  const line = $('subscriber-slots');
  if (!line) return;
  if (!slots || typeof slots !== 'object') {
    line.textContent = '';
    return;
  }
  line.textContent = `名额 ${slots.limit}：有效 ${slots.active} · 待确认 ${slots.pending} · 剩余 ${slots.remaining}`;
}

function renderSubscribers(data) {
  renderSubscriberSlots(data.slots);

  const container = $('subscriber-table');
  container.textContent = '';
  if (!data.items.length) {
    const empty = element('p', 'muted empty', subscriberState.q || subscriberState.status ? '没有符合条件的订阅者。' : '还没有订阅者。');
    container.append(empty);
    return;
  }

  const table = element('table', 'subscribers');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['邮箱', '称呼', '状态', '来源', '到期时间', '加入时间', '操作']) {
    headRow.append(element('th', null, label));
  }
  head.append(headRow);

  const body = document.createElement('tbody');
  for (const item of data.items) {
    const state = effectiveStatus(item);
    const row = document.createElement('tr');
    row.append(cell(item.email), cell(item.name || '—'));

    const statusCell = document.createElement('td');
    const badge = element('span', `badge is-${state}`, STATUS_LABELS[state] || state);
    statusCell.append(badge);
    row.append(statusCell, cell(item.source || 'manual'), cell(expiryLabel(item.expires_at)), cell(shortDate(item.created_at)));

    const actions = element('td', 'actions');
    const toggle = element('button', 'btn small ghost', state === 'active' ? '退订' : '恢复');
    toggle.type = 'button';
    toggle.addEventListener('click', () => changeStatus(item, state, toggle));
    const remove = element('button', 'btn small danger', '删除');
    remove.type = 'button';
    remove.addEventListener('click', () => removeSubscriber(item));
    actions.append(toggle, remove);
    row.append(actions);

    body.append(row);
  }

  table.append(head, body);
  container.append(table);
}

async function loadSubscribers() {
  const token = ++subscriberState.token;
  const line = $('subscriber-status-line');
  setStatus(line, '加载中…');
  try {
    const params = new URLSearchParams({
      page: String(subscriberState.page),
      pageSize: String(subscriberState.pageSize),
    });
    if (subscriberState.q) params.set('q', subscriberState.q);
    if (subscriberState.status) params.set('status', subscriberState.status);
    const data = await api(`/mail/api/subscribers?${params.toString()}`);
    if (token !== subscriberState.token) return;

    renderSubscribers(data);
    const counts = data.counts || { all: 0, active: 0, expired: 0, unsubscribed: 0 };
    const filterNote = subscriberState.q || subscriberState.status ? ` · 当前筛选 ${data.total} 位` : '';
    setStatus(line, `共 ${counts.all} 位 · 有效 ${counts.active} · 已过期 ${counts.expired || 0} · 已退订 ${counts.unsubscribed}${filterNote}`);

    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    $('subscriber-page-label').textContent = `第 ${data.page} / ${pages} 页 · 共 ${data.total} 位`;
    $('subscriber-prev').disabled = data.page <= 1;
    $('subscriber-next').disabled = data.page >= pages;
  } catch (error) {
    if (token !== subscriberState.token) return;
    handleError(line, error);
  }
}

async function changeStatus(item, state, button) {
  const next = state === 'active' ? 'unsubscribed' : 'active';
  const line = $('subscriber-status-line');
  button.disabled = true;
  try {
    await postJson('/mail/api/subscribers/status', { id: item.id, status: next });
    await loadSubscribers();
  } catch (error) {
    if (error && error.status === 409) {
      await loadSubscribers();
      setStatus(line, (error && error.message) || '订阅名额已满，暂时无法恢复这个订阅。', 'is-error');
      return;
    }
    handleError(line, error);
    button.disabled = false;
  }
}

async function removeSubscriber(item) {
  if (!window.confirm(`删除 ${item.email}？此操作不可恢复。`)) return;
  try {
    await api(`/mail/api/subscribers/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    await loadSubscribers();
  } catch (error) {
    handleError($('subscriber-status-line'), error);
  }
}

$('subscriber-search').addEventListener('input', (event) => {
  const value = event.target.value.trim();
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    subscriberState.q = value;
    subscriberState.page = 1;
    loadSubscribers();
  }, 300);
});

$('subscriber-status').addEventListener('change', (event) => {
  subscriberState.status = event.target.value;
  subscriberState.page = 1;
  loadSubscribers();
});

$('subscriber-prev').addEventListener('click', () => {
  subscriberState.page = Math.max(1, subscriberState.page - 1);
  loadSubscribers();
});

$('subscriber-next').addEventListener('click', () => {
  subscriberState.page += 1;
  loadSubscribers();
});

$('subscriber-import-file').addEventListener('change', async (event) => {
  const file = (event.target.files || [])[0];
  event.target.value = '';
  if (!file) return;
  const line = $('subscriber-import-status');
  if (file.size > 2 * 1024 * 1024) {
    setStatus(line, '文件太大了，请拆分成多个较小的文件。', 'is-error');
    return;
  }
  try {
    const text = await file.text();
    $('subscriber-import-text').value = text;
    setStatus(line, `已读取 ${file.name}，确认后点导入。`, 'is-ok');
  } catch {
    setStatus(line, '读不到这个文件。', 'is-error');
  }
});

$('subscriber-import').addEventListener('click', async () => {
  const textarea = $('subscriber-import-text');
  const line = $('subscriber-import-status');
  const button = $('subscriber-import');
  const text = textarea.value;
  if (!text.trim()) {
    setStatus(line, '先粘贴邮箱列表，或选择一个 .csv/.txt 文件。', 'is-error');
    return;
  }

  button.disabled = true;
  setStatus(line, '正在导入…');
  try {
    const result = await postJson('/mail/api/subscribers/import', { text, source: 'import' });
    const invalid = Array.isArray(result.invalid) ? result.invalid : [];
    const full = Number(result.full) || 0;
    const detail = invalid.length ? `；无效 ${invalid.length} 条，例如：${invalid.slice(0, 5).join('、')}` : '';
    const parts = [`新增 ${result.added}`, `跳过 ${result.skipped}`];
    if (full > 0) parts.push(`名额已满未导入 ${full}`);
    parts.push(`无效 ${invalid.length}`);
    setStatus(
      line,
      `${parts.join(' / ')}${detail}`,
      full > 0 ? 'is-error' : result.added ? 'is-ok' : '',
    );
    textarea.value = '';
    subscriberState.page = 1;
    await loadSubscribers();
  } catch (error) {
    handleError(line, error);
  } finally {
    button.disabled = false;
  }
});

/* Sent */

function renderSent(items) {
  const list = $('sent-list');
  list.textContent = '';
  if (!items.length) {
    list.append(element('p', 'muted empty', '还没有发送记录。'));
    return;
  }
  for (const item of items) {
    const row = element('div', 'sent-item');
    const time = element('time', null, clockLabel(item.createdAt));
    time.dateTime = item.createdAt || '';

    const recipients = element('span', 'sent-recipients', item.recipients || '—');
    recipients.title = item.recipients || '';
    const subject = element('span', 'sent-subject', item.subject || '（无主题）');
    subject.title = item.subject || '';

    const statusCell = element('span', `badge ${item.status === 'sent' ? 'active' : 'unsubscribed'}`, item.status === 'sent' ? 'sent' : 'failed');

    row.append(time, recipients, subject, statusCell);

    if (item.status !== 'sent' && item.error) {
      row.append(element('p', 'sent-error', item.error));
    }
    list.append(row);
  }
}

async function loadSent() {
  const line = $('sent-status');
  setStatus(line, '加载中…');
  try {
    const data = await api('/mail/api/sent?limit=30');
    const items = Array.isArray(data.items) ? data.items : [];
    renderSent(items);
    setStatus(line, items.length ? `最近 ${items.length} 封` : '');
  } catch (error) {
    handleError(line, error);
  }
}

$('sent-refresh').addEventListener('click', () => loadSent());

/* Boot */

async function boot() {
  selectView('compose');
  const dateInput = $('compose-date');
  if (dateInput && !dateInput.value) {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    dateInput.value = `${now.getFullYear()}-${month}-${day}`;
  }
  renderAttachments();
  renderPreview(PREVIEW_PLACEHOLDER);

  try {
    await api('/mail/api/session');
    showApp();
    await Promise.all([loadHealth(), loadSubscribers()]);
  } catch (error) {
    if (error && error.status && error.status !== 401) setStatus(loginStatus, error.message, 'is-error');
    showLogin();
  }
}

boot();
