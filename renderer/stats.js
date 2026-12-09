'use strict';
/* global cgh, state, $, esc */
// Лист «Статистика»: сколько ты работал по дням (src/presence.js считает время в Unity, агентах и программе).

// Группы и их цвета — фиксированный порядок категориальной палитры (проверена на тёмном фоне программы).
const ST_GROUPS = [
  { id: 'unity', label: 'Unity', color: '#338ced', apps: ['Unity'] },
  { id: 'claude', label: 'Claude', color: '#e76624', apps: ['Claude'] },
  { id: 'agents', label: 'ChatGPT (Codex) и Cursor', color: '#00a888', apps: ['Codex', 'Cursor'] },
  { id: 'app', label: 'Программа', color: '#d28e05', apps: ['GameHelperAI'] },
  { id: 'web', label: 'Рабочие сайты', color: '#e24d8b', apps: ['Браузер'] },
];
const ST_WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const ST_MON = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
let stRange = 14;
let stHtml = '';
let stHover = false; // пока мышь над графиком, не перерисовываем (иначе пропадёт подсказка)

function stDate(key) { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); }
function stDayLabel(key) { const d = stDate(key); return `${ST_WD[d.getDay()]}, ${d.getDate()} ${ST_MON[d.getMonth()]}`; }

/** 26100 → «7 ч 15 мин» */
function stFmt(sec) {
  const m = Math.round((sec || 0) / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} ч ${r} мин` : `${h} ч`;
}

function stDays() {
  return ((state && state.worktime && state.worktime.days) || []).map(d => {
    const g = ST_GROUPS.map(x => x.apps.reduce((s, a) => s + (d.apps[a] || 0), 0));
    return { date: d.date, groups: g, total: g.reduce((a, b) => a + b, 0), sites: d.sites || {} };
  });
}

/** Раздел «Рабочие сайты»: что сейчас в Chrome, где работал, список правил. */
function stSites(days) {
  const b = (state && state.worktime && state.worktime.browser) || { live: false, sites: [], other: [] };
  const per = {};
  for (const d of days) for (const [h, s] of Object.entries(d.sites)) per[h] = (per[h] || 0) + s;
  const top = Object.entries(per).filter(([, s]) => s >= 60).sort((a, c) => c[1] - a[1]).slice(0, 6);
  const cur = !b.live
    ? '<div class="hint" style="margin-top:0">Мост в Chrome не на связи — браузер не учитывается. <button class="link" data-ws-chrome="1">Подключить Chrome</button></div>'
    : b.current
      ? `<div class="ws-now${b.current.work ? ' on' : ''}"><span>Сейчас в Chrome: <b>${esc(b.current.host)}</b> — ${b.current.work ? 'рабочий сайт' : 'не считается'}</span>
          ${b.current.work ? '' : `<button class="btn" data-ws-add="${esc(b.current.host)}">Сделать рабочим</button>`}</div>`
      : '<div class="hint" style="margin-top:0">Chrome сейчас не на переднем плане.</div>';
  const other = (b.other || []).filter(o => !b.current || o.host !== b.current.host);
  return `
    <div class="group-label" style="margin-top:16px">Рабочие сайты</div>
    ${cur}
    ${top.length ? `<div class="st-list" style="margin-top:6px">${top.map(([h, s]) => `<div class="st-row ws-row"><span>${esc(h)}</span><b>${stFmt(s)}</b></div>`).join('')}</div>` : ''}
    <div class="ws-chips">${(b.sites || []).map(r => `<span class="ws-chip">${esc(r)}<button data-ws-remove="${esc(r)}" title="Не считать рабочим">×</button></span>`).join('')}</div>
    <div class="field" style="margin-top:8px"><input id="ws-input" placeholder="Добавить сайт: github.com или yandex.ru/games/console" spellcheck="false" autocomplete="off"><button class="btn" data-ws-add="">Добавить</button></div>
    ${other.length ? `<div class="hint">Сегодня ещё был на: ${other.map(o => `<button class="link ws-sugg" data-ws-add="${esc(o.host)}" title="Сделать рабочим">+ ${esc(o.host)} · ${stFmt(o.sec)}</button>`).join(' ')}</div>` : ''}
    <div class="hint">Вкладка считается рабочей, если её сайт (или поддомен) есть в списке. Программе приходит только сайт
      активной вкладки, и всё остаётся на этом компьютере: в статистику пишется время по рабочим сайтам,
      остальные сайты нигде не сохраняются.</div>`;
}

/** Скруглённая только сверху колонка (низ стоит на оси). */
function stTopRound(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function stChart(days) {
  const W = 412, H = 190, L = 34, R = 6, T = 10, B = 24;
  const iw = W - L - R, ih = H - T - B;
  const maxSec = Math.max(3600, ...days.map(d => d.total));
  const stepH = maxSec > 10 * 3600 ? 4 : maxSec > 5 * 3600 ? 2 : 1; // шаг сетки в часах
  const top = Math.ceil(maxSec / 3600 / stepH) * stepH * 3600;
  const y = s => T + ih - (s / top) * ih;
  const slot = iw / days.length;
  const bw = Math.max(4, Math.min(22, slot - (days.length > 20 ? 3 : 6)));
  let g = '';
  for (let h = 0; h <= top / 3600; h += stepH) {
    const yy = y(h * 3600);
    g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" class="st-grid"/>`;
    g += `<text x="${L - 6}" y="${yy + 3.5}" class="st-ax" text-anchor="end">${h} ч</text>`;
  }
  const today = days.length - 1;
  days.forEach((d, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    let acc = 0;
    const segs = d.groups.map((v, k) => ({ v, k })).filter(s => s.v > 0);
    segs.forEach((s, j) => {
      const y0 = y(acc), y1 = y(acc + s.v);
      acc += s.v;
      const h = y0 - y1 - (j > 0 ? 2 : 0); // снизу у сегмента — зазор 2px цвета фона
      if (h < 0.5) return;
      const color = ST_GROUPS[s.k].color;
      g += j === segs.length - 1
        ? `<path d="${stTopRound(x, y1, bw, h, 4)}" fill="${color}"/>`
        : `<rect x="${x}" y="${y1}" width="${bw}" height="${h}" fill="${color}"/>`;
    });
    const every = days.length > 20 ? 3 : days.length > 10 ? 2 : 1;
    if ((today - i) % every === 0) {
      const dt = stDate(d.date);
      g += `<text x="${L + i * slot + slot / 2}" y="${H - 7}" class="st-ax${i === today ? ' st-today' : ''}" text-anchor="middle">${i === today ? 'сегодня' : dt.getDate()}</text>`;
    }
    // зона наведения — во всю колонку, больше самой полоски
    g += `<rect x="${L + i * slot}" y="${T}" width="${slot}" height="${ih}" class="st-hit" data-st-day="${i}"/>`;
  });
  g += `<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" class="st-base"/>`;
  return `<div class="st-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Время работы по дням">${g}</svg><div class="st-tip" hidden></div></div>`;
}

