const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const E = require('./chess-engine.js');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const RECONNECT_GRACE_MS = 60 * 1000;   // how long a dropped player can come back
const HEARTBEAT_MS = 25 * 1000;         // keeps Render's proxy from closing idle sockets

const rooms = new Map();                // roomId -> room
const sessions = new Map();             // token  -> player (only players inside a match)
const connections = new Set();
let waitingPlayer = null;
let nextRoomId = 1;

// ---------- helpers ----------
const OTHER = { w: 'b', b: 'w' };
const colorOf = idx => (idx === 0 ? 'w' : 'b');

function send(player, message) {
  const ws = player && player.ws;
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function opponentOf(room, player) {
  return room.players.w === player ? room.players.b : room.players.w;
}

function newPlayer(ws) {
  return { ws, token: null, color: null, room: null, graceTimer: null };
}

function movesForSync(room) {
  return room.moves; // [{from,to,promo?}] – replayed by the client engine
}

// ---------- queue / rooms ----------
function leaveQueue(player) {
  if (waitingPlayer === player) waitingPlayer = null;
}

function destroyRoom(room) {
  rooms.delete(room.id);
  for (const p of [room.players.w, room.players.b]) {
    if (!p) continue;
    clearTimeout(p.graceTimer);
    p.room = null; p.color = null;
    if (p.token) { sessions.delete(p.token); p.token = null; }
  }
}

function startGame(room) {
  room.pos = new E.Position();
  room.moves = [];
  room.over = false;
  room.result = null;
  room.drawOffer = null;
  room.rematch = new Set();
}

function createRoom(a, b) {
  const aWhite = Math.random() < 0.5;
  const room = { id: nextRoomId++, players: { w: aWhite ? a : b, b: aWhite ? b : a } };
  startGame(room);
  rooms.set(room.id, room);
  for (const color of ['w', 'b']) {
    const p = room.players[color];
    p.room = room; p.color = color;
    p.token = crypto.randomBytes(16).toString('hex');
    sessions.set(p.token, p);
    send(p, { type: 'matched', color, token: p.token });
  }
}

function joinQueue(player) {
  if (player.room) return send(player, { type: 'error', message: 'You are already in a match.' });
  if (waitingPlayer === player) return send(player, { type: 'queued' });
  if (waitingPlayer && waitingPlayer.ws && waitingPlayer.ws.readyState === waitingPlayer.ws.OPEN) {
    const other = waitingPlayer;
    waitingPlayer = null;
    createRoom(other, player);
    return;
  }
  waitingPlayer = player;
  send(player, { type: 'queued' });
}

function leaveRoom(player) {
  const room = player.room;
  if (!room) return;
  const opp = opponentOf(room, player);
  destroyRoom(room);
  if (opp) send(opp, { type: 'opponentLeft' });
}

function finishGame(room, reason, winner) {
  room.over = true;
  room.result = { reason, winner };
  room.drawOffer = null;
  for (const p of [room.players.w, room.players.b]) send(p, { type: 'gameOver', reason, winner });
}

// ---------- message handling ----------
function handleMessage(player, message) {
  if (!message || typeof message.type !== 'string') return;
  const room = player.room;

  switch (message.type) {
    case 'queue': return joinQueue(player);
    case 'leave': leaveQueue(player); return leaveRoom(player);
    case 'ping': return send(player, { type: 'pong' });
  }
  if (!room) return;

  switch (message.type) {
    case 'move': {
      const { from, to, promo } = message;
      const valid = Number.isInteger(from) && from >= 0 && from < 64 && Number.isInteger(to) && to >= 0 && to < 64;
      const myTurn = colorOf(room.pos.turn) === player.color;
      const m = valid && !room.over && myTurn ? room.pos.parseMove(from, to, promo) : 0;
      if (!m) {
        // Reject, and resync the sender so client and server can never drift apart.
        send(player, { type: 'error', message: 'That move is not allowed.' });
        send(player, { type: 'sync', moves: movesForSync(room) });
        return;
      }
      const info = E.moveInfo(m);
      room.pos.make(m);
      room.moves.push(info);
      room.drawOffer = null;
      send(opponentOf(room, player), { type: 'move', ...info });
      const st = room.pos.status();
      if (st.over) finishGame(room, st.reason, st.winner);
      return;
    }
    case 'resync':
      return send(player, { type: 'sync', moves: movesForSync(room) });
    case 'resign':
      if (!room.over) finishGame(room, 'resignation', OTHER[player.color]);
      return;
    case 'offerDraw': {
      if (room.over) return;
      if (room.drawOffer === OTHER[player.color]) return finishGame(room, 'agreement', null);
      room.drawOffer = player.color;
      return send(opponentOf(room, player), { type: 'drawOffered' });
    }
    case 'acceptDraw':
      if (!room.over && room.drawOffer === OTHER[player.color]) finishGame(room, 'agreement', null);
      return;
    case 'declineDraw':
      if (room.drawOffer === OTHER[player.color]) {
        room.drawOffer = null;
        send(opponentOf(room, player), { type: 'drawDeclined' });
      }
      return;
    case 'rematch': {
      if (!room.over) return;
      room.rematch.add(player.color);
      if (room.rematch.size < 2) return send(opponentOf(room, player), { type: 'rematchOffered' });
      // both agreed: swap colours and start over in the same room
      const { w, b } = room.players;
      room.players = { w: b, b: w };
      startGame(room);
      for (const color of ['w', 'b']) {
        const p = room.players[color];
        p.color = color;
        send(p, { type: 'newGame', color });
      }
      return;
    }
  }
}

// ---------- connection lifecycle ----------
function handleDisconnect(player) {
  leaveQueue(player);
  const room = player.room;
  if (!room) return;
  player.ws = null;
  const opp = opponentOf(room, player);
  if (room.over) {
    // nothing left to protect – free the room once both sides are gone
    if (!opp || !opp.ws) destroyRoom(room);
    else send(opp, { type: 'opponentLeft' });
    return;
  }
  send(opp, { type: 'opponentDisconnected', graceSeconds: RECONNECT_GRACE_MS / 1000 });
  player.graceTimer = setTimeout(() => {
    if (player.room === room && !player.ws) {
      destroyRoom(room);
      send(opp, { type: 'opponentLeft' });
    }
  }, RECONNECT_GRACE_MS);
}

function sendResumed(player) {
  const room = player.room;
  send(player, { type: 'resumed', color: player.color, moves: movesForSync(room) });
  if (room.over) send(player, { type: 'gameOver', ...room.result });
  else if (room.drawOffer === OTHER[player.color]) send(player, { type: 'drawOffered' });
}

// ---------- HTTP (static files are whitelisted) ----------
const STATIC = {
  '/index.html': 'text/html; charset=utf-8',
  '/thework.css': 'text/css; charset=utf-8',
  '/chess-engine.js': 'text/javascript; charset=utf-8',
  '/chess-ai.js': 'text/javascript; charset=utf-8',
  '/chess-worker.js': 'text/javascript; charset=utf-8'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch { return sendJson(res, 400, { error: 'Invalid path' }); }

  if (pathname === '/health') {
    return sendJson(res, 200, { ok: true, players: connections.size, matches: rooms.size, waiting: !!waitingPlayer });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (pathname === '/') pathname = '/index.html';

  const type = STATIC[pathname];
  if (!type) return sendJson(res, 404, { error: 'Not found' });
  fs.readFile(path.join(__dirname, pathname), (error, data) => {
    if (error) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });

wss.on('connection', ws => {
  let player = newPlayer(ws);
  let windowStart = Date.now(), count = 0;
  ws.isAlive = true;
  connections.add(ws);
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', data => {
    ws.isAlive = true;
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; count = 0; }
    if (++count > 25) return; // flood protection

    let message;
    try { message = JSON.parse(data.toString()); }
    catch { return send(player, { type: 'error', message: 'Invalid message.' }); }

    if (message && message.type === 'resume') {
      const old = typeof message.token === 'string' ? sessions.get(message.token) : null;
      if (!old || !old.room) return send(player, { type: 'error', code: 'noSession', message: 'That game is no longer available.' });
      if (old.ws && old.ws !== ws) { const stale = old.ws; old.ws = null; try { stale.terminate(); } catch {} }
      clearTimeout(old.graceTimer);
      old.ws = ws;
      player = old;
      sendResumed(old);
      send(opponentOf(old.room, old), { type: 'opponentReconnected' });
      return;
    }
    handleMessage(player, message);
  });

  ws.on('close', () => {
    connections.delete(ws);
    if (player.ws === ws) handleDisconnect(player);
  });
  ws.on('error', () => {});
});

// Drop dead connections and keep live ones warm through Render's proxy.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS).unref();

server.listen(PORT, HOST, () => console.log(`Chess server listening on ${HOST}:${PORT}`));
