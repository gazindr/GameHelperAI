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
    <div class="group-label" style="margin-top:14px">Точное распознавание команды</div>
    ${w.hasKey
      ? `<div class="stt-ok"><span>✓ Команды распознаёт ${w.sttProvider === 'openai' ? 'OpenAI' : 'Groq'}</span><button class="btn ghost-plain" data-wake="key-remove">Убрать ключ</button></div>`
      : `<div class="hint" style="margin-top:2px">Необязательно: без ключа команда распознаётся офлайн, но хуже. С бесплатным ключом Groq — точно
          (Telegram-бот для этого не нужен).</div>
        <label class="mf"><span>Сервис</span><select data-wake="provider">
          <option value="groq"${w.sttProvider !== 'openai' ? ' selected' : ''}>Groq — бесплатный ключ</option>
          <option value="openai"${w.sttProvider === 'openai' ? ' selected' : ''}>OpenAI — платный ключ API</option></select></label>
        <div class="field" style="margin-top:8px"><input id="wake-key" type="password" placeholder="${w.sttProvider === 'openai' ? 'sk-…' : 'gsk_…'}" spellcheck="false" autocomplete="off"><button class="btn primary" data-wake="key-save">Сохранить</button></div>
        <button class="link" data-wake="key-page">Где взять ключ ${w.sttProvider === 'openai' ? 'OpenAI' : 'Groq'}</button>`}
    <div class="hint">Микрофон слушается только на этом компьютере. В интернет (Groq) уходит лишь фраза, в которой прозвучало кодовое слово.
      Проект надо назвать — иначе программа ничего не запустит. «кодекс» / «клод» выбирают ИИ.</div>`;
  if (html !== vHtml) {
    // перерисовка не должна стирать то, что сейчас набирают
    const keep = ['wake-word', 'wake-key'].map(id => ({ id, el: $(id) })).filter(x => x.el)
      .map(x => ({ id: x.id, value: x.el.value, focus: document.activeElement === x.el }));
    $('voice-body').innerHTML = html; vHtml = html;
    for (const k of keep) { const i = $(k.id); if (i && k.id === 'wake-key' || i && k.focus) i.value = k.value; if (i && k.focus) i.focus(); }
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
  if (act === 'key-page') cgh.action({ type: 'tg-stt-page', provider: voiceState().sttProvider || 'groq' });
  if (act === 'key-save' || act === 'key-remove') {
    const key = act === 'key-save' ? ($('wake-key') || {}).value || '' : '';
    if (act === 'key-save' && !key.trim()) return;
    const r = await cgh.action({ type: 'tg-stt-key', provider: voiceState().sttProvider || 'groq', key });
    vMsg = r && r.ok ? { ok: true, text: act === 'key-save' ? 'Ключ сохранён — команды будут распознаваться точно' : 'Ключ убран' } : { ok: false, text: (r && r.error) || 'Не получилось' };
    vHtml = ''; renderVoice();
  }
});
$('voice-body').addEventListener('change', async e => {
  const prov = e.target.closest('[data-wake="provider"]');
  if (prov) { cgh.action({ type: 'tg-remote', patch: { sttProvider: prov.value } }); return; }
  const inp = e.target.closest('[data-wake="enable"]');
  if (!inp) return;
  vBusy = true; vMsg = null; vHtml = ''; renderVoice();
  const r = await cgh.action({ type: 'wake-enable', value: inp.checked });
  vBusy = false;
  if (r && !r.ok) vMsg = { ok: false, text: r.error || 'Не получилось' };
  vHtml = ''; renderVoice();
});
$('voice-body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'wake-word') saveWord();
  if (e.key === 'Enter' && e.target.id === 'wake-key') { const b = $('voice-body').querySelector('[data-wake="key-save"]'); if (b) b.click(); }
});

cgh.onState(() => setTimeout(renderVoice, 0)); // после app.js: state уже новый
cgh.getState().then(() => setTimeout(renderVoice, 50));
