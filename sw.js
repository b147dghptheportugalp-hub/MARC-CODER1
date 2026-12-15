/* Marc Coder offline startup fix v2.
   Caches the app entry URL as well as index.html, precaches local front-end
   files, and serves cached pages on a cold offline launch. iMessage and APIs
   are deliberately excluded. */
'use strict';
const CACHE_PREFIX = 'marc-coder-offline-';
const CACHE_NAME = CACHE_PREFIX + 'v2';
const APP_SCOPE = self.registration.scope;
const INDEX_URL = new URL('index.html', APP_SCOPE).href;
const ROOT_URL = APP_SCOPE;
const OFFLINE_FILES = ["Game_Toolkit/index.html","Game_Toolkit/script.js","Game_Toolkit/style.css","Game_Toolkit/tools/pixel-art.js","Minesweeper/index.html","agar/tkwars.html","blackjack/index.html","blackjack/script.js","blackjack/style.css","chess/index.html","chess/thework.css","compass/index.html","converter/index.html","cookie_clicker/index.html","cookie_clicker/index2.html","currency/index.html","darts/index.html","erunners/index.html","fi.html","flappybird/index.html","google_dinosaur_game/index.html","html/index.html","i.html","icon-192.png","icon-512.png","index.html","manifest.json","map/index.html","offline-manager.js","palmon/index.html","password/index.html","pixelart/index.html","pong/index.html","poxel-io/bullet_model/Bullet.obj","poxel-io/gun_models/ak47.obj","poxel-io/gun_models/lmg.obj","poxel-io/gun_models/m82.obj","poxel-io/gun_models/mp5.obj","poxel-io/gun_models/pistol.obj","poxel-io/gun_models/smg.obj","poxel-io/gun_models/sniper.obj","poxel-io/heavy-smg.obj","poxel-io/icon-192.png","poxel-io/icon-512.png","poxel-io/index.html","poxel-io/manifest.json","python/index.html","qr/index.html","racinggame/index.html","reactiontime/index.html","snake/index.html","spaceshooter/index.html","style.css","sw.js","synth/index.html","tank/diep.html","test2.html","test_games.html","tetris/index.html","tictactoe/index.html","tip/index.html","tracker/index.html","whackamole/index.html","wheel/index.html"];
const NEVER_CACHE_PATHS = ['/api/','/socket.io/','/ws/','/auth/','/login','/logout','/imsg/','/data/'];
const NEVER_CACHE_HOSTS = ['imsg-io.onrender.com','imessage.games','open.er-api.com','nominatim.openstreetmap.org'];
const STATIC_EXT = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|jpe?g|webp|gif|svg|ico|obj|fbx|mp3|wav|ogg|wasm|data|zip|terrain|ktx2|json)$/i;

function shouldNeverCache(url) {
  return NEVER_CACHE_HOSTS.includes(url.hostname) || NEVER_CACHE_PATHS.some(p => url.pathname.includes(p));
}
function shouldHandle(request, url) {
  if (request.method !== 'GET' || shouldNeverCache(url)) return false;
  if (url.origin === self.location.origin) return true;
  return ['script','style','font','image','worker','sharedworker'].includes(request.destination) || STATIC_EXT.test(url.pathname);
}
async function putIfCacheable(cache, request, response) {
  if (!response || !(response.ok || response.type === 'opaque')) return false;
  try { await cache.put(request, response.clone()); return true; } catch (_) { return false; }
}
async function fetchOne(cache, path) {
  const url = new URL(path, APP_SCOPE).href;
  const key = new Request(url);
  const existing = await cache.match(key);
  if (existing) return true;
  try {
    const response = await fetch(new Request(url, {cache:'reload'}));
    return await putIfCacheable(cache, key, response);
  } catch (_) { return false; }
}
async function precacheLocalFiles() {
  const cache = await caches.open(CACHE_NAME);
  let saved = 0;
  const failed = [];
  // Process in small batches to avoid overwhelming the browser or host.
  for (let i = 0; i < OFFLINE_FILES.length; i += 6) {
    const batch = OFFLINE_FILES.slice(i, i + 6);
    const results = await Promise.all(batch.map(async path => ({path, ok: await fetchOne(cache, path)})));
    for (const result of results) { if (result.ok) saved++; else failed.push(result.path); }
  }
  return {total:OFFLINE_FILES.length, saved, failed};
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // The app shell is essential: fail installation if it cannot be saved.
    const response = await fetch(new Request(INDEX_URL, {cache:'reload'}));
    if (!response.ok) throw new Error('Could not download Marc Coder index.html');
    await cache.put(INDEX_URL, response.clone());
    // The PWA manifest opens ./index.html; some browser shortcuts request ./.
    await cache.put(ROOT_URL, response.clone());
    await precacheLocalFiles();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function findNavigationFallback(cache, request) {
  const cached = await cache.match(request, {ignoreSearch:true});
  if (cached) return cached;
  const url = new URL(request.url);
  if (url.pathname.endsWith('/')) {
    const index = new URL('index.html', url).href;
    const page = await cache.match(index, {ignoreSearch:true});
    if (page) return page;
  }
  return (await cache.match(INDEX_URL)) || (await cache.match(ROOT_URL)) || null;
}
async function timedFetch(request, timeoutMs=2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(new Request(request, {signal:controller.signal})); }
  finally { clearTimeout(timer); }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch (_) { return; }
  if (!shouldHandle(request, url)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const sameOrigin = url.origin === self.location.origin;
    const cached = request.mode === 'navigate'
      ? await findNavigationFallback(cache, request)
      : await cache.match(request);
    if (request.mode === 'navigate') {
      // On offline launches, prefer the local copy immediately. Online launches
      // try the network briefly, then fall back to the saved page.
      if (!self.navigator.onLine && cached) return cached;
      try {
        const fresh = await timedFetch(request);
        if (fresh && fresh.ok) {
          await putIfCacheable(cache, request, fresh);
          if (sameOrigin && url.pathname.endsWith('/')) await cache.put(url.href, fresh.clone());
          return fresh;
        }
        return cached || fresh;
      } catch (_) { return cached || Response.error(); }
    }
    if (cached) return cached;
    try {
      const response = await fetch(request);
      await putIfCacheable(cache, request, response);
      return response;
    } catch (_) { return Response.error(); }
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'PRECACHE_ALL') {
    event.waitUntil((async () => {
      const result = await precacheLocalFiles();
      const cache = await caches.open(CACHE_NAME);
      const shell = !!(await cache.match(INDEX_URL)) && !!(await cache.match(ROOT_URL));
      const port = event.ports && event.ports[0];
      if (port) port.postMessage({...result, shell});
    })());
  }
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
