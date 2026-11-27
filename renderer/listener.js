'use strict';
/* global wake, Vosk */
// Скрытое окно: постоянно слушает микрофон офлайн (Vosk) и ждёт кодовое слово.
// Распознанные фразы уходят в программу (src/wake.js) — она решает, было ли в них кодовое слово.
// Если было — отсюда уходит звук этой фразы (или следующей, если после слова была пауза),
// программа распознаёт его точно (Whisper) и отдаёт команду ИИ.
// Звук не сохраняется: держим только последние 30 секунд в памяти.

const SR = 16000;
const RING_SEC = 30;
const LOOKBACK = Math.round(SR * 0.9); // частичный результат приходит с задержкой — фраза началась раньше
const ring = new Float32Array(SR * RING_SEC);
let total = 0;              // сколько отсчётов пришло с начала
let uttStart = null;        // начало текущей фразы (номер отсчёта)
let rec = null;
let restarting = false;

function push(chunk) {
  for (let i = 0; i < chunk.length; i++) ring[(total + i) % ring.length] = chunk[i];
  total += chunk.length;
}

function slice(from, to) {
  from = Math.max(from, total - ring.length, 0);
  const out = new Float32Array(Math.max(0, to - from));
  for (let i = 0; i < out.length; i++) out[i] = ring[(from + i) % ring.length];
  return out;
}

function wav(samples) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  return new Uint8Array(buf);
}

async function loadScript(src) {
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('не загрузилась библиотека распознавания'));
    document.head.appendChild(s);
  });
}

async function onResult(text) {
  const start = uttStart != null ? uttStart : total - SR * 3;
  const end = total;
  uttStart = null;
  if (!text) return;
  let r = null;
  try { r = await wake.text({ text, seconds: (end - start) / SR }); } catch {}
  if (r && r.capture) {
    // кусок с командой: эта фраза целиком (кодовое слово и команда вместе)
    const audio = wav(slice(start, end + Math.round(SR * 0.2)));
    wake.audio({ audio, text: r.heard || text }).catch(() => {});
  }
}

async function start() {
  wake.status({ state: 'loading' });
  const { voskUrl, model: bytes } = await wake.init();
  if (typeof Vosk === 'undefined') await loadScript(voskUrl);
  const url = URL.createObjectURL(new Blob([bytes]));
  const model = await Vosk.createModel(url);
  URL.revokeObjectURL(url);
  rec = new model.KaldiRecognizer(SR);
  rec.on('partialresult', m => {
    const p = m && m.result && m.result.partial;
    if (!p) return;
    if (uttStart == null) uttStart = Math.max(0, total - LOOKBACK);
    wake.partial(p);
  });
  rec.on('result', m => { onResult((m && m.result && m.result.text) || '').catch(() => {}); });

  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const ctx = new AudioContext({ sampleRate: SR });
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  proc.onaudioprocess = e => {
    const data = new Float32Array(e.inputBuffer.getChannelData(0));
    push(data);
    rec.acceptWaveformFloat(new Float32Array(data), SR);
  };
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  // микрофон отключили или сменили — перезапуск
  for (const tr of stream.getAudioTracks()) tr.addEventListener('ended', () => restart('микрофон отключился'));
  wake.status({ state: 'listening', device: (stream.getAudioTracks()[0] || {}).label || '' });
}

function restart(why) {
  if (restarting) return;
  restarting = true;
  wake.status({ state: 'error', error: why + ' — пробую снова через 10 секунд' });
  setTimeout(() => location.reload(), 10000);
}

wake.onCmd(c => {
  if (c && c.type === 'reload') location.reload();
});

start().catch(e => {
  const msg = /Permission|NotAllowed/i.test(String(e && e.name) + e) ? 'нет доступа к микрофону (Параметры → Конфиденциальность → Микрофон)'
    : /NotFound/i.test(String(e && e.name)) ? 'не найден микрофон' : String((e && e.message) || e || 'ошибка');
  wake.status({ state: 'error', error: msg });
  if (!/доступа/.test(msg)) restart(msg);
});