function renderStats() {
  if ($('stats-sheet').hidden) return;
  const all = stDays();
  if (!all.length) { const h = '<p class="hint">Статистика появится, когда программа поработает немного.</p>'; if (h !== stHtml) { $('stats-body').innerHTML = h; stHtml = h; } return; }
  const days = all.slice(-stRange);
  const today = all[all.length - 1], yest = all[all.length - 2];
  const week = all.slice(-7), worked = week.filter(d => d.total >= 60);
  const avg = worked.length ? worked.reduce((a, d) => a + d.total, 0) / worked.length : 0;
  const sum = ST_GROUPS.map((_, k) => days.reduce((a, d) => a + d.groups[k], 0));
  const legend = ST_GROUPS.map((x, k) => sum[k] || x.id !== 'agents'
    ? `<span class="st-leg"><i style="background:${x.color}"></i>${esc(x.label)} <b>${stFmt(sum[k])}</b></span>` : '').join('');
  const list = all.slice(-7).reverse().map(d => `
    <div class="st-row"><span>${d === today ? 'Сегодня' : d === yest ? 'Вчера' : esc(stDayLabel(d.date))}</span>
      <b>${stFmt(d.total)}</b>
      <small>${ST_GROUPS.map((x, k) => d.groups[k] >= 60 ? `${esc(x.label)} ${stFmt(d.groups[k])}` : '').filter(Boolean).join(' · ')}</small></div>`).join('');
  const html = `
    <div class="st-hero">
      <div class="st-big">${stFmt(today.total)}</div>
      <div class="st-cap">сегодня${yest ? ` · вчера ${stFmt(yest.total)}` : ''}${avg ? ` · за неделю в среднем ${stFmt(avg)} в день` : ''}</div>
    </div>
    <div class="st-controls">
      <div class="seg">${[7, 14, 30].map(n => `<button class="${n === stRange ? 'on' : ''}" data-st-range="${n}">${n} дней</button>`).join('')}</div>
    </div>
    <div class="st-legend">${legend}</div>
    ${stChart(days)}
    <div class="group-label" style="margin-top:14px">Последние 7 дней</div>
    <div class="st-list">${list}</div>
    ${stSites(days)}
    <div class="hint">Время идёт, пока на экране Unity, Claude, ChatGPT (Codex), Cursor, эта программа или рабочий сайт в Chrome
      и ты трогал мышь или клавиатуру в последние 2 минуты. Остальные сайты, игры и мессенджеры не считаются.</div>`;
  const typing = document.activeElement && document.activeElement.id === 'ws-input';
  if (html !== stHtml && !stHover && !typing) { $('stats-body').innerHTML = html; stHtml = html; }
}

