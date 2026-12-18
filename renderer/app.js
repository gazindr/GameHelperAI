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
const POWER = '<svg class="pwr" viewBox="0 0 24 24"><path d="M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0"/></svg>';
const awOpen = new Set(); // sessionId → открыт выбор «Выключить / Усыпить»
const SHORT = { needs: 'Ждёт тебя', working: 'В работе', done: 'Готово', error: 'Ошибка', idle: 'Ожидает' };

let state = null;
let filter = null;
const expanded = new Set();
const selectedSession = {}; // projectKey → sessionId
const cardHtml = new Map(); // key → последний отрисованный html (чтобы не перезапускать анимации)
let renaming = null;        // { key, value } — проект, который сейчас переименовывают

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
  $('subtitle').textContent = n ? `${n} ${plural(n, 'проект', 'проекта', 'проектов')}` : 'Сессии ИИ';
  $('list-title').textContent = filter ? `${LABEL[filter === 'needs' ? 'needs' : filter]}` : 'Проекты';
  const seenDone = state.projects.filter(p => p.status === 'done' && !p.unseen).length;
  $('btn-clear-done').hidden = filter !== 'done' || !seenDone;
  $('btn-clear-done').title = seenDone ? `Убрать ${seenDone} ${plural(seenDone, 'проект', 'проекта', 'проектов')}, которые уже смотрел. Вернутся, когда ИИ снова в них поработает` : '';
  const cl = $('set-cleanup');
  if (cl && document.activeElement !== cl) cl.value = String(state.settings.cleanupDays ?? 30);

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
      fillComposer(el, p.key);
      fillRename(el, p.key);
    } else {
      if (el.className.replace(/\s*flash/, '') !== cls) el.className = cls;
      if (cardHtml.get(p.key) !== html) {
        const focus = composerFocus(el);
        const rf = renameFocus(el);
        el.innerHTML = html; cardHtml.set(p.key, html);
        fillComposer(el, p.key, focus);
        fillRename(el, p.key, rf);
      }
    }
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
  });
  updateTimes();
}

// ───────── мониторы (закреплены сверху) ─────────
const MON_LABEL = { ok: 'Доступно', wait: 'Ждём', login: 'Нужен вход', alert: 'Внимание', error: 'Ошибка', checking: 'Проверяю…', paused: 'Пауза' };
let monHtml = '';

// находки монитора «Спросить ИИ»: пометка «слух» / «официально», суть и источник
const NEWS_KIND = { official: 'официально', rumor: 'слух' };
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
/** «2026-12-07» → «7 дек.»: когда новость появилась, если ИИ это знает. */
function newsDay(s) {
  const p = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!p) return '';
  const d = new Date(+p[1], +p[2] - 1, +p[3]);
  return isNaN(d) ? '' : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}
function newsHtml(m) {
  const list = m.news || [];
  if (!list.length) return '';
  const one = list.length === 1; // одна находка уже целиком в тексте карточки — от неё только пометка и источник
  return `<div class="mon-news">${list.map((n, i) => `
    <div class="nw">
      ${NEWS_KIND[n.kind] ? `<span class="nw-kind k-${n.kind}">${NEWS_KIND[n.kind]}</span>` : ''}
      ${one ? '' : `<span class="nw-text">${esc(n.text)}</span>`}
      ${hostOf(n.url) ? `<button class="link nw-src" data-mact="monitor-link" data-i="${i}" title="${esc(n.url)}">${esc(hostOf(n.url))} ↗</button>` : ''}
      ${newsDay(n.date) ? `<span class="nw-date">${esc(newsDay(n.date))}</span>` : ''}
    </div>`).join('')}</div>`;
}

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
          ${newsHtml(m)}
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

// Сжатие мониторов при прокрутке списка вниз; наверху — снова полный вид.
function syncMonCompact() {
  const box = $('monitors'), list = $('list');
  const top = list.scrollTop;
  const compact = box.classList.contains('compact');
  if (!compact && top > 30) {
    box.classList.add('compact');
    // Если после сжатия список почти перестал прокручиваться, он упрётся в 0
    // и мониторы будут прыгать туда-обратно — тогда не сжимаем.
    if (list.scrollHeight - list.clientHeight < 8) box.classList.remove('compact');
  } else if (compact && top < 4) {
    box.classList.remove('compact');
  }
}
$('list').addEventListener('scroll', syncMonCompact, { passive: true });
window.addEventListener('resize', syncMonCompact);

