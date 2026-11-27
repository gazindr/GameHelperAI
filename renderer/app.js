'use strict';
/* global cgh */

const LABEL = {
  needs: 'Нужно твоё действие',
  working: 'В работе',
  done: 'Готово',
  error: 'Ошибка',
  idle: 'Ожидает',
};
const AGENT_NAME = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' };
const SHORT = { needs: 'Ждёт тебя', working: 'В работе', done: 'Готово', error: 'Ошибка', idle: 'Ожидает' };

let state = null;
let filter = null;
const expanded = new Set();
const selectedSession = {}; // projectKey → sessionId
const cardHtml = new Map(); // key → последний отрисованный html (чтобы не перезапускать анимации)

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ───────── время ─────────
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
function rel(ts) {
  const d = Math.max(0, Date.now() - ts) / 1000;
  if (d < 45) return 'только что';
  const m = Math.round(d / 60);
  if (m < 60) return `${m} мин назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
  const days = Math.floor(h / 24);
  if (days < 7) return `${days} ${plural(days, 'день', 'дня', 'дней')} назад`;
  return abs(ts);
}
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
function abs(ts) {
  const d = new Date(ts), now = new Date();
  const hm = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const day0 = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day0(now) - day0(d)) / 86400000);
  if (diff === 0) return `сегодня, ${hm}`;
  if (diff === 1) return `вчера, ${hm}`;
  const y = d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${y}, ${hm}`;
}
function full(ts) {
  return new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// ───────── отрисовка ─────────
function matchesFilter(p) {
  if (!filter) return true;
  if (filter === 'needs') return p.status === 'needs' || p.status === 'error';
  return p.status === filter;
}

function render() {
  if (!state) return;
  const c = state.counts;
  const counts = { needs: c.needs + c.error, working: c.working, done: c.done };
  for (const k of ['needs', 'working', 'done']) {
    $('c-' + k).textContent = counts[k];
    const tile = document.querySelector(`.stat[data-filter="${k}"]`);
    tile.classList.toggle('has', counts[k] > 0);
    tile.classList.toggle('active', filter === k);
  }
  // уведомлялка на плитке «Готово»: сколько проектов с готовым, которое ещё не открывал
  const nu = c.unseen || 0;
  $('n-done').hidden = !nu;
  $('n-done').textContent = nu;
  $('n-done').title = nu ? `Не смотрел: ${nu} ${plural(nu, 'проект', 'проекта', 'проектов')}` : '';

  const n = state.projects.length;
  $('subtitle').textContent = n ? `${n} ${plural(n, 'проект', 'проекта', 'проектов')}` : 'Сессии Claude Code';
  $('list-title').textContent = filter ? `${LABEL[filter === 'needs' ? 'needs' : filter]}` : 'Проекты';

  document.querySelectorAll('[data-setting]').forEach(inp => { inp.checked = !!state.settings[inp.dataset.setting]; });

  renderMonitors();

  const list = $('list');
  const visible = state.projects.filter(matchesFilter);
  $('empty').hidden = n > 0;

  const keep = new Set(visible.map(p => p.key));
  for (const el of [...list.children]) {
    if (!keep.has(el.dataset.key)) { cardHtml.delete(el.dataset.key); el.remove(); }
  }

  visible.forEach((p, i) => {
    let el = list.querySelector(`.card[data-key="${CSS.escape(p.key)}"]`);
    const html = cardInner(p);
    const cls = cardClass(p);
    if (!el) {
      el = document.createElement('div');
      el.dataset.key = p.key;
      el.className = cls;
      el.innerHTML = html;
      cardHtml.set(p.key, html);
    } else {
      if (el.className.replace(/\s*flash/, '') !== cls) el.className = cls;
      if (cardHtml.get(p.key) !== html) { el.innerHTML = html; cardHtml.set(p.key, html); }
    }
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
  });
  updateTimes();
}

// ───────── мониторы (закреплены сверху) ─────────
const MON_LABEL = { ok: 'Доступно', wait: 'Ждём', login: 'Нужен вход', alert: 'Внимание', error: 'Ошибка', checking: 'Проверяю…', paused: 'Пауза' };
let monHtml = '';

function renderMonitors() {
  const mons = state.monitors || [];
  const html = mons.map(m => {
    const items = (m.items || []).map(i => `<span class="chip c-${i.state}"><b></b>${esc(i.label)} · ${esc(i.text)}</span>`).join('');
    const acts = m.actions || [];
    const canLogin = acts.includes('login');
    const canCheck = acts.includes('check');
    const yandex = !m.type || m.type === 'yandex-moderation';
    return `
      <div class="mon m-${esc(m.state)}" data-id="${esc(m.id)}">
        <div class="radar"><i></i><b></b></div>
        <div class="mon-body">
          <div class="mon-row1">
            <span class="mon-title">${esc(m.title || m.id)}</span>
            ${m.subtitle ? `<span class="mon-sub">${esc(m.subtitle)}</span>` : ''}
            <span class="mon-state">${esc((m.labels && m.labels[m.state]) || MON_LABEL[m.state] || m.state)}</span>
          </div>
          <div class="mon-text">${esc(m.text || '')}</div>
          ${items ? `<div class="mon-items">${items}</div>` : ''}
          <div class="mon-meta">
            ${m.via === 'chrome' ? '<span class="via">через Chrome</span> · ' : ''}
            ${m.checkedAt ? `проверено <span data-rel="${m.checkedAt}"></span>` : 'ещё не проверялось'}
            ${m.state === 'checking' && m.via === 'chrome' ? ' · Chrome проверит в течение минуты' : ''}
            ${m.nextAt && m.state !== 'checking' && m.state !== 'paused' ? ` · следующая в <span data-clock="${m.nextAt}"></span>` : ''}
          </div>
        </div>
        <div class="mon-actions">
          ${acts.includes('ack') ? `<button class="btn small" data-mact="monitor-ack" title="Отметить, что видел: монитор снова будет ждать нового">Понятно</button>` : ''}
          ${acts.includes('open') ? `<button class="btn small-plain" data-mact="monitor-open" title="Открыть страницу в окне программы — посмотреть или войти на сайт">Открыть</button>` : ''}
          ${canLogin && !yandex && m.state === 'login' ? `<button class="btn small" data-mact="monitor-login">Войти</button>` : ''}
          ${canCheck ? `<button class="icon-btn" data-mact="monitor-check" title="Проверить сейчас"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg></button>` : ''}
          ${canLogin && yandex && m.via !== 'chrome' && m.state === 'login' ? `<button class="btn small" data-mact="monitor-login">Войти</button>` : ''}
          ${canLogin && yandex && m.via !== 'chrome' && m.builtin ? `<button class="btn small" data-mact="chrome-setup">Через Chrome</button>` : ''}
          ${canLogin && m.via === 'chrome' && m.state === 'login' ? `<button class="btn small" data-mact="monitor-login">Войти в Chrome</button>` : ''}
          ${m.via === 'chrome' && m.state === 'paused' ? `<button class="btn small" data-mact="chrome-setup">Проверить Chrome</button>` : ''}
          ${acts.includes('edit') ? `<button class="icon-btn" data-mact="monitor-edit" title="Изменить монитор"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/></svg></button>` : ''}
          <button class="icon-btn" data-mact="monitor-remove" title="Убрать монитор"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>
      </div>`;
  }).join('');
  if (html !== monHtml) { $('monitors').innerHTML = html; monHtml = html; }
  $('monitors').hidden = !mons.length;
}

$('monitors').addEventListener('click', e => {
  const b = e.target.closest('[data-mact]');
  const mon = e.target.closest('.mon');
  if (!b || !mon) return;
  if (b.dataset.mact === 'monitor-remove' && !confirm('Убрать этот монитор?')) return;
  if (b.dataset.mact === 'chrome-setup') return openChromeSheet();
  if (b.dataset.mact === 'monitor-edit') return openMonSheet(mon.dataset.id);
  cgh.action({ type: b.dataset.mact, id: mon.dataset.id });
});

// ───────── подключение расширения в Chrome ─────────
let chHtml = '';
let chCopied = false;

function renderChromeSheet() {
  if ($('chrome-sheet').hidden || !state) return;
  const b = state.bridge || {};
  const mon = (state.monitors || []).find(m => m.via === 'chrome');
  let html;
  if (b.connected) {
    html = `
      <div class="linked-card"><span class="big-dot"></span><div><b>Расширение на связи</b><br>
        <span>${mon && mon.checkedAt ? 'последняя проверка ' + esc(abs(mon.checkedAt)) : 'первая проверка — в течение минуты'}</span></div></div>
      <p class="hint" style="margin-top:0">Проверки идут в твоём Chrome под твоим входом в Яндекс. Chrome должен быть запущен:
        если он закрыт, монитор встанет на паузу и сам продолжит, когда Chrome откроется.</p>
      <div class="actions"><button class="btn primary" data-ch="close">Готово</button></div>`;
  } else {
    html = `
      <div class="steps">
        <div class="step cur"><span class="step-n">1</span><div class="step-body">
          <p>Открой страницу расширений Chrome:</p>
          <button class="btn" data-ch="extensions">Открыть chrome://extensions</button>
        </div></div>
        <div class="step cur"><span class="step-n">2</span><div class="step-body">
          <p>Справа сверху включи <b>«Режим разработчика»</b>.</p>
        </div></div>
        <div class="step cur"><span class="step-n">3</span><div class="step-body">
          <p>Нажми <b>«Загрузить распакованное расширение»</b> и выбери эту папку:</p>
          <div class="pathbox"><code>${esc(b.extDir || '')}</code></div>
          <div class="actions" style="margin-top:8px">
            <button class="btn" data-ch="copy">${chCopied ? 'Скопировано ✓' : 'Скопировать путь'}</button>
            <button class="btn" data-ch="folder">Открыть папку</button>
          </div>
        </div></div>
        <div class="step"><span class="step-n">4</span><div class="step-body">
          <div class="wait-line" style="margin-top:2px"><span class="spinner"></span>Жду, когда расширение выйдет на связь…</div>
        </div></div>
      </div>
      <div class="hint">Расширение только читает статус черновиков в консоли Яндекс Игр и передаёт его в эту программу.
        Ничего не отправляет на модерацию и ничего не меняет.</div>`;
  }
  if (html !== chHtml) { $('chrome-body').innerHTML = html; chHtml = html; }
}

function openChromeSheet() { chHtml = ''; chCopied = false; $('chrome-sheet').hidden = false; renderChromeSheet(); }
function closeChromeSheet() { $('chrome-sheet').hidden = true; }
$('chrome-close').addEventListener('click', closeChromeSheet);
$('chrome-sheet').addEventListener('click', e => { if (e.target === $('chrome-sheet')) closeChromeSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeChromeSheet(); });
$('chrome-body').addEventListener('click', e => {
  const b = e.target.closest('[data-ch]');
  if (!b) return;
  const act = b.dataset.ch;
  if (act === 'close') return closeChromeSheet();
  if (act === 'extensions') cgh.action({ type: 'chrome-open-extensions' });
  if (act === 'folder') cgh.action({ type: 'chrome-open-folder' });
  if (act === 'copy') { cgh.action({ type: 'chrome-copy-path' }); chCopied = true; chHtml = ''; renderChromeSheet(); }
});

function cardClass(p) {
  const seenDone = p.status === 'done' && !p.unseen;
  const allEnded = p.sessions.every(s => s.ended);
  return ['card', 's-' + p.status, p.unseen ? 'unseen' : '', seenDone ? 'seen-done' : '',
    allEnded && (p.status === 'idle' || seenDone) ? 'dim' : '']
    .filter(Boolean).join(' ');
}

function cardInner(p) {
  const open = expanded.has(p.key);
  const sessionsCount = p.sessions.length;
  const meta = [];
  if (p.activity && p.activity.text) {
    meta.push(`<span class="activity"><span class="dots"><b></b><b></b><b></b></span><span>${esc(p.activity.text)}</span></span>`);
  }
  else if (p.title) {
    meta.push(`<span class="stitle">${esc(p.title)}</span>`);
  }
  const ag = [...new Set(p.sessions.map(s => s.agent).filter(a => a && a !== 'claude'))];
  for (const a of ag) meta.push(`<span class="agent-pill">${a === 'codex' ? 'Codex' : a === 'cursor' ? 'Cursor' : esc(a)}</span>`);
  if (p.muted) meta.push('<span class="muted-ico" title="Уведомления выключены"><svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-9.3-5M6 8c0 7-3 9-3 9h13M13.7 21a2 2 0 0 1-3.4 0M3 3l18 18"/></svg></span>');
  if (sessionsCount > 1) {
    meta.push(`<span class="count">${sessionsCount} ${plural(sessionsCount, 'сессия', 'сессии', 'сессий')}</span>`);
  }
  return `
    ${p.unseen ? `<span class="notif" title="Готово, ещё не смотрел${p.unseenCount > 1 ? ` (${p.unseenCount} ${plural(p.unseenCount, 'сессия', 'сессии', 'сессий')})` : ''}">${p.unseenCount > 1 ? p.unseenCount : ''}</span>` : ''}
    <div class="card-main" data-act="toggle">
      <div class="light"><span class="ring"></span><span class="dot"></span></div>
      <div class="body">
        <div class="row1">
          <span class="name">${esc(p.name)}</span>
          <span class="time" data-rel="${p.updatedAt}"></span>
        </div>
        <div class="row2">
          <span class="badge">${LABEL[p.status] || p.status}</span>
          ${p.unseen ? '<span class="new-pill">НОВОЕ</span>' : ''}
          <span class="date" data-abs="${p.updatedAt}"></span>
        </div>
        ${p.text ? `<div class="text">${esc(p.text)}</div>` : ''}
        <div class="meta">${meta.join('')}</div>
      </div>
    </div>
    ${open ? details(p) : ''}`;
}

// ───────── короткий markdown для ответа Claude ─────────
function inlineMd(t) {
  return esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
}
const LIST_RE = /^\s*([-*•]|\d+[.)])\s+/;
function md(text) {
  const out = [];
  // блоки кода прячем от разбиения на абзацы
  const code = [];
  const src = String(text || '').replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, c) => `\n\n@@CODE${code.push(c.trim()) - 1}@@\n\n`);
  for (const b of src.split(/\n{2,}/)) {
    const t = b.trim();
    if (!t) continue;
    const cm = t.match(/^@@CODE(\d+)@@$/);
    if (cm) { out.push(`<pre>${esc(code[+cm[1]])}</pre>`); continue; }
    const lines = t.split('\n');
    if (/^\|.*\|$/.test(lines[0])) { out.push(`<pre>${esc(t)}</pre>`); continue; }
    // абзац может начинаться обычной строкой и продолжаться списком — разбиваем на куски
    let para = [], items = [], ordered = false;
    const flushP = () => { if (para.length) out.push(`<p>${para.join('<br>')}</p>`); para = []; };
    const flushL = () => {
      const tag = ordered ? 'ol' : 'ul';
      if (items.length) out.push(`<${tag}>${items.map(i => `<li>${inlineMd(i)}</li>`).join('')}</${tag}>`);
      items = [];
    };
    for (const l of lines) {
      if (LIST_RE.test(l)) { flushP(); if (!items.length) ordered = /^\s*\d/.test(l); items.push(l.replace(LIST_RE, '')); }
      else if (items.length && /^\s{2,}\S/.test(l)) items[items.length - 1] += ' ' + l.trim();
      else { flushL(); para.push(/^#{1,6}\s/.test(l) ? `<b>${inlineMd(l.replace(/^#+\s*/, ''))}</b>` : inlineMd(l)); }
    }
    flushP(); flushL();
  }
  return out.join('');
}

const moreOpen = new Set();   // projectKey → показаны «Подробнее»
const fullReply = new Set();  // sessionId → показан весь ответ

function details(p) {
  const sel = p.sessions.find(s => s.id === selectedSession[p.key]) || p.sessions[0];
  const parts = [];
  const more = moreOpen.has(p.key);

  // действие: загрузить билд на площадку
  if (sel.action && sel.action.type === 'upload') {
    parts.push(`
      <div class="todo">
        <div class="todo-text"><b>${sel.action.platform ? esc(sel.action.platform) : 'Загрузка билда'}</b>
          ${sel.action.build ? `<span>${esc(sel.action.build)}</span>` : ''}</div>
        <div class="todo-actions">
          ${sel.action.build ? `<button class="btn" data-act="open-build" data-path="${esc(sel.action.build)}">Папка билда</button>` : ''}
          <button class="btn go" data-act="upload-done" data-id="${esc(sel.id)}">Загрузил ✓</button>
        </div>
      </div>`);
  }

  // ответ Claude — главное, что видно в раскрытой карточке
  const showAnswer = sel.status !== 'working' && !!(sel.answer || sel.reply);
  if (showAnswer) {
    const short = sel.answer;
    const fullOn = fullReply.has(sel.id);
    const text = short && !fullOn ? short : (sel.reply || short);
    const clamp = !short && !fullOn && text.length > 420;
    parts.push(`<div class="answer${clamp ? ' clamp' : ''}">${md(text)}</div>`);
    if ((short && sel.reply && sel.reply !== short) || clamp || (fullOn && !short)) {
      parts.push(`<button class="link" data-act="full-reply" data-id="${esc(sel.id)}">${fullOn ? 'Свернуть' : 'Весь ответ'}</button>`);
    }
  } else if (sel.prompt) {
    parts.push(`<div class="section-label">Задача</div><div class="prompt">${esc(sel.prompt)}</div>`);
  }

  const agentName = AGENT_NAME[sel.agent] || 'Claude';
  // «Сделал» — только когда просили что-то сделать; на вопрос или выбор надо ответить в самом чате
  const isQuestion = /^(Реши|Решить|Выбери|Ответь|Вопрос|Скажи|Подтверди|Нужно разрешение|Разреши)/i.test(sel.text || '') || /\?\s*$/.test(sel.text || '');
  if (sel.status === 'needs' && !isQuestion && !(sel.action && sel.action.type === 'upload')) {
    // агент попросил что-то сделать — отметить, что сделал (и при желании сразу сказать ему)
    parts.push(`
      <div class="todo">
        <div class="todo-text"><b>Сделал, что просил ${esc(agentName)}?</b>
          <span>${sel.openable ? `«→ ${esc(agentName)}» откроет ${sel.agent === 'cursor' ? 'проект' : 'сессию'}, «Сделал» уже будет в буфере: Ctrl+V и Enter` : 'Карточка перестанет ждать тебя'}</span></div>
        <div class="todo-actions">
          ${sel.openable ? `<button class="btn" data-act="user-done" data-tell="1" data-id="${esc(sel.id)}">Сделал → ${esc(agentName)}</button>` : ''}
          <button class="btn go" data-act="user-done" data-id="${esc(sel.id)}">Сделал ✓</button>
        </div>
      </div>`);
  }

  const n = p.sessions.length;
  parts.push(`
    <div class="actions">
      ${sel.openable ? `<button class="btn primary" data-act="open-claude" data-id="${esc(sel.id)}">
        <svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>
        Открыть в ${esc(agentName)}</button>` : ''}
      <button class="btn" data-act="open-folder">
        <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        Папка
      </button>
      <button class="btn ghost more" data-act="more">${more ? 'Скрыть' : 'Подробнее'}${n > 1 ? ` · ${n} ${plural(n, 'сессия', 'сессии', 'сессий')}` : ''}</button>
    </div>`);

  if (more) {
    if (showAnswer && sel.prompt) {
      parts.push(`<div class="section-label gap">Последняя задача</div><div class="prompt">${esc(sel.prompt)}</div>`);
    }
    if (n > 1) {
      parts.push(`<div class="section-label gap">Сессии</div><div class="sessions">${p.sessions.map(s => `
        <div class="sess c-${s.status} ${s.id === sel.id ? 'sel' : ''}" data-act="select" data-id="${esc(s.id)}">
          <span class="sd"></span>
          <span class="st">${s.title ? `<b>${esc(s.title)}</b> · ` : ''}${esc(SHORT[s.status])} · ${esc(s.text)}</span>
          <span class="stime" data-rel="${s.updatedAt}"></span>
          <button class="x" data-act="remove-session" data-id="${esc(s.id)}" title="Убрать сессию">×</button>
        </div>`).join('')}</div>`);
    }
    const hist = sel.history || [];
    if (hist.length) {
      parts.push(`<div class="section-label gap">История</div><div class="timeline">${hist.slice(0, 12).map(h => `
        <div class="ev c-${h.status}">
          <div class="ev-head"><span class="ev-label">${esc(SHORT[h.status] || h.status)}</span><span class="ev-time" title="${esc(full(h.t))}" data-abs="${h.t}"></span></div>
          <div class="ev-text">${esc(h.text)}</div>
        </div>`).join('')}</div>`);
    }
    parts.push(`
      <div class="actions">
        <button class="btn" data-act="toggle-mute">
          <svg viewBox="0 0 24 24">${p.muted
            ? '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/>'
            : '<path d="M18 8a6 6 0 0 0-9.3-5M6 8c0 7-3 9-3 9h13M13.7 21a2 2 0 0 1-3.4 0M3 3l18 18"/>'}</svg>
          ${p.muted ? 'Включить уведомления' : 'Без уведомлений'}
        </button>
        <button class="btn ghost" data-act="remove-project">
          <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>
          Убрать из списка
        </button>
      </div>
      <div class="path">${esc(p.path || '')} · сессия ${esc(sel.id.slice(0, 8))}, начата ${esc(abs(sel.startedAt))}</div>`);
  }
  return `<div class="details">${parts.join('')}</div>`;
}

function updateTimes() {
  document.querySelectorAll('[data-rel]').forEach(el => { el.textContent = rel(+el.dataset.rel); el.title = full(+el.dataset.rel); });
  document.querySelectorAll('[data-abs]').forEach(el => { el.textContent = abs(+el.dataset.abs); });
  document.querySelectorAll('[data-clock]').forEach(el => {
    el.textContent = new Date(+el.dataset.clock).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  });
}

// ───────── события ─────────
$('list').addEventListener('click', e => {
  const card = e.target.closest('.card');
  if (!card) return;
  const key = card.dataset.key;
  const p = state.projects.find(x => x.key === key);
  if (!p) return;
  const actEl = e.target.closest('[data-act]');
  const act = actEl && actEl.dataset.act;
  if (act === 'remove-session') {
    e.stopPropagation();
    cgh.action({ type: 'remove-session', id: actEl.dataset.id });
  } else if (act === 'select') {
    selectedSession[key] = actEl.dataset.id;
    cardHtml.delete(key); render();
  } else if (act === 'open-claude') {
    cgh.action({ type: 'open-claude', id: actEl.dataset.id }).then(r => { if (r && r.ok === false) alert(r.error); });
  } else if (act === 'upload-done') {
    cgh.action({ type: 'upload-done', id: actEl.dataset.id });
  } else if (act === 'user-done') {
    cgh.action({ type: 'user-done', id: actEl.dataset.id, tell: !!actEl.dataset.tell }).then(r => { if (r && r.error) alert(r.error); });
  } else if (act === 'open-build') {
    cgh.action({ type: 'open-folder', path: actEl.dataset.path });
  } else if (act === 'more') {
    if (moreOpen.has(key)) moreOpen.delete(key); else moreOpen.add(key);
    cardHtml.delete(key); render();
  } else if (act === 'full-reply') {
    const id = actEl.dataset.id;
    if (fullReply.has(id)) fullReply.delete(id); else fullReply.add(id);
    cardHtml.delete(key); render();
  } else if (act === 'open-folder') {
    cgh.action({ type: 'open-folder', path: p.path });
  } else if (act === 'toggle-mute') {
    cgh.action({ type: 'toggle-mute', key });
  } else if (act === 'remove-project') {
    cgh.action({ type: 'remove-project', key });
  } else if (act === 'toggle') {
    if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
    if (p.unseen) cgh.action({ type: 'mark-seen', ids: p.sessions.filter(s => s.unseen).map(s => s.id) });
    cardHtml.delete(key); render();
  }
});

document.querySelectorAll('.stat').forEach(btn => btn.addEventListener('click', () => {
  filter = filter === btn.dataset.filter ? null : btn.dataset.filter;
  render();
}));

$('btn-seen').addEventListener('click', () => cgh.action({ type: 'mark-all-seen' }));
$('btn-settings').addEventListener('click', e => { e.stopPropagation(); $('settings').hidden = !$('settings').hidden; });
document.addEventListener('click', e => { if (!e.target.closest('#settings')) $('settings').hidden = true; });
document.querySelectorAll('[data-setting]').forEach(inp => inp.addEventListener('change', () => {
  cgh.action({ type: 'set-setting', key: inp.dataset.setting, value: inp.checked });
}));

// ───────── Telegram ─────────
const PLANE = '<svg viewBox="0 0 24 24"><path d="M21.5 3.5L2.8 10.7c-.9.4-.9 1.6.1 1.9l4.6 1.5 1.8 5.6c.3.8 1.3 1 1.9.4l2.6-2.5 4.9 3.6c.7.5 1.7.1 1.9-.7l3-15.2c.2-1-.8-1.8-1.7-1.4z"/></svg>';
let tgHtml = '';
let tgMsg = null; // { ok, text } — результат последнего действия

function renderTelegram() {
  const t = (state && state.telegram) || { configured: false };
  const dot = $('tg-dot');
  dot.hidden = !t.configured;
  dot.classList.toggle('warn', t.configured && (!t.linked || !!t.error));
  if ($('tg-sheet').hidden) return;

  let html;
  const msg = tgMsg ? `<div class="${tgMsg.ok ? 'ok-line' : 'err'}">${esc(tgMsg.text)}</div>` : '';
  if (!t.configured) {
    html = `
      <div class="steps">
        <div class="step cur"><span class="step-n">1</span><div class="step-body">
          <p>Открой <b>@BotFather</b> в Telegram, отправь <code>/newbot</code> и придумай боту имя и адрес (на <code>bot</code>).</p>
          <button class="btn" data-tg="botfather">${PLANE} Открыть @BotFather</button>
        </div></div>
        <div class="step cur"><span class="step-n">2</span><div class="step-body">
          <p>BotFather пришлёт токен вида <code>1234567890:AAH…</code>. Скопируй его и вставь сюда:</p>
          <div class="field"><input id="tg-token" type="password" placeholder="Токен бота" spellcheck="false" autocomplete="off"><button class="btn primary" data-tg="save">Подключить</button></div>
          ${msg}
        </div></div>
        <div class="step"><span class="step-n">3</span><div class="step-body"><p>Нажмёшь Start у своего бота — и готово.</p></div></div>
      </div>
      <div class="hint">Токен хранится только на этом компьютере, зашифрованным средствами Windows.</div>`;
  } else if (!t.linked) {
    html = `
      <div class="steps">
        <div class="step done"><span class="step-n">✓</span><div class="step-body"><p>Бот <b>@${esc(t.username)}</b> подключён.</p></div></div>
        <div class="step cur"><span class="step-n">2</span><div class="step-body">
          <p>Открой бота и нажми <b>Start</b> — программа сама привяжет твой чат.</p>
          <button class="btn primary" data-tg="open">${PLANE} Открыть @${esc(t.username)}</button>
          <div class="wait-line"><span class="spinner"></span>Жду, когда ты нажмёшь Start…</div>
          ${t.error ? `<div class="err">${esc(t.error)}</div>` : ''}
        </div></div>
      </div>
      <div class="actions"><button class="btn ghost danger" data-tg="disconnect">Отключить бота</button></div>`;
  } else {
    const p = t.prefs || {};
    const tg = (key, label) => `<label class="toggle"><span>${label}</span><input type="checkbox" data-tgpref="${key}" ${p[key] ? 'checked' : ''}><i></i></label>`;
    html = `
      <div class="linked-card"><span class="big-dot"></span><div><b>@${esc(t.username)}</b> → ${esc(t.chatName || 'твой чат')}<br><span>${t.lastSentAt ? 'последнее сообщение ' + esc(abs(t.lastSentAt)) : 'сообщений ещё не было'}</span></div></div>
      <div class="group-label">Что присылать</div>
      ${tg('done', 'Claude закончил задачу')}
      ${tg('needs', 'Claude ждёт моего действия или ответа')}
      ${tg('monitors', 'Мониторы (модерация и другие проверки)')}
      ${tg('awayOnly', 'Только когда я отошёл от компьютера (5+ мин)')}
      ${p.awayOnly ? `<div class="hint">Пока ты за компьютером, сообщения копятся и уходят, когда отойдёшь. Неактуальное (уже открыл проект или ответил) не придёт.${t.deferred ? ` <b>Отложено: ${t.deferred}</b>` : ''}</div>` : ''}
      ${t.error ? `<div class="err">${esc(t.error)}</div>` : ''}
      ${msg}
      <div class="actions">
        <button class="btn" data-tg="test">${PLANE} Отправить тестовое</button>
        <button class="btn ghost danger" data-tg="disconnect">Отключить</button>
      </div>
      <div class="hint">В боте работает команда <code>/status</code> — сводка по всем проектам.</div>`;
  }
  if (html !== tgHtml) { $('tg-body').innerHTML = html; tgHtml = html; }
}

function openTelegram() { tgMsg = null; tgHtml = ''; $('tg-sheet').hidden = false; renderTelegram(); const i = $('tg-token'); if (i) i.focus(); }
function closeTelegram() { $('tg-sheet').hidden = true; }

$('btn-tg').addEventListener('click', openTelegram);
$('tg-close').addEventListener('click', closeTelegram);
$('tg-sheet').addEventListener('click', e => { if (e.target === $('tg-sheet')) closeTelegram(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTelegram(); });

$('tg-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-tg]');
  if (!b) return;
  const act = b.dataset.tg;
  if (act === 'botfather') return cgh.action({ type: 'tg-open-botfather' });
  if (act === 'open') return cgh.action({ type: 'tg-open-link' });
  if (act === 'save') {
    const token = $('tg-token').value;
    b.disabled = true; b.textContent = 'Проверяю…';
    const r = await cgh.action({ type: 'tg-set-token', token });
    tgMsg = r && r.ok ? null : { ok: false, text: (r && r.error) || 'Не получилось' };
    tgHtml = ''; renderTelegram();
    if (r && r.ok) cgh.action({ type: 'tg-open-link' });
    return;
  }
  if (act === 'test') {
    b.disabled = true;
    const r = await cgh.action({ type: 'tg-test' });
    tgMsg = r && r.ok ? { ok: true, text: 'Отправил — проверь Telegram' } : { ok: false, text: (r && r.error) || 'Не получилось' };
    tgHtml = ''; renderTelegram();
    return;
  }
  if (act === 'disconnect' && confirm('Отключить Telegram-бота? Токен будет удалён из программы.')) {
    tgMsg = null;
    cgh.action({ type: 'tg-disconnect' });
  }
});
$('tg-body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'tg-token') { const b = $('tg-body').querySelector('[data-tg="save"]'); if (b) b.click(); }
});
$('tg-body').addEventListener('change', e => {
  const inp = e.target.closest('[data-tgpref]');
  if (inp) cgh.action({ type: 'tg-pref', key: inp.dataset.tgpref, value: inp.checked });
});

