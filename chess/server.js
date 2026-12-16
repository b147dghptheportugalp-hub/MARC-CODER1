const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const players = new Set();
const rooms = new Map();
let waitingPlayer = null;
let nextRoomId = 1;

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function createBoard() {
  const backRank = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
  return [
    backRank.map(type => ({ type, color: 'b' })),
    Array.from({ length: 8 }, () => ({ type: 'p', color: 'b' })),
    ...Array.from({ length: 4 }, () => Array(8).fill(null)),
    Array.from({ length: 8 }, () => ({ type: 'p', color: 'w' })),
    backRank.map(type => ({ type, color: 'w' }))
  ];
}

function leaveQueue(player) {
  if (waitingPlayer === player) waitingPlayer = null;
}

function leaveRoom(player) {
  if (!player.roomId) return;
  const room = rooms.get(player.roomId);
  player.roomId = null;
  if (!room) return;

  rooms.delete(room.id);
  for (const opponent of room.players) {
    if (opponent !== player) {
      opponent.roomId = null;
      send(opponent.ws, { type: 'opponentLeft' });
    }
  }
}

function joinQueue(player) {
  if (player.roomId) {
    send(player.ws, { type: 'error', message: 'You are already in a match.' });
    return;
  }
  if (waitingPlayer === player) {
    send(player.ws, { type: 'queued' });
    return;
  }

  if (waitingPlayer && waitingPlayer.ws.readyState === waitingPlayer.ws.OPEN) {
    const white = waitingPlayer;
    const black = player;
    waitingPlayer = null;

    const room = {
      id: nextRoomId++,
      players: [white, black],
      turn: 'w',
      board: createBoard()
    };
    rooms.set(room.id, room);
    white.roomId = room.id;
    white.color = 'w';
    black.roomId = room.id;
    black.color = 'b';
    send(white.ws, { type: 'matched', color: 'w' });
    send(black.ws, { type: 'matched', color: 'b' });
    return;
  }

  waitingPlayer = player;
  send(player.ws, { type: 'queued' });
}

function validPosition(position) {
  return position &&
    Number.isInteger(position.row) && position.row >= 0 && position.row < 8 &&
    Number.isInteger(position.col) && position.col >= 0 && position.col < 8;
}

function handleMessage(player, message) {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'queue') {
    joinQueue(player);
    return;
  }
  if (message.type === 'leave') {
    leaveQueue(player);
    leaveRoom(player);
    return;
  }

  const room = player.roomId && rooms.get(player.roomId);
  if (!room) return;

  if (message.type === 'reset') {
    room.board = createBoard();
    room.turn = 'w';
    for (const opponent of room.players) {
      if (opponent !== player) send(opponent.ws, { type: 'reset' });
    }
    return;
  }

  if (message.type !== 'move' || room.turn !== player.color ||
      !validPosition(message.from) || !validPosition(message.to)) {
    send(player.ws, { type: 'error', message: 'That move cannot be made right now.' });
    return;
  }

  const piece = room.board[message.from.row][message.from.col];
  const target = room.board[message.to.row][message.to.col];
  if (!piece || piece.color !== player.color || (target && target.color === player.color) ||
      (target && target.type === 'k')) {
    send(player.ws, { type: 'error', message: 'That move cannot be made.' });
    return;
  }

  room.board[message.to.row][message.to.col] = piece;
  room.board[message.from.row][message.from.col] = null;
  if (piece.type === 'p' && (message.to.row === 0 || message.to.row === 7)) {
    piece.type = 'q';
  }
  room.turn = room.turn === 'w' ? 'b' : 'w';

  for (const opponent of room.players) {
    if (opponent !== player) {
      send(opponent.ws, {
        type: 'move',
        from: message.from,
        to: message.to
      });
    }
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    return sendJson(res, 200, { ok: true, players: players.size, matches: rooms.size });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  let pathname;
  try {
    pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    return sendJson(res, 400, { error: 'Invalid path' });
  }
  if (pathname === '/') pathname = '/index.html';

  const file = path.resolve(__dirname, `.${pathname}`);
  const relativePath = path.relative(__dirname, file);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  fs.readFile(file, (error, data) => {
    if (error) return sendJson(res, 404, { error: 'Not found' });
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png'
    };
    res.writeHead(200, {
      'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

const webSocketServer = new WebSocketServer({ server, maxPayload: 2048 });

webSocketServer.on('connection', ws => {
  const player = { ws, color: null, roomId: null };
  players.add(player);

  ws.on('message', data => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', message: 'Invalid message.' });
      return;
    }
    handleMessage(player, message);
  });

  ws.on('close', () => {
    players.delete(player);
    leaveQueue(player);
    leaveRoom(player);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Chess server listening on ${HOST}:${PORT}`);
});
