'use strict';
// Разбор задачи, пришедшей текстом или голосом: в какой проект, каким агентом, новая сессия или та же.
// «в проекте спейс раннер исправь кнопку» → проект SpaceRunner, задача — весь текст.
// Названия проектов латиницей, а голос распознаётся кириллицей, поэтому сравниваем по транслиту
// и «скелету» из согласных: «спейс раннер» ≈ «SpaceRunner».

const TR = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

// служебные слова команды — в сравнении с названием проекта не участвуют
const STOP = new Set(('в во на для по к ко с со у о об от и а но же ли бы то это этот эту этом проект проекте проекта проекту ' +
  'проектом игра игре игру игры сделай сделать сделайте добавь добавить исправь исправить почини поправь ' +
  'посмотри проверь запусти напиши пожалуйста пж плиз мне нам там тут где что как чтобы надо нужно ' +
  'клод клоду клодом claude кодекс кодексу кодексом codex сессию сессии сессия новую новой новая ' +
  'той тот же текущей текущую последней последнюю продолжи продолжай давай').split(' '));

function translit(s) {
  return String(s || '').toLowerCase().replace(/[а-яё]/g, c => TR[c] != null ? TR[c] : c);
}

/** Одинаково для «resizer» и «resaizer»: упрощаем буквы, которые по-разному передаются на письме. */
function phon(s) {
  return translit(s)
    .replace(/[^a-z0-9]/g, '')
    .replace(/sch/g, 'sk').replace(/oo/g, 'u').replace(/ee/g, 'i') // school → «скул», speed → «спид»
    .replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k')
    .replace(/x/g, 'ks').replace(/w/g, 'v').replace(/[yj]/g, 'i').replace(/zh/g, 'j').replace(/kh/g, 'h')
    .replace(/z/g, 's'); // «з» на конце слова звучит как «с»
}

function skeleton(s) {
  return phon(s).replace(/[aeiou]/g, '').replace(/(.)\1+/g, '$1');
}

function lev(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function sim(a, b) {
  if (!a || !b) return 0;
  return 1 - lev(a, b) / Math.max(a.length, b.length);
}

/** «SpaceRunner», «space-runner», «Merge 2048» → ['space','runner'] */
function nameTokens(name) {
  return String(name || '')
    .replace(/([a-zа-яё])([A-ZА-ЯЁ])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-zА-Яа-яЁё0-9]+/).map(t => t.toLowerCase()).filter(Boolean);
}

function words(text) {
  return String(text || '').toLowerCase().split(/[^a-zа-яё0-9]+/i).filter(Boolean);
}

/** Насколько текст похож на упоминание проекта: 0…1. */
function scoreProject(text, name) {
  const raw = String(text || '').toLowerCase();
  const nameLow = String(name || '').toLowerCase();
  if (nameLow.length >= 3 && raw.includes(nameLow)) return 1;
  const toks = nameTokens(name);
  if (!toks.length) return 0;
  const target = phon(toks.join(''));
  const targetSk = skeleton(toks.join(''));
  if (target.length < 2) return 0;
  const ws = words(text).filter(w => !STOP.has(w));
  let best = 0;
  const k = toks.length;
  for (let size = Math.max(1, k - 1); size <= k + 1; size++) {
    for (let i = 0; i + size <= ws.length; i++) {
      const joined = ws.slice(i, i + size).join('');
      let s = 0.6 * sim(phon(joined), target) + 0.4 * sim(skeleton(joined), targetSk);
      // окончания падежей («раннере»): пробуем без последней буквы-двух
      for (const cut of [1, 2]) {
        const j2 = joined.slice(0, -cut);
        if (j2.length >= 3) s = Math.max(s, 0.6 * sim(phon(j2), target) + 0.4 * sim(skeleton(j2), targetSk) - 0.02 * cut);
      }
      if (size !== k) s -= 0.04;
      best = Math.max(best, s);
    }
  }
  // часть названия: «в раннере» для SpaceRunner, «гейм хелпер» для MyGameHelper
  if (k > 1) {
    for (let a = 0; a < k; a++) {
      for (let b = a + 1; b <= k; b++) {
        if (b - a === k) continue; // целиком уже сравнили выше
        const part = toks.slice(a, b);
        const joinedPart = part.join('');
        if (joinedPart.length < 5 || part.every(t => /^\d+$/.test(t))) continue;
        const weight = part.length > 1 ? 0.9 : 0.86;
        const pPh = phon(joinedPart), pSk = skeleton(joinedPart);
        for (let size = 1; size <= part.length + 1; size++) {
          for (let i = 0; i + size <= ws.length; i++) {
            const w = ws.slice(i, i + size).join('');
            best = Math.max(best, (0.6 * sim(phon(w), pPh) + 0.4 * sim(skeleton(w), pSk)) * weight);
          }
        }
      }
    }
  }
  return Math.max(0, Math.min(1, best));
}

