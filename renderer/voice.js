'use strict';
/* global cgh, state, $, esc */
// Лист «Голосовые команды»: кодовое слово, которое программа слушает всегда (src/wake.js).

const MIC = '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg>';
let vHtml = '';
let vMsg = null;
let vBusy = false;

function voiceState() { return (state && state.wake) || { enabled: false, word: 'ГеймХелпер', variants: [], state: 'off' }; }

function renderVoice() {
  const w = voiceState();
  const dot = $('voice-dot');
  if (dot) {
    dot.hidden = !w.enabled;
    dot.classList.toggle('warn', w.enabled && w.state !== 'listening');
  }
  if ($('voice-sheet').hidden) return;
  const msg = vMsg ? `<div class="${vMsg.ok ? 'ok-line' : 'err'}">${esc(vMsg.text)}</div>` : '';
  const status = {
    off: w.enabled ? 'Запускаю…' : 'Выключено',
    downloading: `Скачиваю распознавание речи (≈50 МБ, один раз)… ${w.progress || 0}%`,
    loading: 'Загружаю распознавание…',
    listening: `Слушаю «${w.word}»${w.device ? ' · ' + w.device : ''}`,
    error: 'Ошибка: ' + (w.error || 'не получилось'),
  }[w.state] || w.state;
  const live = w.state === 'listening';
  let html = `
    <label class="toggle"><span>Слушать кодовое слово<small>Скажи слово и команду: «${esc(w.word)}, в проекте &lt;название&gt; собери билд»</small></span>
      <input type="checkbox" data-wake="enable" ${w.enabled ? 'checked' : ''} ${vBusy ? 'disabled' : ''}><i></i></label>
    <div class="wake-status ${live ? 'on' : w.state === 'error' ? 'bad' : ''}">${live ? '<span class="wake-pulse"></span>' : w.state === 'downloading' || w.state === 'loading' ? '<span class="spinner"></span>' : ''}<span>${esc(status)}</span></div>
    ${w.state === 'downloading' ? `<div class="wake-bar"><i style="width:${w.progress || 0}%"></i></div>` : ''}
    <label class="mf"><span>Кодовое слово</span></label>
    <div class="field"><input id="wake-word" value="${esc(w.word)}" spellcheck="false" autocomplete="off" maxlength="40"><button class="btn" data-wake="word">Сохранить</button></div>
    ${msg}
    <div class="group-label" style="margin-top:14px">Научить программу слышать слово</div>
    <div class="hint" style="margin-top:2px">Офлайн-распознавание может слышать придуманное слово по-своему — как похожие обычные слова.
      Нажми «Научить» и скажи слово ${w.trainN || 3} раза с паузами — программа запомнит, как оно звучит у тебя.</div>
    <div class="actions" style="margin-top:8px">
      <button class="btn primary" data-wake="train" ${live && w.training == null ? '' : 'disabled'}>${MIC} ${w.training != null ? `Говори… ${w.training} из ${w.trainN}` : 'Научить'}</button>
      ${w.variants && w.variants.length ? '<button class="btn ghost-plain" data-wake="forget">Забыть</button>' : ''}
    </div>
    ${w.variants && w.variants.length ? `<div class="hint">Слышу как: ${w.variants.map(v => '«' + esc(v) + '»').join(' · ')}</div>` : ''}
    ${w.last ? `<div class="group-label" style="margin-top:14px">Последняя команда</div>
      <div class="wake-last ${w.last.ok ? 'ok' : 'bad'}"><b>${esc(w.last.text || '—')}</b><span>${esc(w.last.msg || '')}</span></div>` : ''}
    ${w.hasKey ? '' : '<div class="hint warn-text">Нет ключа распознавания (Groq) — команда будет распознаваться офлайн, хуже. Ключ добавляется в панели Telegram → «Голосовые сообщения».</div>'}
    <div class="hint">Микрофон слушается только на этом компьютере. В интернет (Groq) уходит лишь фраза, в которой прозвучало кодовое слово.
      Проект надо назвать — иначе программа ничего не запустит. «кодекс» / «клод» выбирают ИИ.</div>`;
  if (html !== vHtml) {
    const focus = document.activeElement && document.activeElement.id === 'wake-word';
    const val = focus ? document.activeElement.value : null;
    $('voice-body').innerHTML = html; vHtml = html;
    if (focus) { const i = $('wake-word'); i.value = val; i.focus(); }
  }
}

function openVoice() { vMsg = null; vHtml = ''; $('voice-sheet').hidden = false; renderVoice(); }
function closeVoice() { $('voice-sheet').hidden = true; }

$('btn-voice').addEventListener('click', openVoice);
$('voice-close').addEventListener('click', closeVoice);
$('voice-sheet').addEventListener('click', e => { if (e.target === $('voice-sheet')) closeVoice(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeVoice(); });

async function saveWord() {
  const r = await cgh.action({ type: 'wake-word', word: $('wake-word').value });
  vMsg = r && r.ok ? { ok: true, text: 'Сохранил. Нажми «Научить», чтобы программа лучше его слышала.' } : { ok: false, text: (r && r.error) || 'Не получилось' };
  vHtml = ''; renderVoice();
}

$('voice-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-wake]');
  if (!b || b.tagName === 'INPUT') return;
  const act = b.dataset.wake;
  if (act === 'word') return saveWord();
  if (act === 'train') {
    const r = await cgh.action({ type: 'wake-train' });
    if (r && !r.ok) { vMsg = { ok: false, text: r.error }; vHtml = ''; renderVoice(); }
  }
  if (act === 'forget') cgh.action({ type: 'wake-forget' });
});
$('voice-body').addEventListener('change', async e => {
  const inp = e.target.closest('[data-wake="enable"]');
  if (!inp) return;
  vBusy = true; vMsg = null; vHtml = ''; renderVoice();
  const r = await cgh.action({ type: 'wake-enable', value: inp.checked });
  vBusy = false;
  if (r && !r.ok) vMsg = { ok: false, text: r.error || 'Не получилось' };
  vHtml = ''; renderVoice();
});
$('voice-body').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'wake-word') saveWord(); });

cgh.onState(() => setTimeout(renderVoice, 0)); // после app.js: state уже новый
cgh.getState().then(() => setTimeout(renderVoice, 50));