$('monitors').addEventListener('click', e => {
  const b = e.target.closest('[data-mact]');
  const mon = e.target.closest('.mon');
  // Клик по сжатому монитору — вернуться наверх и развернуть мониторы.
  if (!b && mon && $('monitors').classList.contains('compact')) {
    $('list').scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (!b || !mon) return;
  if (b.dataset.mact === 'monitor-remove' && !confirm('Убрать этот монитор?')) return;
  if (b.dataset.mact === 'chrome-setup') return openChromeSheet();
  if (b.dataset.mact === 'monitor-edit') return openMonSheet(mon.dataset.id);
  if (b.dataset.mact === 'monitor-link') return cgh.action({ type: 'monitor-link', id: mon.dataset.id, i: Number(b.dataset.i) });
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
          <p>Открой страницу расширений Chrome: вставь в адресную строку <b>chrome://extensions</b>
            или нажми кнопку — в Chrome откроется инструкция.</p>
          <button class="btn" data-ch="extensions">Открыть инструкцию в Chrome</button>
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
  // несколько живых сессий в проекте — каждая своей строкой, а не только главная
  const live = p.sessions.filter(s => s.live);
  const multi = live.length > 1;
  const meta = [];
  if (multi) {
    // название и активность у каждой сессии в строке — в meta не дублируем
  } else if (p.activity && p.activity.text) {
    meta.push(`<span class="activity"><span class="dots"><b></b><b></b><b></b></span><span>${esc(p.activity.text)}</span></span>`);
  }
  else if (p.title) {
    meta.push(`<span class="stitle">${esc(p.title)}</span>`);
  }
  const ag = [...new Set(p.sessions.map(s => s.agent).filter(a => a && a !== 'claude'))];
  for (const a of ag) meta.push(`<span class="agent-pill">${a === 'codex' ? 'Codex' : a === 'cursor' ? 'Cursor' : esc(a)}</span>`);
  const aw = state.afterWork;
  if (aw && p.sessions.some(s => s.id === aw.sessionId)) {
    meta.push(`<span class="aw-pill" title="${aw.mode === 'sleep' ? 'Усыплю' : 'Выключу'} компьютер, когда сессия «${esc(aw.title)}» закончит">${POWER} ${aw.mode === 'sleep' ? 'сон' : 'выключу'} после</span>`);
  }
  if (p.muted) meta.push('<span class="muted-ico" title="Уведомления выключены"><svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-9.3-5M6 8c0 7-3 9-3 9h13M13.7 21a2 2 0 0 1-3.4 0M3 3l18 18"/></svg></span>');
  if (multi) {
    meta.push(`<span class="count" title="Всего сессий в проекте: ${sessionsCount}">${live.length} ${plural(live.length, 'активная', 'активные', 'активных')} из ${sessionsCount}</span>`);
  } else if (sessionsCount > 1) {
    meta.push(`<span class="count">${sessionsCount} ${plural(sessionsCount, 'сессия', 'сессии', 'сессий')}</span>`);
  }
  return `
    ${p.unseen ? `<span class="notif" title="Готово, ещё не смотрел${p.unseenCount > 1 ? ` (${p.unseenCount} ${plural(p.unseenCount, 'сессия', 'сессии', 'сессий')})` : ''}">${p.unseenCount > 1 ? p.unseenCount : ''}</span>` : ''}
    <div class="card-main" data-act="toggle">
      <div class="light"><span class="ring"></span><span class="dot"></span></div>
      <div class="body">
        <div class="row1">
          ${renaming && renaming.key === p.key
            ? `<input class="name-edit" data-rename data-act="noop" maxlength="80" spellcheck="false" placeholder="${esc(p.defaultName)}" title="Enter — сохранить, Esc — отменить. Пусто — вернуть «${esc(p.defaultName)}»">`
            : `<span class="name"${p.renamed ? ` title="Папка: ${esc(p.defaultName)}"` : ''}>${esc(p.name)}</span>`}
          <span class="time" data-rel="${p.updatedAt}"></span>
          ${renaming && renaming.key === p.key
            ? `<button class="card-x on" data-act="rename-save" title="Сохранить (Enter)"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>`
            : `<button class="card-x on" data-act="rename-start" title="Переименовать"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/></svg></button>`}
          ${p.status === 'done' || p.status === 'idle' ? `<button class="card-x" data-act="remove-project" title="Убрать из списка. Проект вернётся, как только ИИ снова в нём поработает">
            <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>` : ''}
        </div>
        <div class="row2">
          <span class="badge">${LABEL[p.status] || p.status}</span>
          ${p.unseen ? '<span class="new-pill">НОВОЕ</span>' : ''}
          <span class="date" data-abs="${p.updatedAt}"></span>
        </div>
        ${multi ? liveList(p, live) : p.text ? `<div class="text">${esc(p.text)}</div>` : ''}
        <div class="meta">${meta.join('')}</div>
      </div>
    </div>
    ${open ? details(p) : ''}`;
}

const LIVE_SHOW = 6;
/** Строки живых сессий на карточке: огонёк, название, что делает сейчас. Клик — раскрыть на этой сессии. */
function liveList(p, live) {
  const open = expanded.has(p.key);
  const sel = open && (selectedSession[p.key] || (p.sessions[0] && p.sessions[0].id));
  const rows = live.slice(0, LIVE_SHOW).map(s => {
    const now = s.activity && s.activity.text ? s.activity.text : s.text;
    return `
      <div class="sub c-${s.status}${s.id === sel ? ' sel' : ''}${s.unseen ? ' unseen' : ''}" data-act="pick" data-id="${esc(s.id)}" title="${esc(SHORT[s.status] || s.status)}${now ? ': ' + esc(now) : ''}">
        <span class="sd${s.status === 'working' ? ' pulse' : ''}"></span>
        <span class="st">${s.title ? `<b>${esc(s.title)}</b>` : `<b>${esc(SHORT[s.status] || s.status)}</b>`}${now ? ` · ${esc(now)}` : ''}</span>
        <span class="stime" data-rel="${s.updatedAt}"></span>
      </div>`;
  }).join('');
  const rest = live.length - LIVE_SHOW;
  return `<div class="subs">${rows}${rest > 0 ? `<div class="sub-more">и ещё ${rest} — в «Подробнее»</div>` : ''}</div>`;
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

  // ответ ИИ — главное, что видно в раскрытой карточке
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

  const agentName = AGENT_NAME[sel.agent] || 'ИИ';
  // «Сделал» — только когда просили что-то сделать; на вопрос или выбор надо ответить в самом чате
  const isQuestion = /^(Реши|Решить|Выбери|Ответь|Вопрос|Скажи|Подтверди|Нужно разрешение|Разреши)/i.test(sel.text || '') || /\?\s*$/.test(sel.text || '');
  if (sel.status === 'needs' && !isQuestion && !(sel.action && sel.action.type === 'upload')) {
    // агент попросил что-то сделать — отметить, что сделал (и при желании сразу сказать ему)
    parts.push(`
      <div class="todo">
        <div class="todo-text"><b>Сделал, что просил ИИ?</b>
          <span>${sel.openable ? `«→ ${esc(agentName)}» откроет ${sel.agent === 'cursor' ? 'проект' : 'сессию'}, «Сделал» уже будет в буфере: Ctrl+V и Enter` : 'Карточка перестанет ждать тебя'}</span></div>
        <div class="todo-actions">
          ${sel.openable ? `<button class="btn" data-act="user-done" data-tell="1" data-id="${esc(sel.id)}">Сделал → ${esc(agentName)}</button>` : ''}
          <button class="btn go" data-act="user-done" data-id="${esc(sel.id)}">Сделал ✓</button>
        </div>
      </div>`);
  }

  parts.push(composerHtml(p, sel));

  const aw = state.afterWork;
  const awHere = aw && aw.sessionId === sel.id;
  if (awOpen.has(sel.id) && !awHere) {
    parts.push(`
      <div class="todo aw-pick">
        <div class="todo-text"><b>Когда эта сессия закончит</b>
          <span>и не останется других работающих сессий — подожду 2 минуты, не продолжат ли, и после минуты отсчёта выключу.
          Пока жду, Windows не уснёт сама.${aw ? ` Заменит «${esc(aw.title || 'другую сессию')}».` : ''}</span></div>
        <div class="todo-actions">
          <button class="btn" data-act="aw-arm" data-mode="sleep" data-id="${esc(sel.id)}">Усыпить</button>
          <button class="btn go" data-act="aw-arm" data-mode="shutdown" data-id="${esc(sel.id)}">${POWER} Выключить</button>
        </div>
      </div>`);
  }

  const n = p.sessions.length;
  parts.push(`
    <div class="actions">
      ${sel.openable ? `<button class="btn primary" data-act="open-claude" data-id="${esc(sel.id)}">
        <svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>
        ${AGENT_NAME[sel.agent] ? `Открыть в ${esc(agentName)}` : 'Открыть сессию'}</button>` : ''}
      ${!sel.openable && sel.resumable ? `<button class="btn" data-act="open-terminal" data-id="${esc(sel.id)}" title="Продолжить эту сессию в терминале">
        <svg viewBox="0 0 24 24"><path d="M4 5h16v14H4zM7 9l3 3-3 3M12 15h5"/></svg>
        Терминал</button>` : ''}
      ${sel.resumable || sel.openable ? `<button class="btn" data-act="continue" data-id="${esc(sel.id)}" title="Отправить в эту сессию «Продолжай»${sel.resumable ? '' : ' (откроет сессию, текст будет в буфере: Ctrl+V, Enter)'}">
        <svg viewBox="0 0 24 24"><path d="M7 5l11 7-11 7z"/></svg>
        Продолжить</button>` : ''}
      <button class="btn" data-act="open-folder">
        <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        Папка
      </button>
      ${awHere
        ? `<button class="btn aw-on" data-act="aw-cancel" title="Отменить выключение компьютера">${POWER} Не ${aw.mode === 'sleep' ? 'усыплять' : 'выключать'}</button>`
        : `<button class="btn${awOpen.has(sel.id) ? ' aw-on' : ''}" data-act="aw-open" title="Выключить или усыпить компьютер, когда эта сессия закончит">${POWER} После — выкл.</button>`}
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
        <button class="btn" data-act="rename-start">
          <svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/></svg>
          Переименовать
        </button>
        <button class="btn ghost" data-act="remove-project" title="Проект вернётся, как только ИИ снова в нём поработает">
          <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>
          Убрать из списка
        </button>
      </div>
      <div class="path">${p.renamed ? `${esc(p.defaultName)} · ` : ''}${esc(p.path || '')} · сессия ${esc(sel.id.slice(0, 8))}, начата ${esc(abs(sel.startedAt))}</div>`);
  }
  return `<div class="details">${parts.join('')}</div>`;
}

// ───────── задачи агенту из программы ─────────
const drafts = {}; // projectKey → { text, target, msg }

/** Идущий ход в этой сессии (запущенный программой). */
function runOf(sel) {
  return (state.runs || []).find(r => r.sessionId === sel.id && !r.endedAt) || null;
}

function composerHtml(p, sel) {
  const out = [];
  const run = runOf(sel);
  if (run) {
    out.push(`
      <div class="runbar">
        <span class="spinner"></span>
        <div class="runbar-text"><b>${run.origin === 'telegram' ? 'Задача из Telegram' : run.origin === 'voice' ? 'Голосовая команда' : 'Задача из программы'} · ${esc(AGENT_NAME[run.agent] || run.agent)}</b>
          <span>${esc(run.activity || run.prompt)}</span></div>
        <button class="btn" data-act="run-stop" data-id="${esc(run.id)}">Остановить</button>
      </div>`);
  }
  const found = id => { const e = (state.aiEngines || []).find(x => x.id === id); return !e || e.found; };
  const opts = [];
  if (sel.resumable && !run) opts.push(['session', AGENT_NAME[sel.agent] ? `В эту сессию · ${AGENT_NAME[sel.agent]}` : 'В эту сессию']);
  if (found('claude')) opts.push(['new-claude', 'Новая сессия · Claude']);
  if (found('codex')) opts.push(['new-codex', 'Новая сессия · Codex']);
  if (!opts.length) return out.join('');
  out.push(`
    <div class="composer">
      <textarea data-composer rows="2" spellcheck="false" placeholder="Написать агенту…  Ctrl+Enter — отправить"></textarea>
      <div class="composer-row">
        <select data-comp-target>${opts.map(o => `<option value="${o[0]}">${esc(o[1])}</option>`).join('')}</select>
        <button class="btn primary" data-act="task-send">Отправить</button>
      </div>
      <div class="comp-msg"></div>
    </div>`);
  return out.join('');
}

function composerFocus(el) {
  const a = document.activeElement;
  if (!a || !el.contains(a) || !a.matches('[data-composer]')) return null;
  return { start: a.selectionStart, end: a.selectionEnd };
}

function fillComposer(el, key, focus) {
  const ta = el.querySelector('[data-composer]');
  if (!ta) return;
  const d = drafts[key] || {};
  ta.value = d.text || '';
  const sel = el.querySelector('[data-comp-target]');
  if (sel && d.target && [...sel.options].some(o => o.value === d.target)) sel.value = d.target;
  const m = el.querySelector('.comp-msg');
  if (m && d.msg) { m.textContent = d.msg.text; m.className = 'comp-msg ' + (d.msg.ok ? 'ok-line' : 'err'); }
  if (focus) { ta.focus(); try { ta.setSelectionRange(focus.start, focus.end); } catch {} }
}

// ───────── переименование проекта ─────────
function renameFocus(el) {
  const a = document.activeElement;
  return a && el.contains(a) && a.matches('[data-rename]') ? { start: a.selectionStart, end: a.selectionEnd } : null;
}
function fillRename(el, key, focus) {
  const inp = el.querySelector('[data-rename]');
  if (!inp || !renaming || renaming.key !== key) return;
  inp.value = renaming.value;
  inp.focus();
  if (focus) { try { inp.setSelectionRange(focus.start, focus.end); } catch {} } else inp.select();
}
function startRename(key) {
  const p = state.projects.find(x => x.key === key);
  if (!p) return;
  if (renaming && renaming.key !== key) commitRename();
  renaming = { key, value: p.name };
  cardHtml.delete(key); render();
}
function commitRename(cancel) {
  if (!renaming) return;
  const { key, value } = renaming;
  renaming = null;
  const p = state.projects.find(x => x.key === key);
  if (!cancel && p && value.trim() !== p.name) cgh.action({ type: 'rename-project', key, name: value });
  cardHtml.delete(key); render();
}
$('list').addEventListener('input', e => { if (e.target.matches('[data-rename]') && renaming) renaming.value = e.target.value; });
$('list').addEventListener('keydown', e => {
  if (!e.target.matches('[data-rename]')) return;
  if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commitRename(true); }
});
// ушёл фокус — сохраняем (но не когда поле на миг пропало из-за перерисовки карточки)
$('list').addEventListener('focusout', e => {
  if (!e.target.matches('[data-rename]')) return;
  setTimeout(() => {
    const a = document.activeElement;
    if (renaming && !(a && a.matches('[data-rename]'))) commitRename();
  }, 0);
});
$('list').addEventListener('dblclick', e => {
  const name = e.target.closest('.card .name');
  if (!name) return;
  e.preventDefault();
  startRename(name.closest('.card').dataset.key);
});