// ───────── обновление программы ─────────
const UP_ICON = '<svg viewBox="0 0 24 24"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>';
let upHtml = '';
let upVerHtml = '';
let upNotes = false;

function newerVer(a, b) {
  const p = v => String(v).replace(/^v/, '').split('.').map(Number);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

function updateBanner(u) {
  if (!u || (u.dismissed && u.status === 'available')) return '';
  const row = (icon, title, sub, actions) => `
    <div class="up-row">
      <div class="up-icon${icon}">${UP_ICON}</div>
      <div class="up-text"><div class="up-title">${title}</div>${sub}</div>
      ${actions ? `<div class="up-actions">${actions}</div>` : ''}
    </div>`;
  if (u.status === 'available') {
    const notesBtn = u.notes ? ` · <button class="link" data-up="notes">${upNotes ? 'скрыть' : 'что нового'}</button>` : '';
    return row('', `Есть новая версия ${esc(u.latest)}. Обновить?`,
      `<div class="up-sub">Сейчас стоит ${esc(u.current)}${notesBtn}</div>`,
      '<button class="btn ghost-plain" data-up="later">Позже</button><button class="btn up-go" data-up="install">Обновить</button>') +
      (upNotes && u.notes ? `<div class="answer up-notes">${md(u.notes)}</div>` : '');
  }
  if (u.status === 'downloading') {
    const pct = u.progress == null ? null : Math.round(u.progress * 100);
    return row(' spin', `Скачиваю версию ${esc(u.latest)}${pct == null ? '…' : ` · ${pct}%`}`,
      `<div class="up-bar"><i class="${pct == null ? 'indet' : ''}" style="width:${pct == null ? 30 : pct}%"></i></div>`);
  }
  if (u.status === 'installing') {
    return row(' spin', `Устанавливаю версию ${esc(u.latest)}…`, '<div class="up-sub">Программа сама перезапустится</div>');
  }
  if (u.status === 'error' && u.latest && newerVer(u.latest, u.current)) {
    return row('', `Не получилось обновиться до ${esc(u.latest)}`, `<div class="up-sub">${esc(u.error)}</div>`,
      (u.pageUrl ? '<button class="btn ghost-plain" data-up="page">На GitHub</button>' : '') +
      '<button class="btn up-go" data-up="install">Ещё раз</button>');
  }
  return '';
}

function renderUpdate() {
  const u = state && state.update;
  const html = updateBanner(u);
  if (html !== upHtml) {
    upHtml = html;
    const box = $('update');
    box.innerHTML = html;
    box.className = 'update' + (u && u.status === 'error' ? ' u-error' : '');
    box.hidden = !html;
  }
  // строка версии в настройках
  let ver = '';
  if (u) {
    const st = {
      checking: 'проверяю…',
      uptodate: 'последняя',
      available: `есть ${esc(u.latest)}`,
      downloading: 'скачиваю…',
      installing: 'устанавливаю…',
      error: u.configured ? 'не удалось проверить' : 'обновления не настроены',
    }[u.status] || '';
    const canCheck = u.configured && !['checking', 'downloading', 'installing'].includes(u.status);
    ver = `<span title="${esc(u.status === 'error' ? u.error : '')}">Версия ${esc(u.current)}${st ? ' · ' + st : ''}</span>` +
      (canCheck ? '<button class="link" data-up="check">Проверить</button>' : '');
  }
  if (ver !== upVerHtml) { upVerHtml = ver; $('version-row').innerHTML = ver; }
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-up]');
  if (!b) return;
  e.stopPropagation();
  const act = b.dataset.up;
  if (act === 'install') { b.disabled = true; cgh.action({ type: 'update-install' }); }
  if (act === 'later') cgh.action({ type: 'update-dismiss' });
  if (act === 'check') cgh.action({ type: 'update-check' });
  if (act === 'page') cgh.action({ type: 'update-open-page' });
  if (act === 'notes') { upNotes = !upNotes; upHtml = ''; renderUpdate(); }
});

