'use strict';
/*
 * MCPlay (mcplay.mediacube.io/developer): архив билда — в черновую версию игры, затем
 * автоматическая проверка (шаг «Verification» мастера). На модерацию не отправляет.
 *
 * Публичного API нет; запросы — те же, что делает кабинет (его сервис игр, подсмотрено в коде):
 *   GET  /api/auth/games?from=0&to=99…                  — игры
 *   GET  /api/auth/games/<игра>                         — игра: draft_version / current_version
 *   POST /api/auth/games/<игра>/versions/next           { version, copy_description, copy_ads, copy_thumbnails }
 *        — новая версия, если черновика нет, а текущая опубликована (как «Create new version»)
 *   POST /api/uploads { filename, size, mime_type }     → { upload_id, chunk_size, total_chunks }
 *   PUT  /api/uploads/<id>/chunks/<n>                    multipart: chunk
 *   POST /api/auth/games/<игра>/versions/<версия>/archive { upload_id, uploaded_by_user_id }
 *   POST /api/auth/games/<игра>/versions/<версия>/validate        — «Run check» (шаг Verification)
 *   GET  /api/auth/games/<игра>/versions/<версия>/validation-runs/latest — ждём status ≠ running
 *
 * Сертификация (шаг «Manual test») — это интерактивный прогон игры в тестовом стенде кабинета:
 * ~30 вопросов «да/нет», на которые отвечает человек, глядя на игру (заполняет ли экран, выключен ли
 * звук, сохранился ли прогресс…). Отметить её пройденной без самого прогона значило бы отправить
 * платформе ложный результат, поэтому рецепт этого не делает: после загрузки и автопроверки он
 * говорит, что осталось пройти, и даёт ссылку на шаг.
 *
 * На модерацию кабинет отправляет POST …/versions/<версия>/submit; withdraw/publish — тоже не наши.
 * Рецепт делает только запросы из списка SAFE ниже.
 *
 * Вход — сессия кабинета в cookies: из профиля Chrome через мост (pf-cookies) или из хранилища
 * окна программы. Cookies нигде не сохраняются, берутся заново на каждую загрузку.
 */
const fs = require('fs');
const zip = require('./zip');
const C = require('./common');

const ORIGIN = 'https://mcplay.mediacube.io';
const API = ORIGIN + '/api/';
const EDITABLE = ['pending', 'revision']; // черновик, который мастер даёт менять
const VALIDATE_MS = 15 * 60 * 1000;
const ANALYZE_MS = 10 * 60 * 1000;
const SAFE = [
  /^GET auth\/user$/, /^GET auth\/games(\?[\w=&%-]*)?$/, /^GET auth\/games\/\d+$/,
  /^POST auth\/games\/\d+\/versions\/next$/, /^POST uploads$/, /^PUT uploads\/[\w-]+\/chunks\/\d+$/, /^DELETE uploads\/[\w-]+$/,
  /^POST auth\/games\/\d+\/versions\/\d+\/archive$/, /^POST auth\/games\/\d+\/versions\/\d+\/validate$/,
  /^GET auth\/games\/\d+\/versions\/\d+\/validation-runs\/latest$/,
];

// ───────── запросы ─────────
async function session(conf, platforms) {
  const jar = await C.siteCookies(conf, platforms, ORIGIN + '/developer/games');
  if (!Object.keys(jar).length) throw new Error('Нет входа в MCPlay: войди в mcplay.mediacube.io/developer и повтори');
  return jar;
}