async function sendTask(card, key) {
  const p = state.projects.find(x => x.key === key);
  const ta = card.querySelector('[data-composer]');
  const target = (card.querySelector('[data-comp-target]') || {}).value;
  const text = ta ? ta.value.trim() : '';
  if (!p || !text || !target) return;
  const sel = p.sessions.find(s => s.id === selectedSession[key]) || p.sessions[0];
  const btn = card.querySelector('[data-act="task-send"]');
  if (btn) { btn.disabled = true; btn.textContent = 'Отправляю…'; }
  const a = target === 'session'
    ? { type: 'task-start', sessionId: sel.id, text }
    : { type: 'task-start', key, agent: target === 'new-codex' ? 'codex' : 'claude', text };
  const r = await cgh.action(a);
  drafts[key] = r && r.ok
    ? { target, msg: { ok: true, text: 'Отправил. Ответ появится здесь и придёт уведомлением.' } }
    : { text, target, msg: { ok: false, text: (r && r.error) || 'Не получилось' } };
  cardHtml.delete(key); render();
}

/** «Продолжить»: «Продолжай» в сессию; если она будто бы ещё работает — после подтверждения всё равно. */
async function continueSession(card, key, btn) {
  const p = state.projects.find(x => x.key === key);
  const s = p && p.sessions.find(x => x.id === btn.dataset.id);
  if (!s) return;
  const busy = s.status === 'working' && !s.ended;
  if (busy && !confirm('Программа считает, что сессия ещё работает. Всё равно отправить ей «Продолжай»?')) return;
  btn.disabled = true;
  const r = await cgh.action({ type: 'continue', id: s.id, force: busy });
  // без поля ввода сообщению негде появиться
  if (!card.querySelector('.comp-msg')) {
    if (!(r && r.ok)) alert((r && r.error) || 'Не получилось');
    else if (r.clip) alert('«Продолжай» в буфере — вставь в открывшуюся сессию (Ctrl+V, Enter).');
  }
  drafts[key] = Object.assign({}, drafts[key], {
    msg: r && r.ok
      ? { ok: true, text: r.clip ? '«Продолжай» в буфере — вставь в открывшуюся сессию (Ctrl+V, Enter).' : 'Отправил «Продолжай». Ответ появится здесь и придёт уведомлением.' }
      : { ok: false, text: (r && r.error) || 'Не получилось' },
  });
  cardHtml.delete(key); render();
}

