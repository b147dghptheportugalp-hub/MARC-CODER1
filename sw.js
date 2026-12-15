/* Marc Coder Service Worker v3
   Fixes game/tool navigation: no short navigation timeout and no fallback to
   the home screen for every failed child-page request. Offline navigation uses
   the exact cached page. Online multiplayer/API traffic is never cached.
*/
'use strict';

const CACHE_PREFIX = 'marc-coder-offline-';
const CACHE_NAME = CACHE_PREFIX + 'v3';
const APP_SCOPE = self.registration.scope;
const ROOT_URL = APP_SCOPE;
const INDEX_URL = new URL('index.html', APP_SCOPE).href;

// Static files actually present in the supplied Marc Coder project.
// iMessage, server code, account data, package files and Git metadata are omitted.
const OFFLINE_FILES = [
  'Game_Toolkit/index.html',
  'Game_Toolkit/script.js',
  'Game_Toolkit/style.css',
  'Game_Toolkit/tools/pixel-art.js',
  'Minesweeper/index.html',
  'agar/tkwars.html',
  'blackjack/index.html',
  'blackjack/script.js',
  'blackjack/style.css',
  'chess/index.html',
  'chess/thework.css',
  'compass/index.html',
  'converter/index.html',
  'cookie_clicker/index.html',
  'cookie_clicker/index2.html',
  'currency/index.html',
  'darts/index.html',
  'erunners/index.html',
  'fi.html',
  'flappybird/index.html',
  'google_dinosaur_game/index.html',
  'html/index.html',
  'i.html',
  'icon-192.png',
  'icon-512.png',
  'index.html',
  'manifest.json',
  'map/index.html',
  'offline-manager.js',
  'palmon/index.html',
  'password/index.html',
  'pixelart/index.html',
  'pong/index.html',
  'poxel-io/bullet_model/Bullet.obj',
  'poxel-io/gun_models/ak47.obj',
  'poxel-io/gun_models/lmg.obj',
  'poxel-io/gun_models/m82.obj',
  'poxel-io/gun_models/mp5.obj',
  'poxel-io/gun_models/pistol.obj',
  'poxel-io/gun_models/smg.obj',
  'poxel-io/gun_models/sniper.obj',
  'poxel-io/heavy-smg.obj',
  'poxel-io/icon-192.png',
  'poxel-io/icon-512.png',
  'poxel-io/index.html',
  'poxel-io/manifest.json',
  'poxel-io/sw.js',
  'python/index.html',
  'qr/index.html',
  'racinggame/index.html',
  'reactiontime/index.html',
  'snake/index.html',
  'spaceshooter/index.html',
  'style.css',
  'sw.js',
  'synth/index.html',
  'tank/diep.html',
  'test2.html',
  'test_games.html',
  'tetris/index.html',
  'tictactoe/index.html',
  'tip/index.html',
  'tracker/index.html',
  'whackamole/index.html',
  'wheel/index.html'
];

const NEVER_CACHE_PATHS = [
  '/api/', '/socket.io/', '/ws/', '/auth/', '/login', '/logout',
  '/imsg/', '/data/'
];
const NEVER_CACHE_HOSTS = [
  'imessage.games', 'open.er-api.com', 'nominatim.openstreetmap.org'
];
const STATIC_EXT = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|jpe?g|webp|gif|svg|ico|obj|fbx|glb|gltf|mp3|wav|ogg|wasm|data|zip|terrain|pbf|ktx2|json)$/i;

function isNeverCache(url) {
  const host = url.hostname.toLowerCase();
  if (NEVER_CACHE_HOSTS.includes(host)) return true;
  if (host.endsWith('.onrender.com')) return true; // multiplayer and hosted services
  return NEVER_CACHE_PATHS.some(part => url.pathname.includes(part));
}

function shouldHandle(request, url) {
  if (request.method !== 'GET' || isNeverCache(url)) return false;
  if (url.origin === self.location.origin) return true;
  return ['script', 'style', 'font', 'image', 'worker', 'sharedworker'].includes(request.destination)
      || STATIC_EXT.test(url.pathname);
}

