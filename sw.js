/*
 * Marc Coder / MY Game uploads - offline-first Service Worker
 * Pre-caches all local game/tool pages and files. External static libraries,
 * fonts, map tiles and runtime assets are cached after they are loaded online.
 * Dynamic APIs, WebSockets, and iMessage are intentionally not cached.
 */
const CACHE_NAME = 'marc-coder-offline-v1';
const CACHE_PREFIX = 'marc-coder-offline-';
const OFFLINE_FILES = ["./Game_Toolkit/index.html","./Game_Toolkit/script.js","./Game_Toolkit/style.css","./Game_Toolkit/tools/pixel-art.js","./Minesweeper/index.html","./agar/tkwars.html","./blackjack/index.html","./blackjack/script.js","./blackjack/style.css","./chess/index.html","./chess/thework.css","./compass/index.html","./converter/index.html","./cookie_clicker/index.html","./cookie_clicker/index2.html","./currency/index.html","./darts/index.html","./erunners/index.html","./fi.html","./flappybird/index.html","./google_dinosaur_game/index.html","./html/index.html","./i.html","./icon-192.png","./icon-512.png","./index.html","./manifest.json","./map/index.html","./offline-manager.js","./package-lock.json","./palmon/index.html","./password/index.html","./pixelart/index.html","./pong/index.html","./poxel-io/bullet_model/Bullet.obj","./poxel-io/gun_models/ak47.obj","./poxel-io/gun_models/lmg.obj","./poxel-io/gun_models/m82.obj","./poxel-io/gun_models/mp5.obj","./poxel-io/gun_models/pistol.obj","./poxel-io/gun_models/smg.obj","./poxel-io/gun_models/sniper.obj","./poxel-io/heavy-smg.obj","./poxel-io/icon-192.png","./poxel-io/icon-512.png","./poxel-io/index.html","./poxel-io/manifest.json","./python/index.html","./qr/index.html","./racinggame/index.html","./reactiontime/index.html","./snake/index.html","./spaceshooter/index.html","./style.css","./sw.js","./synth/index.html","./tank/diep.html","./tetris/index.html","./tictactoe/index.html","./tip/index.html","./tracker/index.html","./whackamole/index.html","./wheel/index.html"];
const NEVER_CACHE_PATHS = [
  '/api/', '/socket.io/', '/ws/', '/imsg/', '/auth/', '/login', '/logout'
];
const NEVER_CACHE_HOSTS = [
  'open.er-api.com',
  'nominatim.openstreetmap.org'
];
const STATIC_EXT = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|jpe?g|webp|gif|svg|ico|obj|fbx|mp3|wav|ogg|wasm|data|zip|terrain|ktx2|json)$/i;

function isNeverCache(url) {
  if (url.hostname === 'imsg-io.onrender.com' || url.hostname === 'imessage.games') return true;
  if (NEVER_CACHE_HOSTS.includes(url.hostname)) return true;
  if (NEVER_CACHE_PATHS.some(part => url.pathname.includes(part))) return true;
  return false;
}

function isStaticRequest(request, url) {
  if (request.method !== 'GET' || isNeverCache(url)) return false;
  if (url.origin === self.location.origin) return true;
  // Only cache external files used by the app, never arbitrary remote API calls.
  return ['script', 'style', 'font', 'image', 'worker', 'sharedworker'].includes(request.destination)
      || STATIC_EXT.test(url.pathname);
}

async function cacheResponse(cache, request, response) {
  if (!response || !(response.ok || response.type === 'opaque' || response.type === 'cors' || response.type === 'basic')) return;
  try { await cache.put(request, response.clone()); } catch (_) { /* quota or unsupported response */ }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Store each file independently. One missing optional file must not break install.
    await Promise.allSettled(OFFLINE_FILES.map(async path => {
      try {
        const request = new Request(new URL(path, self.registration.scope).href, { cache: 'reload' });
        const response = await fetch(request);
        await cacheResponse(cache, request, response);
      } catch (_) { /* the Offline Pack button retries and reports page loading */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => (key.startsWith(CACHE_PREFIX) || key.startsWith('arcadesuite-dynamic-')) && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch (_) { return; }
  if (!isStaticRequest(request, url)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const sameOrigin = url.origin === self.location.origin;
    const cached = await cache.match(request, { ignoreSearch: sameOrigin });

    // HTML navigations are network-first while online, then use the downloaded copy.
    if (request.mode === 'navigate') {
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) await cacheResponse(cache, request, fresh);
        return fresh;
      } catch (_) {
        if (cached) return cached;
        const clean = new URL(request.url); clean.search = ''; clean.hash = '';
        const fallback = await cache.match(clean.href);
        if (fallback) return fallback;
        const shell = await cache.match(new URL('./index.html', self.registration.scope).href);
        return shell || Response.error();
      }
    }

    // Assets are cache-first. The initial online download primes the files on-device.
    if (cached) return cached;
    try {
      const response = await fetch(request);
      await cacheResponse(cache, request, response);
      return response;
    } catch (_) {
      return Response.error();
    }
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  if (event.data === 'CLEAR_OFFLINE_PACK') {
    event.waitUntil(caches.delete(CACHE_NAME));
  }
});