const CONFIDENT = 0.74;
const MARGIN = 0.07;

/**
 * Разобрать команду.
 * @param text      текст сообщения
 * @param projects  [{ key, name, path, agent, updatedAt }]
 * @returns { agent: 'claude'|'codex'|null, mode: 'new'|'continue', project, confident, candidates: [project] }
 */
function parseCommand(text, projects) {
  const t = String(text || '');
  const low = t.toLowerCase();
  let agent = null;
  if (/(^|[^a-zа-яё])(кодекс\S*|codex)/i.test(low)) agent = 'codex';
  else if (/(^|[^a-zа-яё])(клод\S*|claude)/i.test(low)) agent = 'claude';
  const mode = /(продолж|в (той|этой|текущей|последней|прошлой) (же )?сесси|там же|в том же чате)/i.test(low) ? 'continue' : 'new';

  const scored = (projects || []).map(p => ({ p, s: scoreProject(t, p.name) }))
    .sort((a, b) => (b.s - a.s) || ((b.p.updatedAt || 0) - (a.p.updatedAt || 0)));
  const top = scored[0];
  const second = scored[1];
  const confident = !!top && top.s >= CONFIDENT && (!second || top.s - second.s >= MARGIN || top.s === 1 && second.s < 1);
  const candidates = scored.filter(x => x.s >= 0.6).slice(0, 6).map(x => x.p);
  return { agent, mode, project: confident ? top.p : null, confident, score: top ? top.s : 0, candidates };
}

/**
 * Есть ли в фразе кодовое слово («Крейз», «ГеймХелпер»).
 * word — как его написал пользователь, variants — как его слышит офлайн-распознавание (похожими обычными словами).
 * → { hit, score, before, after } — after: слова после кодового слова (это и есть команда)
 */
function matchWake(text, word, variants, loose) {
  const ws = words(text);
  const cands = [];
  if (word) cands.push({ toks: nameTokens(word), min: loose ? 0.68 : 0.8 });
  for (const v of variants || []) if (v) cands.push({ toks: words(v), min: loose ? 0.7 : 0.86 });
  let best = { hit: false, score: 0, before: '', after: String(text || '').trim() };
  for (const c of cands) {
    const target = phon(c.toks.join(''));
    if (target.length < 3) continue;
    const tSk = skeleton(c.toks.join(''));
    const k = c.toks.length;
    // короткое слово легко спутать с обычной речью — для него строже
    const min = target.length <= 5 && !loose ? Math.max(c.min, 0.86) : c.min;
    for (let size = Math.max(1, k - 1); size <= k + 2; size++) {
      for (let i = 0; i + size <= ws.length; i++) {
        const joined = ws.slice(i, i + size).join('');
        // длина сильно отличается — это другое слово
        if (Math.abs(phon(joined).length - target.length) > Math.max(2, target.length * 0.45)) continue;
        const s = 0.6 * sim(phon(joined), target) + 0.4 * sim(skeleton(joined), tSk);
        if (s >= min && s > best.score) {
          best = { hit: true, score: s, before: ws.slice(0, i).join(' '), after: ws.slice(i + size).join(' ') };
        }
      }
    }
  }
  return best;
}

/** Убрать кодовое слово из начала точного текста (Whisper): «Крейз, собери билд.» → «собери билд.» */
function stripWake(text, word, variants) {
  const raw = String(text || '').trim();
  const parts = raw.split(/(\s+)/);
  // ищем кодовое слово среди первых шести слов и отрезаем всё до него включительно
  const wordsOnly = parts.filter((_, i) => i % 2 === 0);
  for (let n = 1; n <= Math.min(6, wordsOnly.length); n++) {
    const head = wordsOnly.slice(0, n).join(' ');
    const m = matchWake(head, word, variants, true);
    if (m.hit && !m.after) {
      const rest = wordsOnly.slice(n).join(' ').replace(/^[\s,.:;!?—–-]+/, '').trim();
      return rest || raw;
    }
  }
  return raw;
}

module.exports = { parseCommand, scoreProject, translit, phon, skeleton, nameTokens, matchWake, stripWake };