function normalisedUrl(input) {
  const url = new URL(typeof input === 'string' ? input : input.url);
  url.search = '';
  url.hash = '';
  return url.href;
}

async function putResponse(cache, key, response) {
  if (!response || !(response.ok || response.type === 'opaque')) return false;
  try {
    await cache.put(key, response.clone());
    return true;
  } catch (error) {
    console.warn('[Marc Coder SW] Could not cache', key, error);
    return false;
  }
}

async function cacheOne(cache, path) {
  const url = new URL(path, APP_SCOPE).href;
  try {
    const response = await fetch(new Request(url, { cache: 'reload' }));
    if (!response.ok) return false;
    return await putResponse(cache, url, response);
  } catch (_) {
    return false;
  }
}

async function precacheLocalFiles() {
  const cache = await caches.open(CACHE_NAME);
  let saved = 0;
  const failed = [];

  // Small batches avoid opening dozens of simultaneous requests on mobile.
  for (let i = 0; i < OFFLINE_FILES.length; i += 6) {
    const batch = OFFLINE_FILES.slice(i, i + 6);
    const results = await Promise.all(batch.map(async path => ({
      path,
      ok: await cacheOne(cache, path)
    })));
    for (const item of results) {
      if (item.ok) saved++;
      else failed.push(item.path);
    }
  }
  return { total: OFFLINE_FILES.length, saved, failed };
}

async function cacheAppShell(cache) {
  let response;
  try {
    response = await fetch(new Request(INDEX_URL, { cache: 'reload' }));
  } catch (_) {
    return false;
  }
  if (!response.ok) return false;
  await cache.put(INDEX_URL, response.clone());
  await cache.put(ROOT_URL, response.clone());
  return true;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Install the worker even if an optional game asset is unavailable.
    await cacheAppShell(cache);
    await precacheLocalFiles();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function cachedNavigation(cache, requestUrl) {
  const key = normalisedUrl(requestUrl);
  let cached = await cache.match(key);
  if (cached) return cached;

  const url = new URL(key);
  if (url.pathname.endsWith('/')) {
    const folderIndex = new URL('index.html', url).href;
    cached = await cache.match(folderIndex);
    if (cached) return cached;
  }
  return null;
}

function offlinePage(url) {
  const safeUrl = String(url).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not saved</title><body style="font:16px system-ui;background:#101722;color:#eef;padding:32px;max-width:640px;margin:auto"><h1>This page has not been saved for offline use</h1><p>Connect to the internet and open this game or tool once, then update the offline files.</p><p><code>${safeUrl}</code></p><p><a style="color:#00ffcc" href="${INDEX_URL}">Return to Marc Coder</a></p></body></html>`,
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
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

    if (request.mode === 'navigate' && sameOrigin) {
      // Crucial: use the normal network request without a short timeout.
      // A slow game navigation must never silently become the home screen.
      try {
        const response = await fetch(request);
        if (response.ok) {
          await putResponse(cache, normalisedUrl(request), response);
        }
        return response;
      } catch (_) {
        const savedPage = await cachedNavigation(cache, request.url);
        if (savedPage) return savedPage;
        return offlinePage(url.pathname);
      }
    }

    // Cache-first for static files; network response is saved for later use.
    const key = normalisedUrl(request);
    const cached = await cache.match(request) || await cache.match(key);
    if (cached) return cached;

    try {
      const response = await fetch(request);
      if (response.ok || response.type === 'opaque') {
        await putResponse(cache, key, response);
      }
      return response;
    } catch (_) {
      return Response.error();
    }
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (event.data === 'CLEAR_OFFLINE_PACK') {
    event.waitUntil(caches.delete(CACHE_NAME));
    return;
  }
  if (event.data && event.data.type === 'PRECACHE_ALL') {
    event.waitUntil((async () => {
      const result = await precacheLocalFiles();
      const cache = await caches.open(CACHE_NAME);
      const shell = !!(await cache.match(INDEX_URL)) && !!(await cache.match(ROOT_URL));
      const port = event.ports && event.ports[0];
      if (port) port.postMessage({ ...result, shell });
    })());
  }
});
