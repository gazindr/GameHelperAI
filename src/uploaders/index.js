'use strict';
/*
 * Рецепты загрузки билда в черновик, по площадкам.
 *
 * Рецепт — модуль вида:
 *   module.exports = {
 *     modes: ['app', 'chrome'],               // через какой вход умеет работать
 *     async upload({ job, conf, platforms, progress }) { ... return { url, version } }
 *   };
 * job: { platform, build, game, ... }; conf: адрес кабинета, partition, режим входа.
 * Бросает Error с понятным текстом, если что-то пошло не так — тогда Claude попросит
 * пользователя загрузить билд вручную.
 *
 * Рецепты пишутся по одному на площадку после того, как пользователь один раз загрузит билд
 * вручную, а мы посмотрим, какие запросы делает кабинет. Пока рецепта нет, площадка работает
 * в режиме «вход есть, загрузка вручную».
 *
 * Рецепт со своим входом (ownLogin: true, как Poki и Playgama — OAuth официальной утилиты / MCP) ещё отдаёт
 * signIn(conf, platforms, waiting) и loginState(account): кнопка «Войти» в «Площадках» и
 * проверка входа идут через него, а не через cookies кабинета.
 * job.dryRun — проверить вход, игру и архив, ничего не загружая; job.target (Яндекс) — ab | draft,
 * job.title / job.note (Яндекс, A/B-тест) — название заявки и «что изменилось».
 */
const RECIPES = {
  yandex: require('./yandex'),      // запросы консоли games.yandex.ru/console: архив в черновик или A/B-тест версий
  crazygames: require('./crazygames'), // запросы кабинета (Firebase-вход из Chrome/окна программы): файлы → новая версия-черновик
  poki: require('./poki'),          // API Poki for Developers (как у @poki/cli), вход OAuth
  playgama: require('./playgama'),  // официальный MCP кабинета (developer.playgama.com/api/mcp), вход OAuth; только архив в форму
  mcplay: require('./mcplay'),          // запросы кабинета (cookies): архив в черновую версию + автопроверка Verification
};

function get(id) { return RECIPES[id] || null; }

function info(id) {
  const r = RECIPES[id];
  return r ? { ready: true, modes: r.modes } : { ready: false, modes: [] };
}

module.exports = { get, info };