// ───────── площадки: вход и автозагрузка ─────────
let pfHtml = '';
let pfMsg = {}; // id → { ok, text }
const PF_STATE = { ok: 'вход есть', login: 'нужен вход', checking: 'проверяю…', error: 'ошибка' };

function renderPlatforms() {
  const list = (state && state.platforms) || [];
  if ($('pf-sheet').hidden) return;
  const focused = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.pfurl;
  if (focused) return; // не перерисовываем, пока пользователь вводит адрес
  const rows = list.map(p => {
    const l = p.login || {};
    const st = l.state ? `<span class="pf-st s-${esc(l.state)}">${esc(PF_STATE[l.state] || l.state)}</span>` : '<span class="pf-st">не проверено</span>';
    const up = p.upload && p.upload.ready
      ? '<span class="pf-up on">автозагрузка</span>'
      : '<span class="pf-up" title="Рецепт загрузки для этой площадки ещё не настроен: билд пока загружаешь ты, программа напомнит">загрузка вручную</span>';
    const m = pfMsg[p.id];
    return `
      <div class="pf-row" data-id="${esc(p.id)}">
        <div class="pf-head">
          <span class="pf-name">${esc(p.title)}</span>${st}${up}
        </div>
        <input class="pf-url" data-pfurl="1" value="${esc(p.url)}" placeholder="Адрес кабинета, https://…" spellcheck="false">
        <div class="pf-actions">
          <div class="seg">
            <button class="${p.mode === 'app' ? 'on' : ''}" data-pf="mode" data-mode="app" title="Вход в окне программы — отдельно от браузера">В программе</button>
            <button class="${p.mode === 'chrome' ? 'on' : ''}" data-pf="mode" data-mode="chrome" title="Твой вход в Chrome через расширение-мост">Через Chrome</button>
          </div>
          <button class="btn small-plain" data-pf="login" ${p.url ? '' : 'disabled'}>Войти</button>
          <button class="btn small-plain" data-pf="check" ${p.url ? '' : 'disabled'}>Проверить</button>
        </div>
        ${l.text && l.state !== 'ok' ? `<div class="pf-note">${esc(l.text)}${l.checkedAt ? ' · ' + esc(abs(l.checkedAt)) : ''}</div>` : ''}
        ${m ? `<div class="${m.ok ? 'ok-line' : 'err'}">${esc(m.text)}</div>` : ''}
      </div>`;
  }).join('');
  const anyChrome = list.some(p => p.mode === 'chrome');
  const html = `
    <p class="hint" style="margin-top:0">Войди в кабинеты один раз. Ключи входа остаются в программе или в твоём Chrome —
      Claude их не видит: он только просит программу загрузить билд в <b>черновик</b>. На модерацию отправляешь ты.
      Если загрузить не вышло, задача появится в «Ждут тебя».</p>
    <div class="pf-list">${rows}</div>
    ${anyChrome || (state.bridge || {}).lastSeenAt ? chromeHint() : ''}`;
  if (html !== pfHtml) { $('pf-body').innerHTML = html; pfHtml = html; }
}

