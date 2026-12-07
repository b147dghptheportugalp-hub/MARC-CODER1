const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PLAYERS = 5;
const QUEUE_SECONDS = 30;
const LOBBY_SECONDS = 30;
const MATCH_SECONDS = 300;
const players = new Set();
const waiting = [];
const rooms = new Map();
let nextRoomId = 1;

const nameParts = [
  ['Amber', 'Cloud', 'Dizzy', 'Feather', 'Lucky', 'Mellow', 'Pixel', 'Sunny', 'Turbo', 'Wobbly'],
  ['Beak', 'Bird', 'Chirp', 'Feather', 'Finch', 'Flapper', 'Hopper', 'Pigeon', 'Puffin', 'Wing']
];

function randomName(usedNames) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const name = nameParts[0][Math.floor(Math.random() * nameParts[0].length)] + ' ' +
      nameParts[1][Math.floor(Math.random() * nameParts[1].length)];
    if (!usedNames.has(name)) return name;
  }
  return 'Bird ' + Math.floor(1000 + Math.random() * 9000);
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function roomPlayers(room) {
  return room.players
    .map(player => ({
      name: player.name,
      score: player.score,
      deaths: player.deaths,
      bot: Boolean(player.bot),
      me: false
    }))
    .sort((a, b) => b.score - a.score || a.deaths - b.deaths);
}

function broadcastRoom(room, message) {
  for (const player of room.humans) send(player.ws, message);
}

function sendMatchFound(room, player, message, countdown) {
  const standings = roomPlayers(room).map(entry => ({
    ...entry,
    me: entry.name === player.name
  }));
  send(player.ws, {
    type: 'matchFound',
    name: player.name,
    players: standings,
    countdown,
    message
  });
}

function broadcastLobby(room, countdown) {
  for (const player of room.humans) {
    send(player.ws, {
      type: 'lobbyUpdate',
      players: roomPlayers(room).map(entry => ({
        ...entry,
        me: entry.name === player.name
      })),
      countdown
    });
  }
}

function addBots(room) {
  const usedNames = new Set(room.players.map(player => player.name));
  while (room.players.length < MAX_PLAYERS) {
    room.players.push({
      name: randomName(usedNames),
      bot: true,
      score: 0,
      deaths: 0,
      nextDeath: 35 + Math.floor(Math.random() * 45),
      secondsUntilPoint: 2 + Math.floor(Math.random() * 4)
    });
    usedNames.add(room.players[room.players.length - 1].name);
  }
}

function removeFromWaiting(player) {
  const index = waiting.indexOf(player);
  if (index !== -1) waiting.splice(index, 1);
  if (player.queueTimer) clearInterval(player.queueTimer);
  if (player.queueTimeout) clearTimeout(player.queueTimeout);
  player.queueTimer = null;
  player.queueTimeout = null;
}

function stopRoomTimers(room) {
  if (room.lobbyTimer) clearInterval(room.lobbyTimer);
  if (room.autoStartTimer) clearTimeout(room.autoStartTimer);
  if (room.matchTimer) clearInterval(room.matchTimer);
  room.lobbyTimer = null;
  room.autoStartTimer = null;
  room.matchTimer = null;
}

function removeRoom(room) {
  stopRoomTimers(room);
  rooms.delete(room.id);
  for (const player of room.humans) {
    if (player.roomId === room.id) player.roomId = null;
  }
}

function getLobbyRemaining(room) {
  return Math.max(0, Math.ceil((room.lobbyEndsAt - Date.now()) / 1000));
}

function startMatch(room) {
  if (room.started || !rooms.has(room.id)) return;
  stopRoomTimers(room);
  addBots(room);
  room.started = true;
  room.remaining = MATCH_SECONDS;
  room.startedAt = Date.now();

  for (const player of room.humans) {
    send(player.ws, {
      type: 'matchStart',
      name: player.name,
      duration: MATCH_SECONDS,
      players: roomPlayers(room).map(entry => ({
        ...entry,
        me: entry.name === player.name
      }))
    });
  }

  room.matchTimer = setInterval(() => {
    room.remaining -= 1;
    for (const player of room.players) {
      if (!player.bot) continue;
      player.secondsUntilPoint -= 1;
      if (player.secondsUntilPoint <= 0) {
        if (Math.random() < 0.8) player.score += 1;
        player.secondsUntilPoint = 2 + Math.floor(Math.random() * 4);
      }
      player.nextDeath -= 1;
      if (player.nextDeath <= 0) {
        player.deaths += 1;
        player.nextDeath = 35 + Math.floor(Math.random() * 45);
      }
    }

    if (room.remaining <= 0) {
      room.remaining = 0;
      const results = roomPlayers(room);
      broadcastRoom(room, { type: 'matchEnd', players: results });
      removeRoom(room);
      return;
    }

    broadcastRoom(room, {
      type: 'matchState',
      remaining: room.remaining,
      players: roomPlayers(room)
    });
  }, 1000);
}

