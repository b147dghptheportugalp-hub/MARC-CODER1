const CACHE_NAME = 'arcadesuite-offline-v5';

const OFFLINE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './fi.html',
  './i.html',
  './test2.html',
  './test_games.html',
  './agar/tkwars.html',
  './blackjack/index.html',
  './blackjack/script.js',
  './blackjack/style.css',
  './chess/index.html',
  './chess/thework.css',
  './compass/index.html',
  './converter/index.html',
  './cookie_clicker/index.html',
  './cookie_clicker/index2.html',
  './currency/index.html',
  './darts/index.html',
  './erunners/index.html',
  './flappybird/index.html',
  './Game_Toolkit/index.html',
  './Game_Toolkit/script.js',
  './Game_Toolkit/style.css',
  './Game_Toolkit/tools/pixel-art.js',
  './google_dinosaur_game/index.html',
  './html/index.html',
  './map/index.html',
  './Minesweeper/index.html',
  './palmon/index.html',
  './password/index.html',
  './pixelart/index.html',
  './pong/index.html',
  './poxel-io/index.html',
  './poxel-io/manifest.json',
  './poxel-io/icon-192.png',
  './poxel-io/icon-512.png',
  './poxel-io/heavy-smg.obj',
  './poxel-io/bullet_model/Bullet.obj',
  './poxel-io/gun_models/ak47.obj',
  './poxel-io/gun_models/lmg.obj',
  './poxel-io/gun_models/m82.obj',
  './poxel-io/gun_models/mp5.obj',
  './poxel-io/gun_models/pistol.obj',
  './poxel-io/gun_models/smg.obj',
  './poxel-io/gun_models/sniper.obj',
  './python/index.html',
  './qr/index.html',
  './racinggame/index.html',
  './reactiontime/index.html',
  './snake/index.html',
  './spaceshooter/index.html',
  './synth/index.html',
  './tank/diep.html',
  './tetris/index.html',
  './tictactoe/index.html',
  './tip/index.html',
  './tracker/index.html',
  './whackamole/index.html',
  './wheel/index.html'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(OFFLINE_ASSETS))
      .then(() => self.skipWaiting())
      .catch(error => {
        console.error('Could not download the complete offline game library:', error);
        throw error;
      })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(cacheNames => Promise.all(
        cacheNames
          .filter(cacheName => cacheName.startsWith('arcadesuite-') && cacheName !== CACHE_NAME)
          .map(cacheName => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin ||
      /(?:^|\/)imsg(?:\/|$)/i.test(requestUrl.pathname)) {
    return;
  }

  const isNavigationRequest = event.request.mode === 'navigate';
  const isAiRoute = requestUrl.pathname.includes('/ai/');
  if (isAiRoute) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith((async () => {
    const cachedResponse = await caches.match(event.request, { ignoreSearch: true });
    if (cachedResponse) return cachedResponse;

    if (isNavigationRequest && requestUrl.pathname.endsWith('/')) {
      const cachedIndex = await caches.match(new URL('index.html', requestUrl).href, { ignoreSearch: true });
      if (cachedIndex) return cachedIndex;
    }

    try {
      const networkResponse = await fetch(event.request);
      if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(event.request, networkResponse.clone());
      }
      return networkResponse;
    } catch (error) {
      if (isNavigationRequest) {
        const cachedPage = await caches.match(event.request, { ignoreSearch: true });
        if (cachedPage) return cachedPage;

        const homePage = await caches.match('./index.html');
        if (homePage) return homePage;
      }

      return Response.error();
    }
  })());
});