function chromeHint() {
  const b = (state && state.bridge) || {};
  if (!b.lastSeenAt) return `<div class="hint">«Через Chrome» работает через расширение-мост в твоём Chrome — его нужно один раз
    установить: <a href="#" data-pf="chrome-setup">как установить</a>.</div>`;
  if (b.outdated) return `<div class="hint warn-hint">Расширение в Chrome старой версии${b.extVersion ? " (" + esc(b.extVersion) + ")" : ""}, в программе уже ${esc(b.diskVersion)}.
    Открой chrome://extensions и один раз нажми ⟳ у «GameHelperAI — мост» — дальше оно будет обновляться само.</div>`;
  return `<div class="hint">Расширение-мост на связи${b.extVersion ? ' (версия ' + esc(b.extVersion) + ')' : ''}, обновляется само вместе с программой.</div>`;
}

function openPlatforms() { pfMsg = {}; pfHtml = ''; $('pf-sheet').hidden = false; renderPlatforms(); }
function closePlatforms() { $('pf-sheet').hidden = true; }
$('btn-pf').addEventListener('click', openPlatforms);
$('pf-close').addEventListener('click', closePlatforms);
$('pf-sheet').addEventListener('click', e => { if (e.target === $('pf-sheet')) closePlatforms(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePlatforms(); });

async function savePfUrl(inp) {
  const id = inp.closest('.pf-row').dataset.id;
  const p = ((state && state.platforms) || []).find(x => x.id === id);
  if (!p || p.url === inp.value.trim()) return;
  const r = await cgh.action({ type: 'pf-set-url', id, url: inp.value });
  pfMsg[id] = r && r.ok ? { ok: true, text: 'Адрес сохранён' } : { ok: false, text: (r && r.error) || 'Не получилось' };
  inp.blur(); pfHtml = ''; renderPlatforms();
}
$('pf-body').addEventListener('change', e => { if (e.target.dataset.pfurl) savePfUrl(e.target); });
$('pf-body').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.dataset.pfurl) savePfUrl(e.target); });
$('pf-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-pf]');
  if (!b) return;
  const id = b.closest('.pf-row').dataset.id;
  const act = b.dataset.pf;
  if (act === 'chrome-setup') { e.preventDefault(); closePlatforms(); return openChromeSheet(); }
  if (act === 'mode') return cgh.action({ type: 'pf-set-mode', id, mode: b.dataset.mode });
  if (act === 'login') {
    const r = await cgh.action({ type: 'pf-login', id });
    if (r && r.ok === false) { pfMsg[id] = { ok: false, text: r.error }; pfHtml = ''; renderPlatforms(); }
    return;
  }
  if (act === 'check') {
    b.disabled = true;
    delete pfMsg[id];
    await cgh.action({ type: 'pf-check', id });
  }
});

