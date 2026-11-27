'use strict';
// Распознавание голосовых сообщений из Telegram (OGG/Opus) в текст.
// Whisper через OpenAI-совместимый API: Groq (бесплатный ключ на console.groq.com) или OpenAI.
// Файл уходит только выбранному сервису; ключ хранится зашифрованным рядом с токеном бота.

const PROVIDERS = {
  groq: {
    title: 'Groq (бесплатно)',
    url: 'https://api.groq.com/openai/v1/audio/transcriptions',
    model: 'whisper-large-v3-turbo',
    keyRe: /^gsk_[A-Za-z0-9]{20,}$/,
    keysPage: 'https://console.groq.com/keys',
  },
  openai: {
    title: 'OpenAI',
    url: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'gpt-4o-mini-transcribe',
    keyRe: /^sk-[A-Za-z0-9_-]{20,}$/,
    keysPage: 'https://platform.openai.com/api-keys',
  },
};

/**
 * @param audio    Buffer с файлом голосового
 * @param filename имя файла (по расширению сервис понимает формат)
 * @param provider 'groq' | 'openai'
 * @param key      ключ API
 * @param hint     подсказка с названиями проектов — Whisper лучше узнаёт такие слова
 */
async function transcribe(audio, filename, provider, key, hint) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Не выбран сервис распознавания');
  if (!key) throw new Error('Нет ключа сервиса распознавания');
  // сервис узнаёт формат по расширению; голосовые Telegram приходят как .oga (внутри тот же OGG/Opus)
  const OK_EXT = { flac: 'audio/flac', mp3: 'audio/mpeg', mp4: 'audio/mp4', mpeg: 'audio/mpeg', mpga: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm' };
  const ALIAS = { oga: 'ogg', ogx: 'ogg', mov: 'mp4', m4v: 'mp4' };
  let ext = (String(filename || '').match(/\.(\w+)$/) || [])[1] || 'ogg';
  ext = ext.toLowerCase();
  ext = ALIAS[ext] || ext;
  if (!OK_EXT[ext]) ext = 'ogg';
  const form = new FormData();
  form.append('file', new Blob([audio], { type: OK_EXT[ext] }), 'voice.' + ext);
  form.append('model', p.model);
  form.append('language', 'ru');
  form.append('response_format', 'json');
  if (hint) form.append('prompt', String(hint).slice(0, 600));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const r = await fetch(p.url, { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: form, signal: ctrl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (j.error && (j.error.message || j.error)) || 'HTTP ' + r.status;
      const err = new Error(r.status === 401 ? 'сервис не принял ключ' : String(msg).slice(0, 200));
      err.status = r.status;
      throw err;
    }
    return String(j.text || '').trim();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('сервис распознавания не ответил за 90 секунд');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Ключ похож на настоящий (проверка формата, без запроса в сеть). */
function looksLikeKey(provider, key) {
  const p = PROVIDERS[provider];
  return !!(p && p.keyRe.test(String(key || '').trim()));
}

module.exports = { PROVIDERS, transcribe, looksLikeKey };