function createRoom(roomPlayersInput, soloQueueTimeout) {
  const room = {
    id: nextRoomId++,
    players: [],
    humans: [],
    started: false,
    remaining: MATCH_SECONDS,
    lobbyTimer: null,
    autoStartTimer: null,
    matchTimer: null
  };
  rooms.set(room.id, room);

  for (const player of roomPlayersInput) {
    player.roomId = room.id;
    player.score = 0;
    player.deaths = 0;
    room.players.push(player);
    room.humans.push(player);
  }

  const initialCountdown = soloQueueTimeout ? 15 : LOBBY_SECONDS;
  room.lobbyEndsAt = Date.now() + initialCountdown * 1000;
  if (soloQueueTimeout) addBots(room);
  for (const player of room.humans) {
    sendMatchFound(
      room,
      player,
      soloQueueTimeout
        ? 'No players joined in time. Bots filled the match; start when ready.'
        : 'Match found. More players can join for 30 seconds.',
      initialCountdown
    );
  }

  if (soloQueueTimeout) {
    room.autoStartTimer = setTimeout(() => startMatch(room), initialCountdown * 1000);
    room.lobbyTimer = setInterval(() => {
      if (!rooms.has(room.id) || room.started) return;
      broadcastLobby(room, getLobbyRemaining(room));
    }, 1000);
    return room;
  }

  room.lobbyTimer = setInterval(() => {
    const countdown = getLobbyRemaining(room);
    if (countdown <= 0) {
      startMatch(room);
      return;
    }
    broadcastLobby(room, countdown);
  }, 1000);
  return room;
}

function joinQueue(player) {
  if (player.roomId) {
    send(player.ws, { type: 'error', message: 'You are already in a match.' });
    return;
  }
  if (waiting.includes(player)) {
    send(player.ws, { type: 'queued', message: 'Waiting for another player...', countdown: QUEUE_SECONDS });
    return;
  }

  const openRoom = Array.from(rooms.values()).find(room =>
    !room.started && room.players.length < MAX_PLAYERS
  );
  if (openRoom) {
    removeFromWaiting(player);
    player.roomId = openRoom.id;
    player.score = 0;
    player.deaths = 0;
    openRoom.players.push(player);
    openRoom.humans.push(player);
    const countdown = getLobbyRemaining(openRoom);
    sendMatchFound(openRoom, player, 'Joined the open lobby.', countdown);
    broadcastLobby(openRoom, countdown);
    return;
  }

  while (waiting.length) {
    const other = waiting.shift();
    removeFromWaiting(other);
    if (other.ws.readyState !== WebSocket.OPEN) continue;
    createRoom([other, player], false);
    return;
  }

  waiting.push(player);
  let remaining = QUEUE_SECONDS;
  send(player.ws, { type: 'queued', message: 'Waiting for another player...', countdown: remaining });
  player.queueTimer = setInterval(() => {
    remaining -= 1;
    if (waiting.includes(player)) {
      send(player.ws, { type: 'queueUpdate', countdown: remaining });
    }
  }, 1000);
  player.queueTimeout = setTimeout(() => {
    if (!waiting.includes(player)) return;
    removeFromWaiting(player);
    createRoom([player], true);
  }, QUEUE_SECONDS * 1000);
}

function leaveQueue(player) {
  removeFromWaiting(player);
}

function leaveRoom(player) {
  if (!player.roomId) return;
  const room = rooms.get(player.roomId);
  player.roomId = null;
  if (!room) return;

  room.humans = room.humans.filter(human => human !== player);
  room.players = room.players.filter(member => member !== player);
  if (room.humans.length === 0) {
    removeRoom(room);
    return;
  }
  if (!room.started) {
    broadcastLobby(room, getLobbyRemaining(room));
  } else {
    broadcastRoom(room, {
      type: 'matchState',
      remaining: room.remaining,
      players: roomPlayers(room)
    });
  }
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
  if (message.type === 'start') {
    const room = player.roomId && rooms.get(player.roomId);
    if (room && !room.started) startMatch(room);
    return;
  }

  const room = player.roomId && rooms.get(player.roomId);
  if (!room || !room.started || message.type !== 'stats') return;
  if (!Number.isSafeInteger(message.score) || message.score < 0 ||
      !Number.isSafeInteger(message.deaths) || message.deaths < 0) {
    send(player.ws, { type: 'error', message: 'Invalid score update.' });
    return;
  }

  const elapsed = Math.floor((Date.now() - room.startedAt) / 1000);
  const scoreLimit = Math.min(10000, Math.floor(elapsed / 1.5));
  player.score = Math.max(player.score, Math.min(message.score, scoreLimit));
  player.deaths = Math.max(player.deaths, Math.min(message.deaths, 10000));
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return sendJson(res, 400, { error: 'Invalid path' });
  }

  if (pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      players: players.size,
      matches: rooms.size,
      queued: waiting.length
    });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Method not allowed' });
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
  const player = {
    ws,
    name: randomName(new Set(Array.from(players, existing => existing.name))),
    roomId: null,
    queueTimer: null,
    queueTimeout: null,
    score: 0,
    deaths: 0
  };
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
  console.log(`Flappy Bird server listening on ${HOST}:${PORT}`);
});