async function api(jar, method, p, { json, form, timeout = 60000 } = {}) {
  const line = `${method} ${p}`;
  if (!SAFE.some(re => re.test(line))) throw new Error('MCPlay: запрос не разрешён: ' + line);
  const headers = {
    accept: 'application/json', cookie: C.cookieHeader(jar), origin: ORIGIN, referer: ORIGIN + '/developer/games',
    'x-requested-with': 'XMLHttpRequest', 'user-agent': C.UA,
  };
  if (jar['XSRF-TOKEN']) headers['x-xsrf-token'] = decodeURIComponent(jar['XSRF-TOKEN']);
  let body;
  if (form) body = form;
  else if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(API + p, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (r.status === 401 || r.status === 419 || (r.status >= 300 && r.status < 400)) {
    const e = new Error(`Нет входа в MCPlay (HTTP ${r.status}): войди в mcplay.mediacube.io/developer и повтори`); e.status = 401; throw e;
  }
  if (!r.ok) {
    const errs = data && data.errors && typeof data.errors === 'object' ? Object.values(data.errors).flat().join('; ') : '';
    const e = new Error(`MCPlay ${line}: HTTP ${r.status}${data && data.message ? ' — ' + data.message : ''}${errs ? ' (' + errs + ')' : ''}${!data ? ' ' + text.slice(0, 150) : ''}`);
    e.status = r.status; e.data = data; throw e;
  }
  return data && Object.prototype.hasOwnProperty.call(data, 'data') ? data.data : data;
}

// ───────── игра ─────────
async function resolveGame(job, conf, jar, platforms) {
  const a = conf.account;
  const list = await api(jar, 'GET', 'auth/games?from=0&to=199&sort_column=created_at&sort_direction=desc');
  const games = Array.isArray(list) ? list : (list && (list.items || list.data)) || [];
  const want = String(job.game || '').trim();
  let hit = null;
  if (want) {
    const id = (want.match(/games\/(\d+)/) || want.match(/^(\d+)$/) || [])[1];
    hit = (id && games.find(g => String(g.id) === id)) || games.find(g => g.slug === want) || C.matchByName(games, want, g => [g.title, g.slug]);
    if (!hit && id) hit = { id: Number(id) }; // игры может не быть в первой странице списка — проверим запросом ниже
    if (!hit) throw new Error(`В MCPlay (аккаунт ${a.name}) нет игры «${want}». Игры: ${games.map(g => `${g.title} — ${g.id}`).join('; ') || 'нет'}`);
  } else {
    const known = C.remembered(job, a);
    hit = (known && games.find(g => String(g.id) === known)) ||
      C.matchByName(games, C.projectName(job), g => [g.title, String(g.slug || '').replace(/^mediacube_/, '')]);
    if (!hit) throw new Error(`Не нашёл игру «${C.projectName(job)}» в MCPlay (аккаунт ${a.name}). Укажи --game <id или ссылка>. Игры: ${games.map(g => `${g.title} — ${g.id}`).join('; ') || 'нет'}`);
  }
  let g;
  try { g = await api(jar, 'GET', `auth/games/${Number(hit.id)}`); } catch (e) {
    if (e.status === 404 || e.status === 403) throw new Error(`В MCPlay (аккаунт ${a.name}) нет игры ${hit.id}`);
    throw e;
  }
  C.remember(job, a, platforms, g.id);
  return g;
}

/** 1.0.9 → 1.0.10; не похоже на номер версии — null. */
function bump(v) {
  const m = String(v || '').match(/^(.*?)(\d+)$/);
  return m ? m[1] + (Number(m[2]) + 1) : null;
}

/** Куда грузить: в редактируемый черновик или в новую версию после опубликованной. */
function plan(g) {
  const d = g.draft_version, cur = g.current_version;
  if (d && EDITABLE.includes(d.status)) return { version: d, create: false };
  if (d) throw new Error(`MCPlay: версия ${d.version} игры ${g.title} сейчас в статусе «${d.status}${d.status_state ? ' · ' + d.status_state : ''}» — в неё нельзя загрузить архив (она на проверке или премодерации). Дождись решения или верни версию в работу в кабинете`);
  if (cur && cur.status === 'published') {
    const next = bump(cur.version);
    if (!next) throw new Error(`MCPlay: не понял номер версии «${cur.version}», создай новую версию в кабинете`);
    return { version: null, create: true, next, from: cur };
  }
  throw new Error(`MCPlay: у игры ${g.title} нет черновой версии для архива (текущая — ${cur ? cur.status : 'нет'})`);
}

// ───────── загрузка архива по частям ─────────
async function uploadChunks(jar, file, bytes, progress, name) {
  const init = await api(jar, 'POST', 'uploads', { json: { filename: name, size: bytes, mime_type: 'application/zip' } });
  const id = init && init.upload_id;
  if (!id) throw new Error('MCPlay не начал загрузку (нет upload_id)');
  const size = Number(init.chunk_size) || 1048576;
  const count = Number(init.total_chunks) || Math.ceil(bytes / size);
  const blob = await fs.openAsBlob(file, { type: 'application/zip' });
  try {
    for (let i = 0; i < count; i++) {
      const form = new FormData();
      form.append('chunk', blob.slice(i * size, Math.min((i + 1) * size, bytes)), 'blob');
      for (let attempt = 0; ; attempt++) {
        try { await api(jar, 'PUT', `uploads/${id}/chunks/${i}`, { form, timeout: 5 * 60 * 1000 }); break; } catch (e) {
          if (attempt >= 2 || e.status === 401) throw e;
          await C.sleep(2000 * (attempt + 1));
        }
      }
      if (i % 5 === 4 || i === count - 1) progress(`MCPlay: загружено ${C.mb(Math.min((i + 1) * size, bytes))} из ${C.mb(bytes)}`);
    }
  } catch (e) {
    await api(jar, 'DELETE', `uploads/${id}`).catch(() => {});
    throw e;
  }
  return id;
}

// ───────── загрузка ─────────
async function upload({ job, conf, platforms, progress }) {
  const build = await zip.prepareBuild(job.build, 'MCPlay', 'cgh-mcplay-');
  try {
    progress('MCPlay: беру вход');
    const jar = await session(conf, platforms);
    let g = await resolveGame(job, conf, jar, platforms);
    const p = plan(g);
    const title = `${g.title} (${g.id})`;
    const wizard = `${ORIGIN}/developer/games/${g.id}`;
    const target = p.create ? `${p.next} — новая, после опубликованной ${p.from.version}` : `${p.version.version} (черновик, ${p.version.status})`;
    if (job.dryRun) return { dryRun: true, game: title, version: `${target}, архив ${C.mb(build.bytes)}`, url: wizard };

    let v = p.version;
    if (p.create) {
      progress(`MCPlay: создаю версию ${p.next}`);
      g = await api(jar, 'POST', `auth/games/${g.id}/versions/next`, { json: { version: p.next, copy_description: true, copy_ads: true, copy_thumbnails: true } });
      v = g && g.draft_version;
      if (!v || !v.id) throw new Error('MCPlay создал версию, но не вернул её — проверь игру в кабинете: ' + wizard);
    }
    const user = await api(jar, 'GET', 'auth/user').catch(() => null);
    progress(`MCPlay: загружаю архив в версию ${v.version} (${C.mb(build.bytes)})`);
    // имя архива видно в кабинете: берём имя zip-билда, у папки — её имя
    const name = (/\.zip$/i.test(job.build) ? require('path').basename(job.build) : require('path').basename(job.build) + '.zip').replace(/[^\w.() -]+/g, '_');
    const uploadId = await uploadChunks(jar, build.zip, build.bytes, progress, name);
    progress('MCPlay: прикрепляю архив к версии');
    await api(jar, 'POST', `auth/games/${g.id}/versions/${v.id}/archive`, {
      json: { upload_id: uploadId, uploaded_by_user_id: (user && (user.id || (user.user && user.user.id))) ?? null }, timeout: 10 * 60 * 1000,
    });

    // распаковка и разбор архива на стороне MCPlay
    let ver = v;
    for (const until = Date.now() + ANALYZE_MS; Date.now() < until;) {
      g = await api(jar, 'GET', `auth/games/${g.id}`);
      ver = g.draft_version && g.draft_version.id === v.id ? g.draft_version : ver;
      const st = ver.archive && ver.archive.analysis_status;
      if (st && st !== 'pending' && st !== 'processing' && st !== 'queued') break;
      await C.sleep(4000);
    }
    const arch = ver.archive || {};
    if (arch.analysis_status === 'failed' || arch.analysis_error) {
      throw new Error(`MCPlay принял архив, но не смог его разобрать: ${arch.analysis_error || arch.analysis_status} — ${wizard}`);
    }

    // автоматическая проверка (шаг Verification) — нужны заполненные детали и возрастной рейтинг
    const left = [];
    let check = 'не запускалась';
    if (!ver.details_completed_at || !ver.age_rating_completed_at) {
      left.push(`заполнить ${!ver.details_completed_at ? 'детали (Details)' : ''}${!ver.details_completed_at && !ver.age_rating_completed_at ? ' и ' : ''}${!ver.age_rating_completed_at ? 'возрастной рейтинг (Age rating)' : ''}, потом запустить проверку (Verification → Run check)`);
    } else {
      progress('MCPlay: запускаю автоматическую проверку (Verification)');
      try {
        await api(jar, 'POST', `auth/games/${g.id}/versions/${v.id}/validate`, { json: {}, timeout: 2 * 60 * 1000 });
        let run = null;
        for (const until = Date.now() + VALIDATE_MS; Date.now() < until;) {
          await C.sleep(5000);
          run = await api(jar, 'GET', `auth/games/${g.id}/versions/${v.id}/validation-runs/latest`).catch(e => (e.status === 401 ? Promise.reject(e) : run));
          if (run && run.status && run.status !== 'running' && run.status !== 'pending' && run.status !== 'queued') break;
        }
        check = run ? String(run.status || 'неизвестно') : 'нет ответа';
        if (run && run.status === 'running') check = 'ещё идёт';
        if (check !== 'passed') left.push(`посмотреть автопроверку (Verification): ${check}${run && run.summary ? ' — ' + String(run.summary).slice(0, 200) : ''}`);
      } catch (e) {
        if (e.status === 401) throw e;
        check = 'не запустилась: ' + e.message;
        left.push('запустить проверку вручную (Verification → Run check): ' + e.message);
      }
    }
    left.push('пройти сертификацию (Manual test): ответы на вопросы о поведении игры даёт человек');
    return {
      url: wizard, game: g.title, version: `${v.version}, автопроверка: ${check}`,
      note: `В MCPlay осталось: ${left.join('; ')}. Отправку на проверку (Submit) делаешь сам.`,
    };
  } finally {
    zip.cleanup(build);
  }
}

module.exports = { modes: ['chrome', 'app'], upload, _test: { bump, plan, SAFE } };