// ───────── подключения: Claude Code / Codex / Cursor ─────────
let agHtml = '';
let agMsg = {}; // id → { ok, text }
const AG_ICON = {
  claude: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>',
  codex: '<svg viewBox="0 0 24 24"><path d="M8 9l-3 3 3 3M16 9l3 3-3 3M13.5 6l-3 12"/></svg>',
  cursor: '<svg viewBox="0 0 24 24"><path d="M5 3l14 8-6 2-3 6z"/></svg>',
};

function renderAgents() {
  const list = (state && state.agents) || [];
  const anyOn = list.some(a => a.connected);
  $('agents-dot').hidden = anyOn || !list.some(a => a.installed);
  if ($('agents-sheet').hidden) return;
  const rows = list.map(a => {
    const m = agMsg[a.id];
    const st = a.connected ? '<span class="ag-st on">подключён</span>'
      : a.installed ? '<span class="ag-st">не подключён</span>' : '<span class="ag-st off">не установлен</span>';
    const btn = a.connected
      ? `<button class="btn ghost danger" data-ag="disconnect" data-id="${esc(a.id)}">Отключить</button>`
      : `<button class="btn ${a.installed ? 'primary' : ''}" data-ag="connect" data-id="${esc(a.id)}">Подключить</button>`;
    return `
      <div class="ag-row${a.connected ? ' on' : ''}">
        <div class="ag-ico">${AG_ICON[a.id] || ''}</div>
        <div class="ag-body">
          <div class="ag-name">${esc(a.title)} ${st}</div>
          ${a.connected && a.note ? `<div class="ag-note">${esc(a.note)}</div>` : ''}
          ${m ? `<div class="${m.ok ? 'ok-line' : 'err'}">${esc(m.text)}</div>` : ''}
        </div>
        ${btn}
      </div>`;
  }).join('');
  const html = `
    ${anyOn ? '' : '<p class="hint" style="margin-top:0">Подключи агента, в котором работаешь, — и его сессии появятся в списке со своими огоньками.</p>'}
    <div class="ag-list">${rows}</div>
    <div class="hint">Подключение добавляет агенту хуки (статусы ставятся сами), короткое правило «в конце хода сообщай статус»
      и скилл game-status. «Отключить» убирает только это, чужие настройки не трогаются.</div>`;
  if (html !== agHtml) { $('agents-body').innerHTML = html; agHtml = html; }
}

