// The server-rendered shell for mail.icaiming.cn (also served at /mail).
// All behaviour lives in public/mail/desk.js: no inline scripts, so the CSP can stay script-src 'self'.

export function mailPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>信件台 — IC Aiming</title>
<link rel="stylesheet" href="/mail/desk.css">
<script type="module" src="/mail/desk.js"></script>
</head>
<body>
<main class="mail-shell">

  <section class="login-view" id="login-view">
    <form class="login-card" id="login-form">
      <p class="wordmark">IC AIMING</p>
      <h1>信件台</h1>
      <p class="lede">写给订阅者与自己的信。</p>
      <label class="field">
        <span>密码</span>
        <input id="login-password" name="password" type="password" autocomplete="current-password" required>
      </label>
      <label class="checkbox">
        <input id="login-remember" name="remember" type="checkbox">
        <span>记住这台设备</span>
      </label>
      <button class="btn primary" type="submit" id="login-submit">进入</button>
      <p class="status login-status" id="login-status" role="status" aria-live="polite"></p>
    </form>
  </section>

  <section class="app-view" id="app-view" hidden>
    <header class="topbar">
      <span class="wordmark">IC AIMING</span>
      <nav class="tabs" role="tablist" aria-label="信件台分区">
        <button class="tab is-active" type="button" data-tab="compose" role="tab" aria-selected="true" aria-controls="view-compose">写信</button>
        <button class="tab" type="button" data-tab="subscribers" role="tab" aria-selected="false" aria-controls="view-subscribers">订阅者</button>
        <button class="tab" type="button" data-tab="sent" role="tab" aria-selected="false" aria-controls="view-sent">已发送</button>
      </nav>
      <button class="btn ghost" type="button" id="logout-button">退出</button>
    </header>

    <div class="workspace">

      <section class="view compose-view" id="view-compose" data-view="compose" role="tabpanel">
        <div class="compose-grid">
          <form class="compose-form" id="compose-form" novalidate>
            <div class="row two">
              <label class="field">
                <span>发件身份</span>
                <select id="compose-from" name="from">
                  <option value="admin">Aiming</option>
                  <option value="letter">IC Aiming</option>
                </select>
              </label>
              <label class="field">
                <span>日期</span>
                <input id="compose-date" name="date" type="date">
              </label>
            </div>
            <label class="field">
              <span>收件人</span>
              <input id="compose-to" name="to" type="text" placeholder="a@example.com, 某人 &lt;b@example.com&gt;" autocomplete="off" spellcheck="false">
            </label>
            <details class="disclosure" id="compose-copies">
              <summary>抄送 / 密送</summary>
              <div class="disclosure-body row two">
                <label class="field">
                  <span>抄送</span>
                  <input id="compose-cc" name="cc" type="text" autocomplete="off" spellcheck="false">
                </label>
                <label class="field">
                  <span>密送</span>
                  <input id="compose-bcc" name="bcc" type="text" autocomplete="off" spellcheck="false">
                </label>
              </div>
            </details>
            <label class="field">
              <span>主题</span>
              <input id="compose-subject" name="subject" type="text">
            </label>
            <label class="field">
              <span>正文（Markdown）</span>
              <textarea id="compose-body" name="body" rows="14" spellcheck="false"></textarea>
            </label>
            <div class="row two">
              <label class="field">
                <span>署名</span>
                <input id="compose-signature" name="signature" type="text" value="Aiming">
              </label>
              <div class="field">
                <label class="field-label" for="compose-attachments">附件</label>
                <input id="compose-attachments" name="attachments" type="file" multiple aria-describedby="compose-attachment-hint">
                <p class="hint" id="compose-attachment-hint">最多 6 个，单个 ≤10MB，合计 ≤10MB；附件不会存入草稿。</p>
                <ul class="chips" id="compose-attachment-list"></ul>
              </div>
            </div>
            <details class="disclosure" id="compose-preheader-wrap">
              <summary>摘要（preheader）</summary>
              <div class="disclosure-body">
                <label class="field">
                  <span>收件箱里显示的一行摘要</span>
                  <input id="compose-preheader" name="preheader" type="text" maxlength="140">
                </label>
              </div>
            </details>
            <div class="toolbar">
              <button class="btn primary" type="submit" id="compose-send">发送</button>
              <button class="btn" type="button" id="compose-save">存草稿</button>
              <button class="btn ghost" type="button" id="compose-drafts" aria-controls="draft-drawer" aria-expanded="false">草稿箱</button>
              <span class="status" id="compose-status" role="status" aria-live="polite"></span>
            </div>
          </form>

          <aside class="compose-preview" aria-label="信件预览">
            <div class="preview-head">
              <p class="preview-label">预览 · 600px</p>
              <button class="btn ghost small" type="button" id="compose-preview-open">新窗口</button>
            </div>
            <iframe class="preview-frame" id="compose-preview" title="信件预览" sandbox=""></iframe>
            <p class="status" id="compose-preview-status" role="status" aria-live="polite"></p>
          </aside>
        </div>
      </section>

      <section class="view" id="view-subscribers" data-view="subscribers" role="tabpanel" hidden>
        <div class="panel">
          <div class="panel-head">
            <h2>订阅者</h2>
            <a class="btn ghost small" href="/mail/api/subscribers/export" id="subscriber-export" download>
              <span aria-hidden="true">↓</span> 导出 CSV
            </a>
          </div>
          <div class="toolbar">
            <label class="field inline">
              <span>搜索</span>
              <input id="subscriber-search" type="search" placeholder="邮箱或称呼" autocomplete="off">
            </label>
            <label class="field inline">
              <span>状态</span>
              <select id="subscriber-status">
                <option value="">全部</option>
                <option value="active">有效</option>
                <option value="expired">已过期</option>
                <option value="unsubscribed">已退订</option>
              </select>
            </label>
          </div>
          <p class="subscriber-slots" id="subscriber-slots"></p>
          <p class="status" id="subscriber-status-line" role="status" aria-live="polite"></p>
          <div class="table-wrap" id="subscriber-table"></div>
          <div class="pager">
            <button class="btn ghost small" type="button" id="subscriber-prev">上一页</button>
            <span class="muted" id="subscriber-page-label"></span>
            <button class="btn ghost small" type="button" id="subscriber-next">下一页</button>
          </div>
        </div>

        <div class="panel">
          <h2>批量导入</h2>
          <p class="muted">每行一个邮箱，或 <code>email,name</code>；也接受带 <code>email</code> 表头的 CSV。导入的邮箱同样计入 80 个名额，每个默认 30 天有效期。</p>
          <label class="field inline">
            <span>从文件</span>
            <input id="subscriber-import-file" type="file" accept=".csv,.txt,text/csv,text/plain">
          </label>
          <textarea id="subscriber-import-text" rows="6" placeholder="reader@example.com, 读者"></textarea>
          <div class="toolbar">
            <button class="btn primary" type="button" id="subscriber-import">导入</button>
            <span class="status" id="subscriber-import-status" role="status" aria-live="polite"></span>
          </div>
        </div>
      </section>

      <section class="view" id="view-sent" data-view="sent" role="tabpanel" hidden>
        <div class="panel">
          <div class="panel-head">
            <h2>已发送</h2>
            <button class="btn ghost small" type="button" id="sent-refresh">刷新</button>
          </div>
          <p class="status" id="sent-status" role="status" aria-live="polite"></p>
          <div class="sent-list" id="sent-list"></div>
        </div>
      </section>

    </div>

    <aside class="drawer" id="draft-drawer" aria-label="草稿箱" hidden>
      <div class="drawer-head">
        <h2>草稿箱</h2>
        <button class="btn ghost small" type="button" id="draft-drawer-close">关闭</button>
      </div>
      <p class="status" id="draft-status" role="status" aria-live="polite"></p>
      <div class="draft-list" id="draft-list"></div>
    </aside>
  </section>

</main>
</body>
</html>`;
}
