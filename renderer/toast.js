'use strict';
/* global cgh */
const t = document.getElementById('t');
const bar = document.getElementById('bar');
const textEl = document.getElementById('text');
let remaining = 0, started = 0, timer = null, closing = false;
let payload = {};

function close() {
  if (closing) return;
  closing = true;
  t.classList.add('out');
  setTimeout(() => cgh.toastClose(), 220);
}

function run() {
  if (voice.state !== 'idle') return; // пока записываем или отправляем — не закрываемся
  started = Date.now();
  timer = setTimeout(close, remaining);
  bar.animate([{ transform: `scaleX(${remaining / total})` }, { transform: 'scaleX(0)' }], { duration: remaining, fill: 'forwards' });
}
let total = 9000;

/** Остановить таймер закрытия (наведение мыши, запись голоса). */
function pause() {
  if (timer) { clearTimeout(timer); timer = null; remaining -= Date.now() - started; }
  bar.getAnimations().forEach(a => a.pause());
}

function chime(status) {
  try {
    const ctx = new AudioContext();
    const notes = status === 'done' ? [784, 1175] : status === 'error' ? [440, 330] : [659, 988];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      const at = ctx.currentTime + i * 0.13;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.09, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.55);
      o.connect(g).connect(ctx.destination);
      o.start(at); o.stop(at + 0.6);
    });
    setTimeout(() => ctx.close(), 1200);
  } catch {}
}

cgh.onToast(p => {
  payload = p;
  t.className = 'toast s-' + p.status + (p.voice ? ' has-voice' : '');
  document.getElementById('project').textContent = p.project;
  document.getElementById('label').textContent = p.label;
  textEl.textContent = p.text || '';
  t.title = p.hint || '';
  total = p.status === 'done' ? 8000 : 14000;
  remaining = total;
  requestAnimationFrame(() => t.classList.add('in'));
  if (p.sound) chime(p.status);
  run();
});

t.addEventListener('mouseenter', pause);
t.addEventListener('mouseleave', () => { if (!closing && voice.state === 'idle') { bar.getAnimations().forEach(a => a.cancel()); run(); } });
t.addEventListener('click', e => {
  if (e.target.id === 'close') { e.stopPropagation(); close(); return; }
  if (voice.suppressClick) { voice.suppressClick = false; return; } // это было удержание, а не клик
  if (voice.state !== 'idle') return;
  cgh.toastClick();
});

// ───────── удержание = ответить сессии голосом ─────────
const HOLD_MS = 350;       // столько держать кнопку, чтобы началась запись
const MIN_REC_MS = 600;    // короче — считаем, что случайно
const voice = { state: 'idle', holdTimer: null, rec: null, stream: null, chunks: [], startedAt: 0, wantStop: false, suppressClick: false, raf: 0, ctx: null };

function setVoiceUi(state, text) {
  t.classList.toggle('rec', state === 'rec');
  t.classList.toggle('busy', state === 'busy');
  t.classList.toggle('sent', state === 'sent');
  t.classList.toggle('verr', state === 'error');
  textEl.textContent = text;
}

/** Вернуть уведомление в обычный вид и снова запустить таймер. */
function voiceReset(delay) {
  setTimeout(() => {
    if (closing) return;
    voice.state = 'idle';
    setVoiceUi('idle', payload.text || '');
    bar.style.transform = '';
    bar.getAnimations().forEach(a => a.cancel());
    remaining = Math.max(remaining, 5000);
    if (!t.matches(':hover')) run();
  }, delay || 0);
}

t.addEventListener('pointerdown', e => {
  voice.suppressClick = false;
  if (e.button !== 0 || e.target.id === 'close' || !payload.voice || voice.state !== 'idle') return;
  t.setPointerCapture(e.pointerId);
  voice.holdTimer = setTimeout(() => startRec(), HOLD_MS);
});
t.addEventListener('pointerup', () => {
  clearTimeout(voice.holdTimer);
  if (voice.state === 'starting') { voice.wantStop = true; voice.suppressClick = true; }
  else if (voice.state === 'rec') { voice.suppressClick = true; stopRec(); }
});
t.addEventListener('pointercancel', () => { clearTimeout(voice.holdTimer); if (voice.state === 'rec') stopRec(true); });

async function startRec() {
  pause();
  voice.suppressClick = true;
  if (payload.voice === 'nokey') {
    voice.state = 'error';
    setVoiceUi('error', 'Нет ключа распознавания — добавь его в панели Telegram (Groq бесплатно)');
    return voiceReset(4000);
  }
  voice.state = 'starting';
  voice.wantStop = false;
  setVoiceUi('rec', '🎙 Слушаю… отпусти, чтобы отправить');
  try {
    voice.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    voice.state = 'error';
    setVoiceUi('error', 'Нет доступа к микрофону: проверь «Параметры → Конфиденциальность → Микрофон»');
    return voiceReset(4500);
  }
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  voice.rec = new MediaRecorder(voice.stream, { mimeType: mime });
  voice.chunks = [];
  voice.rec.ondataavailable = ev => { if (ev.data && ev.data.size) voice.chunks.push(ev.data); };
  voice.rec.start();
  voice.startedAt = Date.now();
  voice.state = 'rec';
  meter();
  if (voice.wantStop) stopRec(); // отпустил, пока включался микрофон
}

/** Полоска снизу показывает громкость — видно, что микрофон слышит. */
function meter() {
  try {
    voice.ctx = new AudioContext();
    const an = voice.ctx.createAnalyser();
    an.fftSize = 512;
    voice.ctx.createMediaStreamSource(voice.stream).connect(an);
    const data = new Uint8Array(an.fftSize);
    bar.getAnimations().forEach(a => a.cancel());
    const tick = () => {
      an.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      bar.style.transform = `scaleX(${Math.min(1, 0.04 + peak / 60)})`;
      voice.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch {}
}

function releaseMic() {
  cancelAnimationFrame(voice.raf);
  try { if (voice.ctx) voice.ctx.close(); } catch {}
  voice.ctx = null;
  if (voice.stream) voice.stream.getTracks().forEach(tr => tr.stop());
  voice.stream = null;
}

function stopRec(discard) {
  const rec = voice.rec;
  if (!rec) return;
  const long = Date.now() - voice.startedAt;
  voice.state = 'busy';
  rec.onstop = async () => {
    releaseMic();
    voice.rec = null;
    if (discard) return voiceReset(0);
    if (long < MIN_REC_MS) {
      voice.state = 'error';
      setVoiceUi('error', 'Слишком коротко — держи и говори, потом отпусти');
      return voiceReset(2500);
    }
    setVoiceUi('busy', 'Распознаю…');
    bar.style.transform = 'scaleX(1)';
    try {
      const blob = new Blob(voice.chunks, { type: rec.mimeType });
      const r = await cgh.toastVoice(await blob.arrayBuffer(), rec.mimeType);
      if (r && r.ok) {
        voice.state = 'sent';
        setVoiceUi('sent', '→ ' + r.text);
        setTimeout(close, 3500);
      } else {
        voice.state = 'error';
        setVoiceUi('error', (r && r.text ? '«' + r.text + '» — ' : '') + ((r && r.error) || 'Не получилось'));
        voiceReset(5000);
      }
    } catch (err) {
      voice.state = 'error';
      setVoiceUi('error', 'Не получилось: ' + err.message);
      voiceReset(5000);
    }
  };
  rec.stop();
}