function openAgents() { agMsg = {}; agHtml = ''; $('agents-sheet').hidden = false; renderAgents(); }
function closeAgents() { $('agents-sheet').hidden = true; }
$('btn-agents').addEventListener('click', openAgents);
$('agents-close').addEventListener('click', closeAgents);
$('agents-sheet').addEventListener('click', e => { if (e.target === $('agents-sheet')) closeAgents(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAgents(); });
$('agents-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-ag]');
  if (!b) return;
  const id = b.dataset.id, act = b.dataset.ag;
  b.disabled = true;
  const r = await cgh.action({ type: act === 'connect' ? 'agent-connect' : 'agent-disconnect', id });
  agMsg[id] = r && r.ok
    ? { ok: true, text: act === 'connect' ? 'Готово. Новые сессии появятся в списке.' : 'Отключён.' }
    : { ok: false, text: (r && r.error) || 'Не получилось' };
  agHtml = ''; renderAgents();
});
if (cgh.onOpenConnections) cgh.onOpenConnections(openAgents);
// первый запуск: ни один агент не подключён, а какой-то установлен — показать «Подключения» один раз
let agentsAutoOpened = false;
function autoOpenAgents() {
  const list = (state && state.agents) || [];
  if (agentsAutoOpened || !list.length) return;
  agentsAutoOpened = true;
  if (!list.some(a => a.connected) && list.some(a => a.installed)) openAgents();
}

