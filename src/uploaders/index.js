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
 */
const RECIPES = {
  // yandex: require('./yandex'),
  // crazygames: require('./crazygames'),
  // poki: require('./poki'),        // официальная утилита Poki CLI
  // playgama: require('./playgama'),// официальный Playgama MCP / API
  // mcplay: require('./mcplay'),
};

function get(id) { return RECIPES[id] || null; }

function info(id) {
  const r = RECIPES[id];
  return r ? { ready: true, modes: r.modes } : { ready: false, modes: [] };
}

module.exports = { get, info };
