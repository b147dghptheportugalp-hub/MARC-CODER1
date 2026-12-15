(() => {
  'use strict';
  const pages = ["synth/index.html","spaceshooter/index.html","racinggame/index.html","chess/index.html","google_dinosaur_game/index.html","snake/index.html","tictactoe/index.html","Minesweeper/index.html","cookie_clicker/index.html","darts/index.html","tracker/index.html","blackjack/index.html","poxel-io/index.html","flappybird/index.html","erunners/index.html","whackamole/index.html","reactiontime/index.html","pong/index.html","tetris/index.html","agar/tkwars.html","tank/diep.html","html/index.html","python/index.html","palmon/index.html","compass/index.html","pixelart/index.html","wheel/index.html","qr/index.html","password/index.html","tip/index.html","converter/index.html","currency/index.html","Game_Toolkit/index.html","map/index.html"];
  const btn = document.getElementById('offline-download-btn');
  const status = document.getElementById('offline-pack-status');
  const onlineBadge = document.getElementById('connection-status');
  if (!btn || !status) return;

  const preloadTimes = {
    'python/index.html': 12000,
    'map/index.html': 7000,
    'poxel-io/index.html': 2200,
    'palmon/index.html': 1800
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const isPreloadFrame = () => new URLSearchParams(location.search).has('offline-precache');

  function updateConnection() {
    if (onlineBadge) {
      onlineBadge.textContent = navigator.onLine ? 'ONLINE' : 'OFFLINE MODE';
      onlineBadge.classList.toggle('offline', !navigator.onLine);
    }
  }
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  updateConnection();

  function setStatus(message) { status.textContent = message; }
  function addCacheFrame(page) {
    return new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.title = 'Preparing offline game files';
      frame.style.cssText = 'position:fixed;left:-200vw;top:0;width:1280px;height:800px;opacity:0.001;pointer-events:none;border:0;z-index:-1;';
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const w = frame.contentWindow;
        if (page === 'python/index.html' && w && w.__PYODIDE_LOAD && typeof w.__PYODIDE_LOAD.then === 'function') {
          Promise.race([w.__PYODIDE_LOAD.catch(() => null), wait(45000)]).finally(() => {
            frame.remove(); resolve();
          });
        } else {
          wait(preloadTimes[page] || 650).finally(() => { frame.remove(); resolve(); });
        }
      };
      frame.addEventListener('load', finish, { once: true });
      frame.addEventListener('error', finish, { once: true });
      document.body.appendChild(frame);
      const u = new URL(page, location.href);
      u.searchParams.set('offline-precache', '1');
      frame.src = u.href;
      setTimeout(finish, page === 'python/index.html' ? 20000 : 12000);
    });
  }

  async function savePack() {
    if (btn.disabled) return;
    if (!('serviceWorker' in navigator) || !window.isSecureContext) {
      setStatus('Offline saving needs the installed HTTPS website.');
      return;
    }
    if (!navigator.onLine) {
      setStatus('Connect to the internet once, then press SAVE GAMES & TOOLS TO THIS DEVICE.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'PREPARING OFFLINE FILES…';
    let failed = 0;
    try {
      if (navigator.storage && navigator.storage.persist) {
        try { await navigator.storage.persist(); } catch (_) {}
      }
      const registration = await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller && registration.active) {
        registration.active.postMessage('SKIP_WAITING');
        await Promise.race([
          new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })),
          wait(5000)
        ]);
      }
      // Local pages/assets are already precached by sw.js. Visiting each page now
      // downloads its external static dependencies (Three.js, Pyodide, Cesium, fonts, etc.).
      for (let i = 0; i < pages.length; i++) {
        setStatus(`Saving game and tool files: ${i + 1} of ${pages.length} — ${pages[i]}`);
        try { await addCacheFrame(pages[i]); } catch (_) { failed++; }
      }
      localStorage.setItem('marcCoderOfflinePackReady', '1');
      localStorage.setItem('marcCoderOfflinePackDate', new Date().toISOString());
      setStatus(failed ? `Offline files were saved, but ${failed} page(s) did not finish loading. Open those once online, then update the pack.` : 'Offline files downloaded. Test the app with Wi-Fi off; live multiplayer and live web services remain online-only.');
      btn.textContent = 'UPDATE OFFLINE FILES';
    } catch (error) {
      console.error('Offline pack error:', error);
      setStatus('Could not prepare the offline pack. Check your connection and try again.');
      btn.textContent = 'TRY OFFLINE DOWNLOAD AGAIN';
    } finally {
      btn.disabled = false;
    }
  }

  btn.addEventListener('click', savePack);
  const savedAt = localStorage.getItem('marcCoderOfflinePackDate');
  if (localStorage.getItem('marcCoderOfflinePackReady') === '1') {
    setStatus(`Offline pack was prepared${savedAt ? ' on ' + new Date(savedAt).toLocaleString() : ''}. Select UPDATE OFFLINE FILES after website updates.`);
    btn.textContent = 'UPDATE OFFLINE FILES';
  } else {
    setStatus('Not downloaded yet. Connect to the internet and save the games and tools to this device.');
  }

  // iMessage remains an online-only service and is never put in the offline pack.
  const imsgLink = document.querySelector('a[href*="imsg-io.onrender.com"]');
  if (imsgLink) {
    imsgLink.dataset.onlineOnly = 'true';
    imsgLink.addEventListener('click', event => {
      if (!navigator.onLine) {
        event.preventDefault();
        setStatus('iMessage Games needs its external server and is unavailable offline.');
      }
    });
  }
})();