function openStats() { stHtml = ''; $('stats-sheet').hidden = false; renderStats(); }
function closeStats() { $('stats-sheet').hidden = true; }

$('btn-stats').addEventListener('click', openStats);
$('stats-close').addEventListener('click', closeStats);
$('stats-sheet').addEventListener('click', e => { if (e.target === $('stats-sheet')) closeStats(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeStats(); });
$('stats-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-st-range]');
  if (b) { stRange = +b.dataset.stRange; renderStats(); return; }
  const add = e.target.closest('[data-ws-add]');
  if (add) {
    const inp = $('ws-input');
    const site = add.dataset.wsAdd || (inp && inp.value) || '';
    if (!site.trim()) return;
    const r = await cgh.action({ type: 'worksite-add', site });
    if (r && r.ok === false) { alert(r.error); return; }
    if (inp && !add.dataset.wsAdd) inp.value = '';
    if (document.activeElement) document.activeElement.blur();
    stHtml = ''; renderStats();
    return;
  }
  if (e.target.closest('[data-ws-chrome]')) { closeStats(); openChromeSheet(); return; }
  const rm = e.target.closest('[data-ws-remove]');
  if (rm) { await cgh.action({ type: 'worksite-remove', site: rm.dataset.wsRemove }); stHtml = ''; renderStats(); }
});
$('stats-body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'ws-input') { const b = $('stats-body').querySelector('[data-ws-add=""]'); if (b) b.click(); }
});

// подсказка при наведении на день
$('stats-body').addEventListener('mousemove', e => {
  const chart = e.target.closest('.st-chart');
  const tip = chart && chart.querySelector('.st-tip');
  const hit = e.target.closest('[data-st-day]');
  document.querySelectorAll('.st-hit.on').forEach(x => { if (x !== hit) x.classList.remove('on'); });
  stHover = !!chart;
  if (!tip) return;
  if (!hit) { tip.hidden = true; return; }
  hit.classList.add('on');
  const d = stDays().slice(-stRange)[+hit.dataset.stDay];
  if (!d) return;
  tip.innerHTML = `<b>${esc(stDayLabel(d.date))}</b><div class="st-tip-total">${stFmt(d.total)}</div>` +
    ST_GROUPS.map((x, k) => d.groups[k] >= 30 ? `<div><i style="background:${x.color}"></i>${esc(x.label)}<span>${stFmt(d.groups[k])}</span></div>` : '').join('');
  tip.hidden = false;
  const r = chart.getBoundingClientRect(), hr = hit.getBoundingClientRect();
  const left = Math.min(r.width - tip.offsetWidth - 4, Math.max(4, hr.left - r.left + hr.width / 2 - tip.offsetWidth / 2));
  tip.style.left = left + 'px';
});
$('stats-body').addEventListener('mouseleave', () => {
  stHover = false;
  const tip = $('stats-body').querySelector('.st-tip');
  if (tip) tip.hidden = true;
});

cgh.onState(() => setTimeout(renderStats, 0));