// ───────── мониторы: список и форма добавления ─────────
const MT = {
  page: { name: 'Страница сайта', sub: 'изменения или нужный текст на странице' },
  ai: { name: 'Спросить ИИ', sub: 'ИИ сам ищет ответ на твой вопрос в интернете' },
  'yandex-moderation': { name: 'Модерация Яндекс Игр', sub: 'когда черновик можно отправить' },
};
const EVERY = [[5, '5 минут'], [15, '15 минут'], [30, '30 минут'], [60, 'час'], [180, '3 часа'], [360, '6 часов'], [720, '12 часов'], [1440, 'сутки']];
const EVERY_DEF = { page: 60, ai: 360, 'yandex-moderation': 30 };
const EVERY_MIN = { page: 5, ai: 30, 'yandex-moderation': 10 };
let monForm = null; // null — список; иначе черновик формы
let monMsg = null;
let monSheetHtml = '';
let lastEngSig = '';

// монитор «Спросить ИИ»: кто ищет и насколько тщательно
const ENGINE_TITLE = { claude: 'Claude Code', codex: 'Codex' };
const DEPTH = [['fast', 'Быстро'], ['normal', 'Обычно'], ['deep', 'Тщательно']];
/** Какой ИИ возьмёт «Авто»: подключённый и установленный, иначе просто установленный (как в программе). */
function autoEngine() {
  const list = (state && state.aiEngines) || [];
  return list.find(e => e.found && e.connected) || list.find(e => e.found) || null;
}

const everyText = n => (EVERY.find(e => e[0] === n) || [0, n + ' мин'])[1];

function monSummary(c) {
  if (c.type === 'page') {
    const what = c.mode === 'appear' ? `появится «${c.match}»` : c.mode === 'disappear' ? `пропадёт «${c.match}»` : 'страница изменится';
    return `${c.url} — когда ${what}`;
  }
  if (c.type === 'ai') return c.prompt;
  return (c.apps || []).map(a => a.account || a.id).join(', ');
}

function renderMonSheet(force) {
  if ($('mon-sheet').hidden || !state) return;
  // форму не перерисовываем, пока её заполняют, — кроме случая, когда нашёлся или пропал ИИ для «Спросить ИИ»
  const engSig = JSON.stringify(state.aiEngines || []);
  const engChanged = engSig !== lastEngSig;
  lastEngSig = engSig;
  if (monForm && !force && !(engChanged && monForm.type === 'ai')) return;
  $('mon-sheet-title').textContent = monForm ? (monForm.id ? 'Изменить монитор' : 'Новый монитор') : 'Мониторы';
  const html = monForm ? monFormHtml() : monListHtml();
  if (html !== monSheetHtml || force) { $('mon-body').innerHTML = html; monSheetHtml = html; }
}

function monListHtml() {
  const list = state.monitorConfigs || [];
  const rows = list.map(c => `
    <div class="pf-row" data-id="${esc(c.id)}">
      <div class="pf-head"><span class="pf-name">${esc(c.title)}</span><span class="pf-st">${esc((MT[c.type] || {}).name || c.type)} · раз в ${esc(everyText(c.everyMin))}</span></div>
      <div class="pf-note mon-sum">${esc(monSummary(c))}</div>
      <div class="pf-actions">
        <button class="btn small-plain" data-mf-act="edit">Изменить</button>
        <button class="btn small-plain ghost danger" data-mf-act="remove">Убрать</button>
      </div>
    </div>`).join('');
  return `
    ${list.length ? `<div class="pf-list">${rows}</div>` : '<p class="hint" style="margin-top:0">Пока ни одного монитора. Монитор сам проверяет сайт или вопрос по расписанию и присылает уведомление (и в Telegram, если он подключён), когда что-то случилось.</p>'}
    <div class="actions"><button class="btn primary" data-mf-act="new">+ Добавить монитор</button></div>`;
}

function opt(v, label, cur) { return `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(label)}</option>`; }

function monFormHtml() {
  const f = monForm;
  const types = Object.keys(MT).map(t => `
    <button class="mt${f.type === t ? ' on' : ''}" data-mf-type="${t}" ${f.id && f.type !== t ? 'disabled' : ''}>
      <b>${esc(MT[t].name)}</b><span>${esc(MT[t].sub)}</span></button>`).join('');
  const every = EVERY.filter(e => e[0] >= EVERY_MIN[f.type]).map(e => opt(e[0], 'раз в ' + e[1], f.everyMin)).join('');
  let fields = '';
  if (f.type === 'page') {
    fields = `
      <label class="mf"><span>Адрес страницы</span><input data-mf="url" value="${esc(f.url)}" placeholder="https://help.openai.com/en/articles/6825453-chatgpt-release-notes" spellcheck="false"></label>
      <label class="mf"><span>Сообщить, когда</span><select data-mf="mode">
        ${opt('change', 'страница изменится', f.mode)}${opt('appear', 'на странице появится текст', f.mode)}${opt('disappear', 'со страницы пропадёт текст', f.mode)}
      </select></label>
      ${f.mode && f.mode !== 'change' ? `<label class="mf"><span>Текст</span><input data-mf="match" value="${esc(f.match)}" placeholder="например: GPT-6" spellcheck="false"></label>` : ''}
      <label class="mf"><span>Только часть страницы <i>необязательно</i></span><input data-mf="selector" value="${esc(f.selector)}" placeholder="CSS-селектор, например main или #news" spellcheck="false"></label>
      <div class="hint">Если на странице есть часы, счётчики или реклама, «изменится» будет срабатывать часто: укажи часть страницы
        или выбери «появится текст». Если на сайт нужно войти, после сохранения нажми «Открыть» на карточке и войди.</div>`;
  } else if (f.type === 'ai') {
    fields = `
      <label class="mf"><span>Что проверять</span><textarea data-mf="prompt" rows="4" placeholder="Вышла ли новая версия ChatGPT (новее той, что была в прошлый раз)? Сработать, когда OpenAI объявит новую модель.">${esc(f.prompt)}</textarea></label>
      ${aiFieldsHtml(f)}`;
  } else {
    fields = `
      <label class="mf"><span>Игра</span><input data-mf="subtitle" value="${esc(f.subtitle)}" placeholder="как подписать карточку"></label>
      <label class="mf"><span>Черновики: по одному в строке, номер или ссылка, потом подпись</span><textarea data-mf="apps" rows="3" placeholder="658412 мой-аккаунт&#10;https://games.yandex.ru/console/application/659117 второй-аккаунт" spellcheck="false">${esc(f.apps)}</textarea></label>
      <div class="hint">Номер черновика — число в адресе его страницы в консоли Яндекс Игр. После сохранения нажми на карточке «Войти» или «Через Chrome».</div>`;
  }
  return `
    <div class="mt-list">${types}</div>
    <label class="mf"><span>Название <i>необязательно</i></span><input data-mf="title" value="${esc(f.title)}" placeholder="например: ${f.type === 'ai' ? 'Новая версия ChatGPT' : f.type === 'page' ? 'Новости OpenAI' : 'Модерация · Яндекс Игры'}"></label>
    ${fields}
    <label class="mf"><span>Проверять</span><select data-mf="everyMin">${every}</select></label>
    ${monMsg ? `<div class="err">${esc(monMsg)}</div>` : ''}
    <div class="actions"><button class="btn primary" data-mf-act="save">${f.id ? 'Сохранить' : 'Добавить'}</button><button class="btn ghost-plain" data-mf-act="cancel">Отмена</button></div>`;
}

