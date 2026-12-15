(() => {
  'use strict';
  const pages = ["Game_Toolkit/index.html","Minesweeper/index.html","agar/tkwars.html","blackjack/index.html","chess/index.html","compass/index.html","converter/index.html","cookie_clicker/index.html","cookie_clicker/index2.html","currency/index.html","darts/index.html","erunners/index.html","fi.html","flappybird/index.html","google_dinosaur_game/index.html","html/index.html","map/index.html","palmon/index.html","password/index.html","pixelart/index.html","pong/index.html","poxel-io/index.html","python/index.html","qr/index.html","racinggame/index.html","reactiontime/index.html","snake/index.html","spaceshooter/index.html","synth/index.html","tank/diep.html","tetris/index.html","tictactoe/index.html","tip/index.html","tracker/index.html","whackamole/index.html","wheel/index.html"];
  const btn = document.getElementById('offline-download-btn');
  const status = document.getElementById('offline-pack-status');
  const badge = document.getElementById('connection-status');
  if (!btn || !status) return;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const times = {'python/index.html':12000,'map/index.html':4500,'poxel-io/index.html':1800,'palmon/index.html':900,'racinggame/index.html':900,'spaceshooter/index.html':900};
  function setStatus(message) { status.textContent = message; }
  function updateConnection() {
    if (badge) { badge.textContent = navigator.onLine ? 'ONLINE' : 'OFFLINE MODE'; badge.classList.toggle('offline', !navigator.onLine); }
  }
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  updateConnection();

  function askWorker(worker, message, timeout=180000) {
    return new Promise((resolve, reject) => {
      if (!('MessageChannel' in window)) return reject(new Error('This browser does not support offline download messaging.'));
      const channel = new MessageChannel();
      const timer = setTimeout(() => { channel.port1.close(); reject(new Error('The offline file download timed out.')); }, timeout);
      channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); resolve(event.data); };
      try { worker.postMessage(message, [channel.port2]); }
      catch (error) { clearTimeout(timer); reject(error); }
    });
  }

  function preloadPage(path) {
    return new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden','true'); frame.tabIndex = -1;
      frame.title = 'Preparing offline files';
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:1280px;height:800px;opacity:0.01;pointer-events:none;border:0;';
      let done = false;
      const finish = result => { if (done) return; done = true; clearTimeout(timer); frame.remove(); resolve(result); };
      const timer = setTimeout(() => finish({ok:false,reason:'load timeout'}), path === 'python/index.html' ? 100000 : 25000);
      frame.addEventListener('error', () => finish({ok:false,reason:'frame error'}), {once:true});
      frame.addEventListener('load', async () => {
        try {
          const w = frame.contentWindow;
          if (path === 'python/index.html') {
            const pyReady = w && w.__PYODIDE_LOAD;
            if (!pyReady || typeof pyReady.then !== 'function') return finish({ok:false,reason:'Python runtime did not start'});
            await Promise.race([pyReady, wait(90000).then(() => { throw new Error('Python runtime timeout'); })]);
          } else {
            await wait(times[path] || 700);
          }
          finish({ok:true});
        } catch (error) { finish({ok:false,reason:String(error.message || error)}); }
      }, {once:true});
      const url = new URL(path, location.href);
      url.searchParams.set('offline-precache','1');
      frame.src = url.href;
      document.body.appendChild(frame);
    });
  }

  async function savePack() {
    if (btn.disabled) return;
    if (!('serviceWorker' in navigator) || !window.isSecureContext) { setStatus('Offline saving needs the HTTPS website.'); return; }
    if (!navigator.onLine) { setStatus('Reconnect to the internet before downloading the offline pack.'); return; }
    btn.disabled = true; btn.textContent = 'SAVING FILES…';
    try {
      if (navigator.storage && navigator.storage.persist) { try { await navigator.storage.persist(); } catch (_) {} }
      const registration = await navigator.serviceWorker.ready;
      let worker = registration.active;
      if (!worker) throw new Error('The offline service worker is not active yet. Reload Marc Coder while online and try again.');
      if (!navigator.serviceWorker.controller) {
        await Promise.race([
          new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once:true })),
          wait(7000)
        ]);
      }
      if (!navigator.serviceWorker.controller) throw new Error('The offline worker is installed but is not controlling this app yet. Reload Marc Coder once while online, then press the download button again.');
      setStatus('Downloading and checking local game and tool files…');
      const local = await askWorker(worker, {type:'PRECACHE_ALL'});
      if (!local.shell) throw new Error('The home screen was not saved. Keep Wi-Fi on and try again.');
      if (local.failed && local.failed.length) {
        setStatus(`Saved ${local.saved} of ${local.total} local files. Missing: ${local.failed.slice(0,5).join(', ')}. Do not disconnect yet.`);
        btn.textContent = 'RETRY OFFLINE DOWNLOAD';
        return;
      }
      let failedPages = [];
      for (let i=0;i<pages.length;i++) {
        setStatus(`Preparing external libraries: ${i+1} of ${pages.length} — ${pages[i]}`);
        const result = await preloadPage(pages[i]);
        if (!result.ok) failedPages.push(pages[i]);
      }
      const cacheNames = await caches.keys();
      const offlineCache = await caches.open('marc-coder-offline-v3');
      const keys = await offlineCache.keys();
      const shellOk = !!(await offlineCache.match(new URL('index.html', registration.scope).href));
      if (!shellOk) throw new Error('The saved home screen could not be verified. Please retry while online.');
      localStorage.setItem('marcCoderOfflinePackDate', new Date().toISOString());
      localStorage.setItem('marcCoderOfflinePackReady', failedPages.length ? 'partial' : '1');
      const externalCount = keys.filter(k => new URL(k.url).origin !== location.origin).length;
      if (failedPages.length) {
        setStatus(`Saved ${local.saved} local files and ${externalCount} external assets. ${failedPages.length} page(s) could not be fully checked: ${failedPages.slice(0,4).join(', ')}. The home screen is saved; test those pages before disconnecting.`);
        btn.textContent = 'RETRY / UPDATE OFFLINE FILES';
      } else {
        setStatus(`Verified ${local.saved} local files, saved the home screen, and cached ${externalCount} external assets. Close and reopen Marc Coder once while online, then test with Wi-Fi off. Multiplayer and live services still need internet.`);
        btn.textContent = 'UPDATE OFFLINE FILES';
      }
    } catch (error) {
      console.error('Offline pack preparation failed:', error);
      setStatus(`Offline preparation failed: ${error.message || error}`);
      btn.textContent = 'TRY AGAIN';
    } finally { btn.disabled = false; }
  }
  btn.addEventListener('click', savePack);
  const ready = localStorage.getItem('marcCoderOfflinePackReady');
  const date = localStorage.getItem('marcCoderOfflinePackDate');
  if (ready === '1' || ready === 'partial') {
    setStatus(`Offline preparation previously ran${date ? ' on '+new Date(date).toLocaleString() : ''}. Press UPDATE OFFLINE FILES to verify and refresh it.`);
    btn.textContent = 'UPDATE OFFLINE FILES';
  } else { setStatus('Not verified yet. Connect to the internet and save games and tools to this device.'); }
})();