$('list').addEventListener('input', e => {
  const card = e.target.closest('.card');
  if (!card) return;
  const key = card.dataset.key;
  if (e.target.matches('[data-composer]')) drafts[key] = Object.assign({}, drafts[key], { text: e.target.value, msg: null });
});
$('list').addEventListener('change', e => {
  const card = e.target.closest('.card');
  if (card && e.target.matches('[data-comp-target]')) drafts[card.dataset.key] = Object.assign({}, drafts[card.dataset.key], { target: e.target.value });
});
$('list').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.matches('[data-composer]')) {
    e.preventDefault();
    const card = e.target.closest('.card');
    if (card) sendTask(card, card.dataset.key);
  }
});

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
  } else if (act === 'aw-open') {
    const id = (p.sessions.find(s => s.id === selectedSession[key]) || p.sessions[0]).id;
    if (awOpen.has(id)) awOpen.delete(id); else awOpen.add(id);
    cardHtml.delete(key); render();
  } else if (act === 'aw-arm') {
    awOpen.delete(actEl.dataset.id);
    cgh.action({ type: 'afterwork-arm', id: actEl.dataset.id, mode: actEl.dataset.mode }).then(r => { if (r && r.ok === false) alert(r.error); });
  } else if (act === 'aw-cancel') {
    cgh.action({ type: 'afterwork-cancel' });
  } else if (act === 'pick') {
    // строка сессии на карточке: раскрыть карточку на ней; второй клик по той же — свернуть
    const id = actEl.dataset.id;
    const cur = selectedSession[key] || (p.sessions[0] && p.sessions[0].id);
    if (expanded.has(key) && cur === id) expanded.delete(key);
    else { expanded.add(key); selectedSession[key] = id; }
    const s = p.sessions.find(x => x.id === id);
    if (s && s.unseen) cgh.action({ type: 'mark-seen', ids: [id] });
    cardHtml.delete(key); render();
  } else if (act === 'open-claude') {
    cgh.action({ type: 'open-claude', id: actEl.dataset.id }).then(r => { if (r && r.ok === false) alert(r.error); });
  } else if (act === 'upload-done') {
    cgh.action({ type: 'upload-done', id: actEl.dataset.id });
  } else if (act === 'user-done') {
    cgh.action({ type: 'user-done', id: actEl.dataset.id, tell: !!actEl.dataset.tell }).then(r => { if (r && r.error) alert(r.error); });
  } else if (act === 'task-send') {
    sendTask(card, key);
  } else if (act === 'continue') {
    continueSession(card, key, actEl);
  } else if (act === 'run-stop') {
    cgh.action({ type: 'run-stop', id: actEl.dataset.id });
  } else if (act === 'open-terminal') {
    cgh.action({ type: 'open-terminal', id: actEl.dataset.id }).then(r => { if (r && r.ok === false) alert(r.error); });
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
    e.stopPropagation();
    cgh.action({ type: 'remove-project', key });
  } else if (act === 'rename-start') {
    startRename(key);
  } else if (act === 'rename-save') {
    commitRename();
  } else if (act === 'noop') {
    // клик в поле названия — не сворачивать карточку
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
$('btn-clear-done').addEventListener('click', () => cgh.action({ type: 'remove-seen-done' }));
$('set-cleanup').addEventListener('change', e => cgh.action({ type: 'set-cleanup', days: +e.target.value }));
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
  // ошибка теста, которая и так висит в окне строкой t.error, — второй раз не показываем
  const msg = tgMsg && !(!tgMsg.ok && tgMsg.text === t.error) ? `<div class="${tgMsg.ok ? 'ok-line' : 'err'}">${esc(tgMsg.text)}</div>` : '';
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
      ${tg('done', 'ИИ закончил задачу')}
      ${tg('needs', 'ИИ ждёт моего действия или ответа')}
      ${tg('monitors', 'Мониторы (модерация и другие проверки)')}
      ${tg('awayOnly', 'Только когда я не работаю (5+ мин)')}
      ${p.awayOnly ? `<div class="hint">«Работаю» — трогаю мышь или клавиатуру в Unity, Claude, ChatGPT (Codex), Cursor, в этой программе или на рабочем сайте в Chrome
        (список — в «Статистике»). Пришло, пока работаешь, — ждёт: поработал после этого хоть раз — значит, видел, и в Telegram не придёт. Придёт, только если с момента события ты 5 минут не работал (ушёл или сидишь на других сайтах).
        ${presenceLine(t.presence)}${t.deferred ? ` <b>Отложено: ${t.deferred}</b>` : ''}</div>` : ''}
      ${remoteSection(t, p)}
      ${t.error ? `<div class="err">${esc(t.error)}</div>` : ''}
      ${t.tokenBroken ? `<div class="hint">Токен — у @BotFather: <code>/mybots</code> → @${esc(t.username)} → API Token.</div>
        <div class="field"><input id="tg-token" type="password" placeholder="Токен бота" spellcheck="false" autocomplete="off"><button class="btn primary" data-tg="save">Сохранить</button></div>` : ''}
      ${msg}
      <div class="actions">
        <button class="btn" data-tg="test">${PLANE} Отправить тестовое</button>
        <button class="btn ghost danger" data-tg="disconnect">Отключить</button>
      </div>
      <div class="hint">В боте работает команда <code>/status</code> — сводка по всем проектам, <code>/help</code> — что ещё умеет бот.</div>`;
  }
  if (html !== tgHtml) { $('tg-body').innerHTML = html; tgHtml = html; }
}

/** «Сейчас: работаешь в Unity» / «не работаешь 12 мин» — видно, как программа тебя понимает. */
function presenceLine(pr) {
  if (!pr) return '';
  if (!pr.live) return '<br>Активное окно узнать не удалось — считаю по мыши и клавиатуре в любом окне.';
  if (!pr.away) return `<br>Сейчас: работаешь${pr.lastApp ? ' в ' + esc(pr.lastApp) : ''}.`;
  const min = Math.max(5, Math.round((Date.now() - pr.lastWorkAt) / 60000));
  return `<br>Сейчас: не работаешь ${min} мин — сообщения уходят сразу.`;
}

const STT_TITLE = { groq: 'Groq', openai: 'OpenAI' };
function remoteSection(t, p) {
  const r = t.remote || {};
  const toggle = (key, label, sub) => `<label class="toggle"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" data-tgpref="${key}" ${p[key] ? 'checked' : ''}><i></i></label>`;
  let h = `<div class="group-label">Задачи из Telegram</div>
    ${toggle('commands', 'Принимать задачи текстом и голосом', 'Бот отдаст их Claude Code или Codex в нужном проекте')}`;
  if (!p.commands) return h;
  h += `
    <label class="mf"><span>Что агенту можно без спроса</span><select data-tgremote="perm">
      ${opt('auto', 'Сам решает, что безопасно (рекомендую)', r.perm)}${opt('edits', 'Только правки файлов в проекте', r.perm)}${opt('full', 'Всё без ограничений', r.perm)}</select></label>
    ${r.perm === 'full' ? '<div class="hint warn-text">Агент сможет выполнить любую команду на этом компьютере по сообщению из твоего чата.</div>' : ''}
    <label class="mf"><span>Кому отдавать задачу, если не сказал «клод» или «кодекс»</span><select data-tgremote="agent">
      ${opt('auto', 'Кто последним работал в проекте', r.agent)}${opt('claude', 'Claude Code', r.agent)}${opt('codex', 'Codex', r.agent)}</select></label>
    ${toggle('confirm', 'Спрашивать перед запуском', 'Кнопки «Запустить» / «Другой проект» под каждой задачей')}
    <div class="group-label">Голосовые сообщения</div>`;
  if (r.sttKey) {
    h += `<div class="stt-ok"><span>✓ Распознаёт ${esc(STT_TITLE[r.sttProvider] || r.sttProvider)}</span><button class="btn ghost-plain" data-tg="stt-remove">Убрать ключ</button></div>`;
  } else {
    h += `
      <label class="mf"><span>Сервис распознавания речи</span><select data-tgremote="sttProvider">
        ${opt('groq', 'Groq — бесплатный ключ', r.sttProvider)}${opt('openai', 'OpenAI — платный ключ API', r.sttProvider)}</select></label>
      <div class="field" style="margin-top:8px"><input id="tg-stt-key" type="password" placeholder="${r.sttProvider === 'openai' ? 'sk-…' : 'gsk_…'}" spellcheck="false" autocomplete="off"><button class="btn primary" data-tg="stt-save">Сохранить</button></div>
      <button class="link" data-tg="stt-page">Где взять ключ ${esc(STT_TITLE[r.sttProvider] || '')}</button>`;
  }
  h += `<div class="hint">Напиши или скажи: «в проекте &lt;название&gt; исправь баг с кнопкой» — проект найду сам, «кодекс» в тексте — отдам Codex.
    Ответ на моё сообщение о сессии уйдёт в эту сессию. В боте: <code>/projects</code>, <code>/stop</code>.</div>`;
  return h;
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
    tgMsg = r && r.ok ? (r.kept ? { ok: true, text: 'Токен обновлён — отправил сообщение в Telegram' } : null)
      : { ok: false, text: (r && r.error) || 'Не получилось' };
    tgHtml = ''; renderTelegram();
    if (r && r.ok && !r.kept) cgh.action({ type: 'tg-open-link' }); // тот же бот и чат — привязывать заново не нужно
    return;
  }
  if (act === 'test') {
    b.disabled = true;
    const r = await cgh.action({ type: 'tg-test' });
    tgMsg = r && r.ok ? { ok: true, text: 'Отправил — проверь Telegram' } : { ok: false, text: (r && r.error) || 'Не получилось' };
    tgHtml = ''; renderTelegram();
    return;
  }
  if (act === 'stt-page') return cgh.action({ type: 'tg-stt-page', provider: ((state.telegram || {}).remote || {}).sttProvider || 'groq' });
  if (act === 'stt-save' || act === 'stt-remove') {
    const provider = ((state.telegram || {}).remote || {}).sttProvider || 'groq';
    const key = act === 'stt-save' ? ($('tg-stt-key') || {}).value || '' : '';
    if (act === 'stt-save' && !key.trim()) return;
    b.disabled = true;
    const r = await cgh.action({ type: 'tg-stt-key', provider, key });
    tgMsg = r && r.ok ? { ok: true, text: act === 'stt-save' ? 'Ключ сохранён — пришли боту голосовое' : 'Ключ убран' } : { ok: false, text: (r && r.error) || 'Не получилось' };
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
  if (e.key === 'Enter' && e.target.id === 'tg-stt-key') { const b = $('tg-body').querySelector('[data-tg="stt-save"]'); if (b) b.click(); }
});
$('tg-body').addEventListener('change', e => {
  const inp = e.target.closest('[data-tgpref]');
  if (inp) cgh.action({ type: 'tg-pref', key: inp.dataset.tgpref, value: inp.checked });
  const sel = e.target.closest('[data-tgremote]');
  if (sel) cgh.action({ type: 'tg-remote', patch: { [sel.dataset.tgremote]: sel.value } });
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

// ───────── «выключить компьютер после сессии» ─────────
let awHtml = '';

function renderAfterWork() {
  const aw = state && state.afterWork;
  let html = '';
  if (aw) {
    const verb = aw.mode === 'sleep' ? 'Усыплю' : 'Выключу';
    const who = aw.title ? `«${esc(aw.title)}»` : 'сессии';
    const others = (aw.blockers || []).map(b => `${b.title ? '«' + esc(b.title) + '»' : 'сессия'}${b.project ? ' · ' + esc(b.project) : ''}`).join(', ') + (aw.more ? ` и ещё ${aw.more}` : '');
    const sub = {
      wait: `Сессия ещё работает${aw.project ? ' · ' + esc(aw.project) : ''}. Пока жду, Windows не уснёт сама.`,
      others: `${who} закончила. Жду другие: ${others}`,
      settle: `Все закончили. Проверяю <b data-left="${aw.settleUntil}"></b>, не продолжат ли`,
      countdown: `${aw.mode === 'sleep' ? 'Сон' : 'Выключение'} через <b data-left="${aw.deadline}"></b>`,
    }[aw.phase] || '';
    html = `
      <div class="up-row">
        <div class="up-icon">${POWER}</div>
        <div class="up-text"><div class="up-title">${verb} компьютер после ${who}</div><div class="up-sub">${sub}</div></div>
        <div class="up-actions">
          ${aw.phase === 'countdown' ? '' : `<button class="btn ghost-plain" data-aw="mode" data-mode="${aw.mode === 'sleep' ? 'shutdown' : 'sleep'}">${aw.mode === 'sleep' ? 'Лучше выключить' : 'Лучше сон'}</button>`}
          <button class="btn${aw.phase === 'countdown' ? ' up-go' : ''}" data-aw="cancel">Отменить</button>
        </div>
      </div>`;
  }
  if (html !== awHtml) {
    awHtml = html;
    const box = $('afterwork');
    box.innerHTML = html;
    box.className = 'update afterwork' + (aw && aw.phase === 'countdown' ? ' u-error' : '');
    box.hidden = !html;
    tickLeft();
  }
}

/** Оставшееся время у обратных отсчётов: «0:42». */
function tickLeft() {
  document.querySelectorAll('[data-left]').forEach(el => {
    const s = Math.max(0, Math.ceil((+el.dataset.left - Date.now()) / 1000));
    el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });
}
setInterval(tickLeft, 1000);

document.addEventListener('click', e => {
  const b = e.target.closest('[data-aw]');
  if (!b) return;
  if (b.dataset.aw === 'cancel') cgh.action({ type: 'afterwork-cancel' });
  if (b.dataset.aw === 'mode') cgh.action({ type: 'afterwork-mode', mode: b.dataset.mode });
});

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
// У площадки может быть несколько аккаунтов; у каждого свой вход и свои проекты — билд проекта
// уходит в привязанный к нему аккаунт. Вход: «Войти» открывает кабинет в профиле Chrome,
// «Я вошёл» забирает вход в программу. Всё остальное — в меню «⋯».
let pfHtml = '';
let pfMsg = {};      // `${площадка}:${аккаунт}` → { ok, text }
let pfMenu = '';     // у какого аккаунта открыто меню «⋯»
let pfRename = '';   // какой аккаунт сейчас переименовывают
let pfPick = '';     // у какого аккаунта показан выбор профиля Chrome
const PF_STATE = { ok: 'вход есть', login: 'нужен вход', waiting: 'ждёт входа', checking: 'проверяю…', error: 'ошибка' };

function pfState() {
  const s = (state && state.platforms) || {};
  return Array.isArray(s) ? { list: s, profiles: [] } : { list: s.list || [], profiles: s.profiles || [] };
}

function pfProjectName(key) {
  const p = ((state && state.projects) || []).find(x => x.key === key);
  return p ? p.name : String(key).split(/[\\/]/).filter(Boolean).pop() || key;
}

function pfProfileLabel(p) { return p.email ? `${p.name} · ${p.email}` : p.name; }

function pfAccount(p, a, profiles) {
  const l = a.login || {};
  const key = p.id + ':' + a.id;
  const many = p.accounts.length > 1;
  const st = `<span class="pf-st s-${esc(l.state || 'none')}">${esc(PF_STATE[l.state] || 'нужен вход')}</span>`;
  const profDir = a.profile || 'Default';
  const prof = profiles.find(x => x.dir === profDir);
  const viaChrome = profiles.length > 0 && (a.profile || a.mode === 'chrome');

  // имя аккаунта: обычный текст, по «Переименовать» — поле ввода
  const title = pfRename === key
    ? `<input class="pf-acc-name" data-pfname="1" value="${esc(a.name)}" spellcheck="false">`
    : `<span class="pf-acc-title">${esc(a.name)}</span>`;

  // проекты нужны, только когда аккаунтов несколько: иначе всё уходит в единственный
  let projects = '';
  if (many) {
    const chips = (a.projects || []).map(k =>
      `<span class="pf-chip">${esc(pfProjectName(k))}<button data-pf="unproj" data-key="${esc(k)}" title="Отвязать проект">×</button></span>`).join('');
    const mine = new Set(a.projects || []);
    const avail = ((state && state.projects) || []).filter(x => !mine.has(x.key) && x.name !== 'Чаты без проекта');
    const add = avail.length ? `
      <select class="pf-sel small" data-pfproj="1" title="Билды этого проекта пойдут в этот аккаунт">
        <option value="">+ проект</option>
        ${avail.map(x => `<option value="${esc(x.key)}">${esc(x.name)}</option>`).join('')}
      </select>` : '';
    projects = `<div class="pf-projects"><span class="pf-lbl">Проекты:</span>${chips || '<span class="pf-none">не выбраны</span>'}${add}</div>`;
  }

  // главное действие — только когда входа нет
  let action = '';
  if (l.state === 'waiting') {
    action = `<div class="pf-actions">
      <button class="btn small" data-pf="import">Я вошёл</button>
      <a href="#" class="pf-link" data-pf="login">открыть ещё раз</a></div>`;
  } else if (l.state !== 'ok' && l.state !== 'checking' || pfPick === key) {
    const pick = viaChrome || pfPick === key ? `
      <select class="pf-sel" data-pfprofile="1" title="Профиль Chrome, в котором ты входишь в этот аккаунт">
        ${profiles.map(x => `<option value="${esc(x.dir)}" ${x.dir === profDir ? 'selected' : ''}>${esc(pfProfileLabel(x))}</option>`).join('')}
      </select>` : '';
    action = `<div class="pf-actions">
      ${pick ? `<span class="pf-lbl">Профиль Chrome:</span>${pick}` : ''}
      <button class="btn small" data-pf="login" data-via="${pick ? 'chrome' : 'app'}" ${p.url ? '' : 'disabled'}>Войти</button></div>`;
  }

  const note = l.text && l.state !== 'ok' && l.state !== 'checking' ? `<div class="pf-note">${esc(l.text)}</div>` : '';
  // мост в профиле не на связи — без него «Я вошёл» не сработает
  const bridgeNote = viaChrome && prof && !prof.bridge && l.state !== 'ok' ? `
    <div class="pf-note">В профиле «${esc(prof.name)}» ещё нет расширения-моста программы.
      <a href="#" data-pf="ext-install">Поставить</a> · <a href="#" data-pf="bind">уже поставил</a></div>` : '';

  const menu = pfMenu === key ? `
    <div class="pf-menu">
      <button data-pf="check">Проверить вход</button>
      ${profiles.length ? '<button data-pf="relogin">Войти заново через Chrome</button>' : ''}
      ${profiles.length ? '<button data-pf="pick">Сменить профиль Chrome</button>' : ''}
      <button data-pf="login" data-via="app">Войти в окне программы</button>
      <button data-pf="rename">Переименовать</button>
      ${many ? '<button data-pf="remove" class="danger">Удалить аккаунт</button>' : ''}
    </div>` : '';

  const m = pfMsg[key];
  return `
    <div class="pf-acc" data-acc="${esc(a.id)}">
      <div class="pf-head">${title}${st}<button class="pf-x" data-pf="menu" title="Ещё">⋯</button></div>
      ${menu}${projects}${action}${note}${bridgeNote}
      ${m ? `<div class="${m.ok ? 'ok-line' : 'err'}">${esc(m.text)}</div>` : ''}
    </div>`;
}

function renderPlatforms() {
  if ($('pf-sheet').hidden) return;
  const { list, profiles } = pfState();
  const ae = document.activeElement;
  if (ae && ae.dataset && (ae.dataset.pfurl || ae.dataset.pfname)) return; // не перерисовываем, пока пользователь вводит
  const rows = list.map(p => {
    const up = p.upload && p.upload.ready
      ? '<span class="pf-up on">автозагрузка</span>'
      : '<span class="pf-up" title="Рецепт загрузки для этой площадки ещё не настроен: билд пока загружаешь ты, программа напомнит">загрузка вручную</span>';
    const m = pfMsg[p.id];
    return `
      <div class="pf-row" data-id="${esc(p.id)}">
        <div class="pf-head">
          <span class="pf-name">${esc(p.title)}</span>${up}
        </div>
        <input class="pf-url" data-pfurl="1" value="${esc(p.url)}" placeholder="Адрес кабинета, https://…" spellcheck="false">
        ${m ? `<div class="${m.ok ? 'ok-line' : 'err'}">${esc(m.text)}</div>` : ''}
        <div class="pf-accs">${p.accounts.map(a => pfAccount(p, a, profiles)).join('')}</div>
        <button class="pf-add" data-pf="add" title="Ещё один кабинет на этой площадке — например, на другую почту">+ ещё аккаунт</button>
      </div>`;
  }).join('');
  const html = `
    <p class="hint" style="margin-top:0">Войди в кабинет один раз — дальше ИИ просит программу загрузить билд в
      <b>черновик</b>, на модерацию отправляешь ты. Ключи входа ИИ не видит.
      Если на площадке у тебя несколько кабинетов — «+ ещё аккаунт» и выбери, какие проекты куда.</p>
    <div class="pf-list">${rows}</div>`;
  if (html !== pfHtml) { $('pf-body').innerHTML = html; pfHtml = html; }
}

function openPlatforms() { pfMsg = {}; pfMenu = pfRename = pfPick = ''; pfHtml = ''; $('pf-sheet').hidden = false; renderPlatforms(); }
function closePlatforms() { $('pf-sheet').hidden = true; }
$('btn-pf').addEventListener('click', openPlatforms);
$('pf-close').addEventListener('click', closePlatforms);
$('pf-sheet').addEventListener('click', e => { if (e.target === $('pf-sheet')) closePlatforms(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePlatforms(); });

function pfFind(id) { return pfState().list.find(x => x.id === id); }
function pfRerender() { pfHtml = ''; renderPlatforms(); }
function pfSay(key, r, okText) {
  if (r && r.ok === false) pfMsg[key] = { ok: false, text: r.error || 'Не получилось' };
  else if (okText) pfMsg[key] = { ok: true, text: okText };
  else delete pfMsg[key];
  pfRerender();
}

async function savePfUrl(inp) {
  const id = inp.closest('.pf-row').dataset.id;
  const p = pfFind(id);
  if (!p || p.url === inp.value.trim()) return;
  const r = await cgh.action({ type: 'pf-set-url', id, url: inp.value });
  inp.blur();
  pfSay(id, r && r.ok ? r : { ok: false, error: (r && r.error) || 'Не получилось' }, 'Адрес сохранён');
}
async function savePfName(inp) {
  const id = inp.closest('.pf-row').dataset.id, acc = inp.closest('.pf-acc').dataset.acc;
  const r = await cgh.action({ type: 'pf-acc-update', id, acc, patch: { name: inp.value } });
  pfRename = '';
  inp.blur();
  pfSay(id + ':' + acc, r);
}
$('pf-body').addEventListener('change', e => {
  const t = e.target, row = t.closest('.pf-row'), accEl = t.closest('.pf-acc');
  if (t.dataset.pfurl) return savePfUrl(t);
  if (t.dataset.pfname) return savePfName(t);
  if (!row || !accEl) return;
  const id = row.dataset.id, acc = accEl.dataset.acc;
  if (t.dataset.pfprofile) return cgh.action({ type: 'pf-acc-update', id, acc, patch: { profile: t.value } });
  if (t.dataset.pfproj && t.value) return cgh.action({ type: 'pf-acc-update', id, acc, patch: { addProject: t.value } });
});
$('pf-body').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  if (e.target.dataset.pfurl) savePfUrl(e.target);
  if (e.target.dataset.pfname) savePfName(e.target);
});
$('pf-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-pf]');
  if (!b) return;
  e.preventDefault();
  const act = b.dataset.pf;
  const row = b.closest('.pf-row');
  if (!row) return;
  const id = row.dataset.id;
  if (act === 'add') return pfSay(id, await cgh.action({ type: 'pf-acc-add', id }));
  const accEl = b.closest('.pf-acc');
  if (!accEl) return;
  const acc = accEl.dataset.acc, key = id + ':' + acc;
  const a = ((pfFind(id) || {}).accounts || []).find(x => x.id === acc) || {};
  const profile = a.profile || 'Default';
  if (act === 'menu') { pfMenu = pfMenu === key ? '' : key; return pfRerender(); }
  pfMenu = '';
  if (act === 'rename') {
    pfRename = key; pfRerender();
    const inp = accEl.parentNode && $('pf-body').querySelector(`.pf-row[data-id="${id}"] .pf-acc[data-acc="${acc}"] [data-pfname]`);
    if (inp) { inp.focus(); inp.select(); }
    return;
  }
  if (act === 'pick') { pfPick = pfPick === key ? '' : key; return pfRerender(); }
  if (act === 'unproj') return cgh.action({ type: 'pf-acc-update', id, acc, patch: { removeProject: b.dataset.key } });
  if (act === 'remove') {
    if (!confirm(`Удалить аккаунт «${a.name}»? Вход в него в программе тоже удалится.`)) return pfRerender();
    return pfSay(id, await cgh.action({ type: 'pf-acc-remove', id, acc }));
  }
  if (act === 'ext-install') {
    await cgh.action({ type: 'chrome-open-extensions', profile });
    return pfSay(key, { ok: true }, 'В Chrome открылась страница с инструкцией — сделай 3 шага оттуда. Когда расширение встанет, надпись здесь пропадёт сама.');
  }
  if (act === 'bind') {
    await cgh.action({ type: 'pf-bind', profile });
    return pfSay(key, { ok: true }, 'Проверяю мост в этом профиле — через пару секунд надпись пропадёт');
  }
  if (act === 'login' || act === 'relogin') {
    pfPick = '';
    return pfSay(key, await cgh.action({ type: 'pf-login', id, acc, via: act === 'relogin' ? 'chrome' : b.dataset.via || undefined }));
  }
  if (act === 'check' || act === 'import') {
    b.disabled = true;
    delete pfMsg[key];
    pfRerender();
    const r = await cgh.action({ type: act === 'check' ? 'pf-check' : 'pf-import', id, acc });
    if (r && r.ok === false) pfSay(key, r);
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
  ai: { name: 'Спросить ИИ', sub: 'ИИ следит за темой в интернете: новости, слухи, утечки' },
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
      <label class="mf"><span>За чем следить</span><textarea data-mf="prompt" rows="4" placeholder="Новая версия ChatGPT. (Слухи не нужны — допиши «только официально».)">${esc(f.prompt)}</textarea></label>
      ${aiFieldsHtml(f)}`;
  } else {
    fields = `
      <label class="mf"><span>Игра</span><input data-mf="subtitle" value="${esc(f.subtitle)}" placeholder="как подписать карточку"></label>
      <label class="mf"><span>Черновики: по одному в строке, номер или ссылка, потом подпись</span><textarea data-mf="apps" rows="3" placeholder="658412 мой-аккаунт&#10;https://games.yandex.ru/console/games/659117 вторая-организация" spellcheck="false">${esc(f.apps)}</textarea></label>
      <div class="hint">Номер — ID игры в консоли Яндекс Игр (число в адресе её страницы). Организацию программа найдёт сама. После сохранения нажми на карточке «Войти» или «Через Chrome».</div>`;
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
      <div class="hint">${esc(who)} сам ищет в интернете всё новое по теме — официальные новости, статьи, слухи и утечки — и сообщает
        только то, о чём ещё не говорил. Каждая проверка тратит ${cost}, поэтому не ставь слишком часто. «Быстро» — дешевле всего.${warn}</div>`;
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

cgh.onState(s => { state = s; render(); renderTelegram(); renderChromeSheet(); renderUpdate(); renderAfterWork(); renderAgents(); renderPlatforms(); renderMonSheet(); autoOpenAgents(); });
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
