import type { Post, Profile, Home, Projects, Saying, Answerbook, Resume } from '../content';
import { fetchData, fetchOptional, type FetchFailure } from './fetch';
import { node, link, tags, empty, recover, messageFor, filterButtons, isTransportError } from './dom';

function postCard(post: Post) {
  const card = link(`/blog/${post.slug}`, '', 'post-card');
  const meta = node('div', '', 'post-meta'); meta.append(node('span', post.date.replaceAll('-', '.')), node('span', `${post.readingMinutes} MIN READ`));
  const bottom = node('div', '', 'read-link'); bottom.append(tags(post.tags), node('span', '↗'));
  card.append(meta, node('h3', post.title), node('p', post.description), bottom); return card;
}
async function profile() {
  try {
    const data = await fetchData<Profile>('profile');
    document.querySelectorAll<HTMLAnchorElement>('[data-email-link]').forEach((el) => { el.href = `mailto:${data.email}`; if (el.hasAttribute('data-email-text')) el.textContent = data.email; });
    document.querySelectorAll('[data-profile-bio]').forEach((el) => el.textContent = data.bio);
    document.querySelectorAll('[data-profile-tagline]').forEach((el) => el.textContent = data.tagline);
    document.querySelectorAll('[data-social-links]').forEach((target) => {
      target.replaceChildren(...data.socials.map((social) => {
        const element = link(social.url, '', 'social-link'); const image = node('img'); image.src = `/media/assets/icons/${social.id}.svg`; image.alt = ''; image.width = 18; image.height = 18;
        element.append(image, node('span', social.label), node('span', '↗')); return element;
      }));
    });
  } catch (error) {
    document.querySelectorAll('[data-profile-bio], [data-email-text]').forEach((target) => recover(target, profile, error));
  }
}
async function home() {
  const target = document.querySelector('[data-home-intro]'); if (!target) return;
  try { const data = await fetchData<Home>('home'); target.textContent = data.introduction;
    document.querySelector('[data-home-eyebrow]')!.textContent = data.eyebrow;
    document.querySelector('[data-home-status]')!.textContent = data.status;
  } catch (error) { recover(target, home, error); }
}
async function latest() {
  const target = document.querySelector('[data-latest-posts]'); if (!target) return;
  try { const { posts } = await fetchData<{ posts: Post[] }>('posts'); target.replaceChildren(...(posts.length ? posts.slice(0, 3).map(postCard) : [empty('第一篇记录还在路上。')])); }
  catch (error) { recover(target, latest, error); }
}
async function projects() {
  const target = document.querySelector('[data-projects]'); if (!target) return;
  try { const data = await fetchData<Projects>('projects'); target.replaceChildren(...data.items.map((item) => {
    const card = link(item.url, '', 'project-item'); card.append(node('span', item.status, 'project-status'), node('h3', `${item.title} ↗`), node('p', item.description), tags(item.tags)); return card;
  })); if (!data.items.length) target.append(empty('项目记录正在整理。')); }
  catch (error) { recover(target, projects, error); }
}
async function blog() {
  const target = document.querySelector('[data-post-list]'); if (!target) return;
  try {
    const { posts } = await fetchData<{ posts: Post[] }>('posts');
    const allTags = [...new Set(posts.flatMap((post) => post.tags))];
    const query = new URLSearchParams(location.search);
    let selected = allTags.includes(query.get('tag') ?? '') ? query.get('tag')! : '全部';
    const search = document.querySelector<HTMLInputElement>('[data-post-search]')!; search.value = query.get('q') ?? '';
    const filterBox = document.querySelector('[data-post-filters]')!;
    function render() {
      const q = search.value.trim().toLocaleLowerCase();
      const matched = posts.filter((post) => (selected === '全部' || post.tags.includes(selected)) && `${post.title} ${post.description} ${post.tags.join(' ')}`.toLocaleLowerCase().includes(q));
      target!.replaceChildren(...(matched.length ? matched.map(postCard) : [empty(posts.length ? '没有找到匹配的记录，试试其他关键词。' : '第一篇记录还在路上。')]));
      document.querySelector('[data-post-count]')!.textContent = `${matched.length} 篇记录 / ${posts.length} TOTAL`;
      filterButtons(filterBox, allTags, selected, (value) => { selected = value; render(); });
      const url = new URL(location.href); q ? url.searchParams.set('q', search.value) : url.searchParams.delete('q');
      selected === '全部' ? url.searchParams.delete('tag') : url.searchParams.set('tag', selected);
      history.replaceState(null, '', url);
    }
    search.oninput = render; render();
  } catch (error) { recover(target, blog, error); }
}
async function saying() {
  const targets = document.querySelectorAll('[data-saying]'); if (!targets.length) return;
  try {
    const data = await fetchOptional<Saying>('saying');
    if (!data || !data.items.length) return;
    const pick = data.items[Math.floor(Math.random() * data.items.length)];
    targets.forEach((target) => { if (pick) target.textContent = pick; });
  } catch { /* 一言只是点缀，失败时保留默认文案 */ }
}
function contact() {
  const form = document.querySelector<HTMLFormElement>('[data-contact-form]'); if (!form) return;
  const status = form.querySelector<HTMLElement>('[data-contact-status]');
  const button = form.querySelector<HTMLButtonElement>('[type="submit"]');
  const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement | null)?.value.trim() ?? '';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // novalidate keeps our own copy in the status line; reportValidity still runs the native checks first.
    if (!form.reportValidity()) return;
    const label = button?.textContent ?? '发送留言 ↗';
    if (button) { button.disabled = true; button.textContent = '正在发送…'; }
    if (status) status.textContent = '';
    try {
      const response = await fetch('/api/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: field('name'), email: field('email'), message: field('message'), website: field('website') }), signal: AbortSignal.timeout(15000) });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? '留言发送失败，请稍后重试。');
      form.reset();
      if (status) status.textContent = '已发送，我会尽快回复。';
    } catch (error) {
      // A submit carries no kind, so native transport failures are recognised by their shape.
      const kind = (error as FetchFailure | undefined)?.kind;
      const soft = isTransportError(error) || kind === 'timeout' || kind === 'network' || kind === 'parse';
      if (status) status.textContent = soft ? messageFor(error) : error instanceof Error && error.message ? error.message : '留言发送失败，请稍后重试。';
    } finally {
      if (button) { button.disabled = false; button.textContent = label; }
    }
  });
}
function answerbook() {
  const form = document.querySelector<HTMLFormElement>('[data-answerbook-form]'); if (!form) return;
  const input = form.querySelector<HTMLInputElement>('[name="q"]');
  const output = document.querySelector<HTMLElement>('[data-answerbook-answer]');
  const status = document.querySelector<HTMLElement>('[data-answerbook-status]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const question = input?.value.trim() ?? '';
    if (!question) { if (status) status.textContent = '先写下你的问题。'; input?.focus(); return; }
    if (status) status.textContent = '正在翻书…';
    output?.classList.add('is-thinking');
    try {
      const response = await fetch(`/api/answerbook?q=${encodeURIComponent(question)}`, { signal: AbortSignal.timeout(10000) });
      const data = await response.json().catch(() => ({})) as Partial<Answerbook> & { error?: string };
      if (!response.ok || !data.answer) throw new Error(data.error ?? '答案之书暂时沉默了，稍后再试。');
      if (output) { output.textContent = data.answer; output.classList.remove('is-thinking'); output.classList.add('is-revealed'); }
      if (status) status.textContent = '';
    } catch (error) {
      output?.classList.remove('is-thinking');
      const native = error instanceof TypeError || (typeof DOMException !== 'undefined' && error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      const soft = (error as FetchFailure).kind === 'timeout' || (error as FetchFailure).kind === 'network' || (error as FetchFailure).kind === 'parse' || native;
      if (status) status.textContent = soft ? messageFor(error) : error instanceof Error && error.message ? error.message : '答案之书暂时沉默了，稍后再试。';
    }
  });
}
async function resume() {
  const target = document.querySelector('[data-resume]'); if (!target) return;
  try {
    const data = await fetchData<Resume>('resume');
    target.replaceChildren(node('h2', `${data.name} · ${data.title}`), node('p', data.summary, 'resume-summary'));
    const download = data.pdf ? link(`/media/${data.pdf}`, '下载 PDF ↓', 'button') : node('p', 'PDF 简历尚未提供。完整资料整理后会在这里开放下载。', 'empty-state');
    target.append(download);
    for (const [label, entries] of [['工作与项目经历', data.experience], ['教育背景', data.education]] as const) {
      const block = node('section', '', 'resume-block'); block.append(node('h2', label));
      if (!entries.length) block.append(node('p', '资料整理中。', 'muted'));
      for (const entry of entries) { const item = node('div', '', 'timeline-item'); item.append(node('span', entry.period, 'eyebrow'), node('h3', `${entry.title} · ${entry.organization}`), node('p', entry.description)); block.append(item); }
      target.append(block);
    }
    const skills = node('section', '', 'resume-block'); skills.append(node('h2', '技能与工具'), data.skills.length ? tags(data.skills) : node('p', '技能资料整理中。', 'muted')); target.append(skills);
  } catch (error) { recover(target, resume, error); }
}

/** 全站共用初始化：首页/博客/关于/简历等页面共用，缺元素时各函数自行退出。 */
export function initSite() {
  document.querySelector('[data-print]')?.addEventListener('click', () => window.print());
  void Promise.allSettled([profile(), home(), latest(), projects(), blog(), saying(), resume()]);
  answerbook();
  contact();

  const progress = document.querySelector<HTMLElement>('[data-reading-progress]');
  if (progress) {
    let ticking = false;
    const update = () => { const article = document.querySelector<HTMLElement>('[data-article-body]');
      if (article) { const start = article.offsetTop; const range = Math.max(1, article.offsetHeight - window.innerHeight); progress.style.width = `${Math.min(100, Math.max(0, (window.scrollY - start) / range * 100))}%`; }
      ticking = false;
    };
    window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } }, { passive: true });
    window.addEventListener('resize', update); update();
  }
}

initSite();