function aiFieldsHtml(f) {
  const list = (state.aiEngines || []).filter(e => e.found);
  const engine = f.engine || 'auto';
  const auto = autoEngine();
  const chosen = engine === 'auto' ? auto : (state.aiEngines || []).find(e => e.id === engine);
  const who = chosen ? ENGINE_TITLE[chosen.id] : 'ИИ';
  // выбор показываем, только если на компьютере больше одного ИИ (или уже выбран тот, которого нет)
  const engines = list.length > 1 || (engine !== 'auto' && !(chosen && chosen.found))
    ? `<div class="mf"><span>Кто ищет</span><div class="seg">
        <button class="${engine === 'auto' ? 'on' : ''}" data-mf-engine="auto" title="Тот, что подключён в «Подключениях»">Авто${auto ? ' · ' + esc(ENGINE_TITLE[auto.id]) : ''}</button>
        ${(state.aiEngines || []).filter(e => e.found || e.id === engine).map(e => `<button class="${engine === e.id ? 'on' : ''}" data-mf-engine="${e.id}">${esc(ENGINE_TITLE[e.id])}</button>`).join('')}
      </div></div>`
    : '';
  const depth = DEPTH.map(([v, label]) => `<button class="${(f.depth || 'normal') === v ? 'on' : ''}" data-mf-depth="${v}">${label}</button>`).join('');
  const cost = chosen && chosen.id === 'codex' ? 'лимиты твоей подписки ChatGPT' : chosen ? 'лимиты твоей подписки Claude' : 'лимиты подписки';
  const warn = !list.length
    ? '<br><b class="warn-text">На этом компьютере нет ни Claude Code, ни Codex: установи один из них и подключи в «Подключениях».</b>'
    : chosen && !chosen.found ? `<br><b class="warn-text">${esc(who)} на этом компьютере не найден: выбери другой ИИ.</b>` : '';
  return `${engines}
      <div class="mf"><span>Насколько тщательно</span><div class="seg">${depth}</div></div>
      <div class="hint">${esc(who)} сам ищет ответ в интернете и сравнивает с прошлой проверкой. Каждая проверка тратит ${cost},
        поэтому не ставь слишком часто. «Быстро» — дешевле всего.${warn}</div>`;
}

function formFromConfig(c) {
  return { ...c, everyTouched: true, apps: (c.apps || []).map(a => `${a.id} ${a.account && a.account !== String(a.id) ? a.account : ''}`.trim()).join('\n') };
}

function openMonSheet(id) {
  monMsg = null; monSheetHtml = '';
  const c = id && (state.monitorConfigs || []).find(x => x.id === id);
  monForm = c ? formFromConfig(c) : null;
  $('mon-sheet').hidden = false;
  renderMonSheet(true);
}
function closeMonSheet() { $('mon-sheet').hidden = true; monForm = null; }
function setMonType(t) {
  monForm.type = t;
  // интервал по умолчанию у каждого типа свой, пока его не выбрали руками
  if (!monForm.everyTouched || !EVERY.some(e => e[0] === monForm.everyMin && e[0] >= EVERY_MIN[t])) monForm.everyMin = EVERY_DEF[t];
  renderMonSheet(true);
}
$('btn-mon').addEventListener('click', () => openMonSheet());
$('mon-close').addEventListener('click', closeMonSheet);
$('mon-sheet').addEventListener('click', e => { if (e.target === $('mon-sheet')) closeMonSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('mon-sheet').hidden) closeMonSheet(); });
$('mon-body').addEventListener('input', e => {
  const k = e.target.dataset.mf;
  if (!k || !monForm) return;
  monForm[k] = k === 'everyMin' ? Number(e.target.value) : e.target.value;
  if (k === 'everyMin') monForm.everyTouched = true;
  if (k === 'mode') renderMonSheet(true);
});
$('mon-body').addEventListener('click', async e => {
  const t = e.target.closest('[data-mf-type]');
  if (t) return setMonType(t.dataset.mfType);
  const eng = e.target.closest('[data-mf-engine]');
  if (eng) { monForm.engine = eng.dataset.mfEngine; return renderMonSheet(true); }
  const dep = e.target.closest('[data-mf-depth]');
  if (dep) { monForm.depth = dep.dataset.mfDepth; return renderMonSheet(true); }
  const b = e.target.closest('[data-mf-act]');
  if (!b) return;
  const act = b.dataset.mfAct;
  const row = b.closest('.pf-row');
  if (act === 'new') { monForm = { type: 'page', mode: 'change', engine: 'auto', depth: 'normal', everyMin: EVERY_DEF.page }; monMsg = null; return renderMonSheet(true); }
  if (act === 'edit') return openMonSheet(row.dataset.id);
  if (act === 'remove') {
    if (!confirm('Убрать этот монитор?')) return;
    await cgh.action({ type: 'monitor-remove', id: row.dataset.id });
    return;
  }
  if (act === 'cancel') { monForm = null; monMsg = null; return renderMonSheet(true); }
  if (act === 'save') {
    b.disabled = true;
    const r = await cgh.action({ type: 'monitor-save', monitor: monForm });
    if (r && r.ok) { closeMonSheet(); return; }
    monMsg = (r && r.error) || 'Не получилось сохранить';
    renderMonSheet(true);
  }
});

cgh.onState(s => { state = s; render(); renderTelegram(); renderChromeSheet(); renderUpdate(); renderAgents(); renderPlatforms(); renderMonSheet(); autoOpenAgents(); });
cgh.onFocusProject(key => {
  filter = null;
  expanded.add(key);
  cardHtml.delete(key);
  render();
  const el = document.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  if (el) {
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    const p = state.projects.find(x => x.key === key);
    if (p && p.unseen) cgh.action({ type: 'mark-seen', ids: p.sessions.map(s => s.id) });
  }
});
cgh.getState().then(s => { if (s) { state = s; render(); renderTelegram(); renderUpdate(); renderAgents(); autoOpenAgents(); } });
setInterval(updateTimes, 20000);
