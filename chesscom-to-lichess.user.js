// ==UserScript==
// @name         Chess.com → Lichess auto-analysis
// @namespace    chesscom-to-lichess
// @version      1.4
// @description  When a chess.com game you are playing ends, import it into Lichess, open it and request server analysis.
// @match        https://www.chess.com/*
// @match        https://lichess.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @grant        unsafeWindow
// @connect      www.chess.com
// @connect      api.chess.com
// @connect      lichess.org
// @require      https://cdnjs.cloudflare.com/ajax/libs/chess.js/0.10.3/chess.min.js#sha256=eqQw3yuTEYSQQIUa3vMMTeSfbIzv24BkWkJi8flcRF8=
// @homepageURL  https://github.com/Syn3xar/chesscom-to-lichess
// @updateURL    https://raw.githubusercontent.com/Syn3xar/chesscom-to-lichess/main/chesscom-to-lichess.user.js
// @downloadURL  https://raw.githubusercontent.com/Syn3xar/chesscom-to-lichess/main/chesscom-to-lichess.user.js
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const POLL_MS = 4000;              // how often to check the game in the address bar
  const RECENT_MS = 10 * 60 * 1000;  // a game counts as "just played" if it ended in the last 10 min
  const ARCHIVE_RETRIES = 18;        // PGN lookup: 18 × 10 s = 3 min max
  const ARCHIVE_DELAY_MS = 10000;
  const startedAt = Date.now();

  const log = (...a) => console.log('%c[chess→lichess]', 'color:#629924;font-weight:bold', ...a);

  // ---------- on-page status badge ----------
  let badge;
  function status(text, color) {
    log(text);
    if (!document.body) return;
    if (!badge) {
      badge = document.createElement('div');
      badge.style.cssText = 'position:fixed;bottom:8px;left:8px;z-index:2147483647;padding:4px 8px;' +
        'border-radius:6px;font:12px/1.3 system-ui,sans-serif;color:#fff;background:#333;opacity:.85;' +
        'pointer-events:none;max-width:320px';
      document.body.appendChild(badge);
    }
    badge.textContent = '♞→Lichess: ' + text;
    badge.style.background = color || '#333';
  }

  if (location.hostname === 'lichess.org') { lichessPage(); return; }

  // ---------- settings ----------
  const imported = () => GM_getValue('imported', {});      // chess.com id -> lichess url / outcome
  const markImported = (id, url) => {
    const m = imported();
    m[id] = url;
    const keys = Object.keys(m);
    if (keys.length > 500) keys.slice(0, keys.length - 500).forEach(k => delete m[k]);
    GM_setValue('imported', m);
  };

  function myUsername() {
    const saved = GM_getValue('username', '');
    if (saved) return saved.toLowerCase();
    try {
      const c = unsafeWindow.context;
      const u = c && c.user && c.user.username;
      if (u) return String(u).toLowerCase();
    } catch (e) { /* ignore */ }
    return '';
  }

  GM_registerMenuCommand('Set my chess.com username', () => {
    const v = prompt('Your chess.com username (only your games get imported):', GM_getValue('username', ''));
    if (v !== null) { GM_setValue('username', v.trim()); status('username set to ' + v.trim()); }
  });
  GM_registerMenuCommand('Toggle auto-import on/off', () => {
    const off = !GM_getValue('disabled', false);
    GM_setValue('disabled', off);
    status(off ? 'paused' : 'watching for game endings', off ? '#a33' : '#333');
  });
  GM_registerMenuCommand('Import this / my latest game now', () => {
    const g = gameFromUrl(location.href) || gameFromDom(document);
    if (g) importGame(g, true); else importLatest(true);
  });

  // ---------- helpers ----------
  function notify(text) {
    status(text, '#a33');
    try { GM_notification({ title: 'Chess.com → Lichess', text, timeout: 6000 }); } catch (e) { /* ignore */ }
  }

  function request(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({ ...opts, onload: resolve, onerror: reject, ontimeout: reject, timeout: 20000 });
    });
  }

  async function getJson(url) {
    const r = await request({ method: 'GET', url, headers: { Accept: 'application/json' } });
    if (r.status !== 200) throw new Error(`HTTP ${r.status} for ${url}`);
    return JSON.parse(r.responseText);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // /game/live/123, /game/daily/123, /game/123, /live/game/123, /analysis/game/live/123 ...
  function gameFromUrl(href) {
    let u;
    try { u = new URL(href, location.href); } catch (e) { return null; }
    let m = u.pathname.match(/\/game\/(live|daily)\/(\d+)/) || u.pathname.match(/\/(live|daily)\/game\/(\d+)/);
    if (m) return { type: m[1], id: m[2] };
    m = u.pathname.match(/\/game\/(\d+)(?:$|[/?#])/);
    if (m) return { type: 'live', id: m[1] };
    return null;
  }

  // Look for a link to the game (e.g. the "Game Review" button) inside the game-over popup.
  function gameFromDom(root) {
    for (const a of root.querySelectorAll('a[href]')) {
      const g = gameFromUrl(a.getAttribute('href'));
      if (g) return g;
    }
    return null;
  }

  async function gameStatus(g) {
    const data = await getJson(`https://www.chess.com/callback/${g.type}/game/${g.id}`);
    return data.game;
  }

  // ---------- PGN straight from chess.com's game data ----------
  // chess.com sends the moves in its compact "TCN" code: two characters per move.
  const TCN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  function decodeTcn(s) {
    const files = 'abcdefgh', out = [];
    for (let i = 0; i + 1 < s.length; i += 2) {
      const f = TCN.indexOf(s[i]);
      let t = TCN.indexOf(s[i + 1]);
      const mv = {};
      if (t > 63) {   // promotion: piece and direction are packed into the target character
        mv.promotion = 'qnrbkp'[Math.floor((t - 64) / 3)];
        t = f + (f < 16 ? -8 : 8) + ((t - 1) % 3) - 1;
      }
      mv.from = files[f % 8] + (Math.floor(f / 8) + 1);
      mv.to = files[t % 8] + (Math.floor(t / 8) + 1);
      out.push(mv);
    }
    return out;
  }

  function clk(ds) {   // tenths of a second -> h:mm:ss.d
    const s = ds / 10, h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return `${h}:${String(m).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
  }

  function pgnFromCallback(game, ChessCtor) {
    const h = game.pgnHeaders || {};
    let fen = game.initialSetup || (h.SetUp === '1' && h.FEN) || '';
    if (fen === START_FEN) fen = '';
    const board = fen ? new ChessCtor(fen) : new ChessCtor();
    const stamps = (game.moveTimestamps || '').split(',').filter(Boolean).map(Number);
    const sans = decodeTcn(game.moveList || '').map(mv => {
      const r = board.move(mv);
      if (!r) throw new Error('unreadable move ' + JSON.stringify(mv));
      return r.san;
    });
    const tags = Object.assign({}, h);
    delete tags.SetUp; delete tags.FEN;
    if (fen) { tags.SetUp = '1'; tags.FEN = fen; }
    tags.Site = 'Chess.com';
    tags.Link = `https://www.chess.com/game/${game.isLiveGame === false ? 'daily' : 'live'}/${game.id}`;
    const blackFirst = !!fen && fen.split(' ')[1] === 'b';
    let moveNo = fen ? (Number(fen.split(' ')[5]) || 1) : 1, body = '';
    sans.forEach((san, i) => {
      const white = blackFirst ? i % 2 === 1 : i % 2 === 0;
      if (white) body += `${moveNo}. `; else if (i === 0) body += `${moveNo}... `;
      body += san + (stamps[i] != null ? ` {[%clk ${clk(stamps[i])}]}` : '') + ' ';
      if (!white) moveNo++;
    });
    const head = Object.entries(tags).map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n');
    return `${head}\n\n${body}${h.Result || '*'}\n`;
  }

  // ---------- trigger 1: game ID in the address bar ----------
  const seenInProgress = {};
  let busy = {};

  async function tick() {
    if (GM_getValue('disabled', false)) return;
    const g = gameFromUrl(location.href);
    if (!g || imported()[g.id] || busy[g.id]) return;
    let game;
    try { game = await gameStatus(g); } catch (e) { log('status check failed', e); return; }
    if (!game) return;
    if (!game.isFinished) {
      if (!seenInProgress[g.id]) status('watching game ' + g.id, '#333');
      seenInProgress[g.id] = true;
      return;
    }
    const endedRecently = game.endTime && (Date.now() - game.endTime * 1000) < RECENT_MS;
    if (!seenInProgress[g.id] && !endedRecently) return;   // an old game you're only viewing
    importGame(g, false, game);
  }

  // ---------- trigger 2: the game-over popup appears (works on /play/online too) ----------
  // No \b: the popup's text nodes are often glued together ("Hikaru wonby resignation").
  const END_TEXT = /won|wins|draw|stalemate|checkmate|resignation|timeout|on time|abandon|agreement|repetition|insufficient/i;
  let lastPopupAt = 0;

  function looksLikeGameOver(el) {
    if (el && el.nodeType === 3) el = el.parentElement;   // text filled in after the popup opened
    if (!el || el.nodeType !== 1) return null;
    const sel = '[class*="game-over"], [class*="gameOver"], [data-cy*="game-over"], [class*="game-result"]';
    const box = el.closest(sel) || el.querySelector(sel);
    if (!box) return null;
    const t = box.textContent || '';
    if (/abort/i.test(t)) return null;   // aborted games never reach the archive
    return END_TEXT.test(t) ? box : null;
  }

  function onGameOverPopup(box) {
    if (GM_getValue('disabled', false)) return;
    if (Date.now() - lastPopupAt < 15000) return;   // one trigger per game ending
    lastPopupAt = Date.now();
    log('game-over popup seen', (box.textContent || '').slice(0, 120));
    // chess.com usually switches the address to /game/<id> right after the game; give it a moment.
    const find = () => gameFromDom(box) || gameFromUrl(location.href);
    let tries = 0;
    (function look() {
      const g = find();
      if (g) return importGame(g, false);
      if (++tries < 6) return setTimeout(look, 500);
      const any = gameFromDom(document);
      if (any) importGame(any, false); else importLatest(false);
    })();
  }

  new MutationObserver(muts => {
    for (const m of muts) for (const n of m.addedNodes) {
      const box = looksLikeGameOver(n);
      if (box) { onGameOverPopup(box); return; }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- importing ----------
  async function importGame(g, manual, game) {
    if (busy[g.id]) return;
    if (!manual && imported()[g.id]) return;
    busy[g.id] = true;
    try {
      status('game over, fetching PGN…', '#b58b00');
      // The status endpoint can answer 404 for a few seconds right after a game ends.
      // It only tells us the players, so if it keeps failing, carry on with your username.
      for (let i = 0; i < 8 && !(game && game.isFinished && game.moveList); i++) {
        if (i) await sleep(2500);
        try { game = await gameStatus(g); } catch (e) { log('status lookup failed, retrying', e); }
      }
      if (!game && !myUsername()) { notify('Set your chess.com username in the Violentmonkey menu first.'); return; }
      if (!manual && game && game.isFinished === false) { status('game still running'); return; }
      if (!manual && game && !seenInProgress[g.id] && game.endTime && Date.now() - game.endTime * 1000 > RECENT_MS) {
        status('old game, not importing'); return;   // just viewing a past game
      }
      const h = (game && game.pgnHeaders) || {};
      const players = [h.White, h.Black].filter(Boolean).map(s => s.toLowerCase());
      const me = myUsername();
      if (!manual && me && players.length && !players.includes(me)) {
        markImported(g.id, 'skipped'); status('not your game, skipped'); return;
      }
      const who = me && players.includes(me) ? me : (players[0] || me);
      // Fast path: build the PGN from the moves chess.com already sent us (no archive wait).
      let hit = null;
      if (game && game.isFinished && game.moveList && typeof Chess === 'function') {
        try {
          hit = { pgn: pgnFromCallback(game, Chess), end_time: game.endTime, black: { username: h.Black || '' } };
          log('built PGN from game data');
        } catch (e) { log('could not build PGN from game data, using archive', e); }
      }
      // Slow path: the public archive (can lag a few minutes).
      if (!hit) hit = await pollArchive(who, monthsFor(h.Date), games => games.find(x => x.url && x.url.endsWith('/' + g.id)));
      if (hit && !manual && !seenInProgress[g.id] && Date.now() - hit.end_time * 1000 > RECENT_MS) {
        status('old game, not importing'); return;
      }
      if (!hit) { markImported(g.id, 'no-pgn'); notify('chess.com hasn\'t published the PGN yet. Use the menu: "Import … now".'); return; }
      await sendToLichess(g.id, hit, me);
    } catch (e) {
      log(e); markImported(g.id, 'failed'); notify('Import failed: ' + (e && e.message ? e.message : e));
    } finally {
      delete busy[g.id];
    }
  }

  // No game ID on the page: take your newest game from the archive that just ended.
  async function importLatest(manual) {
    const me = myUsername();
    if (!me) { notify('Set your chess.com username in the Violentmonkey menu first.'); return; }
    if (busy.latest) return;
    busy.latest = true;
    try {
      status('game over, finding it in your archive…', '#b58b00');
      const since = manual ? 0 : Math.min(startedAt, Date.now() - RECENT_MS) / 1000;
      const done = imported();
      const hit = await pollArchive(me, monthsFor(), games => games
        .filter(x => x.end_time >= since && x.url && !done[x.url.split('/').pop()])
        .sort((a, b) => b.end_time - a.end_time)[0]);
      if (!hit) { notify('Couldn\'t find the finished game in your chess.com archive yet.'); return; }
      await sendToLichess(hit.url.split('/').pop(), hit, me);
    } catch (e) {
      log(e); notify('Import failed: ' + (e && e.message ? e.message : e));
    } finally {
      delete busy.latest;
    }
  }

  function monthsFor(pgnDate) {
    const months = [];
    const d = pgnDate ? pgnDate.split('.') : null;   // "2026.12.19"
    if (d && d.length === 3) months.push(`${d[0]}/${d[1]}`);
    const now = new Date();
    const cur = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    if (!months.includes(cur)) months.push(cur);
    return months;
  }

  // The public archive can lag the end of a game by a few seconds, so retry.
  async function pollArchive(username, months, pick) {
    if (!username) return null;
    for (let i = 0; i < ARCHIVE_RETRIES; i++) {
      for (const ym of months) {
        try {
          const a = await getJson(`https://api.chess.com/pub/player/${encodeURIComponent(username)}/games/${ym}?t=${Date.now()}`);
          const hit = pick(a.games || []);
          if (hit && hit.pgn) return hit;
        } catch (e) { log('archive fetch failed', e); }
      }
      status(`waiting for chess.com to publish the game… (${i + 1}/${ARCHIVE_RETRIES})`, '#b58b00');
      await sleep(ARCHIVE_DELAY_MS);
    }
    return null;
  }

  async function sendToLichess(id, hit, me) {
    status('uploading to Lichess…', '#b58b00');
    const r = await request({
      method: 'POST',
      url: 'https://lichess.org/api/import',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      data: 'pgn=' + encodeURIComponent(hit.pgn),
    });
    if (r.status === 429) { markImported(id, 'rate-limited'); notify('Lichess rate limit hit; use the menu to retry in a minute.'); return; }
    if (r.status !== 200) { markImported(id, 'failed'); notify(`Lichess import failed (HTTP ${r.status}).`); return; }
    const res = JSON.parse(r.responseText);
    const url = res.url || `https://lichess.org/${res.id}`;
    const asBlack = me && hit.black && hit.black.username && hit.black.username.toLowerCase() === me;
    const target = url + (asBlack ? '/black' : '');
    markImported(id, target);
    // Tell the Lichess side of this script to request server analysis when the game opens.
    const pending = GM_getValue('pendingAnalysis', {});
    pending[res.id || url.split('/').pop()] = Date.now();
    GM_setValue('pendingAnalysis', pending);
    status('opened on Lichess ✓', '#629924');
    GM_openInTab(target, { active: true, insert: true });
  }

  // ---------- Lichess side: request server analysis for games this script imported ----------
  function lichessPage() {
    const m = location.pathname.match(/^\/([A-Za-z0-9]{8})(?:\/|$)/);
    if (!m) return;
    const id = m[1];
    const pending = GM_getValue('pendingAnalysis', {});
    for (const k of Object.keys(pending)) if (Date.now() - pending[k] > 30 * 60 * 1000) delete pending[k];
    const wanted = !!pending[id];
    delete pending[id];                       // one attempt per game
    GM_setValue('pendingAnalysis', pending);
    if (!wanted) return;

    status('requesting server analysis…', '#b58b00');
    const deadline = Date.now() + 15000;
    let tabClicked = false;

    (function attempt() {
      const form = document.querySelector('form.future-game-analysis');
      if (form) {
        if (form.classList.contains('must-login')) { status('log in to Lichess to get server analysis', '#a33'); return; }
        const btn = form.querySelector('button, [type="submit"]');
        if (btn) btn.click(); else form.requestSubmit();
        status('server analysis requested ✓', '#629924');
        return;
      }
      // The request button lives in the "Computer analysis" tab under the board.
      if (!tabClicked) {
        const tab = document.querySelector('[data-panel="computer-analysis"], .analyse__underboard__menu .computer-analysis');
        if (tab) { tab.click(); tabClicked = true; }
      }
      if (Date.now() < deadline) { setTimeout(attempt, 500); return; }
      requestDirectly(id);                    // button never showed up: ask the server ourselves
    })();
  }

  async function requestDirectly(id) {
    try {
      const pageFetch = (unsafeWindow && unsafeWindow.fetch) ? unsafeWindow.fetch.bind(unsafeWindow) : fetch;
      const r = await pageFetch(`/${id}/request-analysis`, { method: 'POST', credentials: 'same-origin' });
      if (r.ok) { status('server analysis requested ✓', '#629924'); setTimeout(() => location.reload(), 1500); }
      else if (r.status === 401 || r.status === 403) status('log in to Lichess to get server analysis', '#a33');
      else status('Lichess refused analysis: ' + ((await r.text()) || 'HTTP ' + r.status).slice(0, 120), '#a33');
    } catch (e) {
      status('analysis request failed: ' + (e && e.message ? e.message : e), '#a33');
    }
  }

  setInterval(tick, POLL_MS);
  tick();
  status(myUsername() ? `watching for game endings (${myUsername()})` : 'set your username in the Violentmonkey menu');
})();
