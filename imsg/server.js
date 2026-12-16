'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3003);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS || 100);
const MAX_HISTORY = 100;
const MAX_PAYLOAD = 256 * 1024;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const defaultChannels = [
  { id: 'general-chat', name: 'general-chat', ownerId: null },
  { id: 'coding-help', name: 'coding-help', ownerId: null },
  { id: 'voice-calls', name: 'voice-calls', ownerId: null }
];

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : fallback;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not read ${path.basename(file)}:`, error.message);
    return fallback;
  }
}
function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
}
function safeSave(file, value) {
  try { writeJsonAtomic(file, value); }
  catch (error) { console.error(`Could not save ${path.basename(file)}:`, error.message); }
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function validName(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 24);
}
function publicUser(client) { return { id: client.id, name: client.name }; }

const accounts = readJson(ACCOUNTS_FILE, {});
const privateGroups = Array.isArray(readJson(GROUPS_FILE, [])) ? readJson(GROUPS_FILE, []) : [];
const channels = [...defaultChannels];
const history = new Map(defaultChannels.map(channel => [channel.id, []]));
for (const group of privateGroups) {
  if (!group || typeof group.id !== 'string' || !Array.isArray(group.members)) continue;
  channels.push({ id: group.id, name: String(group.name || 'Private group'), ownerId: group.ownerId, members: group.members, private: true });
  history.set(group.id, []);
}
const clients = new Map();

function saveAccounts() { safeSave(ACCOUNTS_FILE, accounts); }
function saveGroups() { safeSave(GROUPS_FILE, privateGroups); }
function accountFriends(accountId) { return Array.isArray(accounts[accountId]?.friends) ? accounts[accountId].friends : []; }
function isOnline(accountId) { return [...clients.values()].some(client => client.account === accountId); }
function friendStatusList(accountId) {
  return accountFriends(accountId).map(friendId => ({
    id: friendId,
    username: accounts[friendId]?.username || friendId,
    online: isOnline(friendId),
    status: isOnline(friendId) ? 'online' : 'offline'
  }));
}
function channelList(client) {
  return channels.filter(channel => !channel.private || channel.members.includes(client.account))
    .map(channel => ({ id: channel.id, name: channel.name, private: !!channel.private }));
}
function getChannel(id) { return channels.find(channel => channel.id === id) || channels[0]; }
function canAccessChannel(client, channel) { return !!channel && (!channel.private || channel.members.includes(client.account)); }
function channelClients(channelId) { return [...clients.values()].filter(client => client.account && client.channel === channelId); }
function send(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > 512 * 1024) { ws.close(1013, 'Client is too slow'); return false; }
  ws.send(JSON.stringify(message));
  return true;
}
function broadcast(channelId, message) { for (const client of channelClients(channelId)) send(client.ws, message); }
function authMessage(client) {
  return {
    type: 'authenticated', id: client.id, user: { username: client.name },
    channels: channelList(client), friends: friendStatusList(client.account),
    channel: client.channel, messages: history.get(client.channel) || [],
    users: channelClients(client.channel).map(publicUser)
  };
}
function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (_) { return json(res, 400, { error: 'Bad request' }); }

  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
  if (pathname === '/health' || pathname === '/healthz' || pathname === '/api/status') {
    return json(res, 200, { ok: true, clients: clients.size, channels: channels.length, uptime: Math.floor(process.uptime()) });
  }
  if (pathname === '/api/rtc-config') {
    const fallbackIceServers = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }
    ];
    // Optional: fetch short-lived credentials from a TURN provider server-side.
    // This keeps the provider API key out of the browser and out of client source code.
    if (process.env.TURN_CREDENTIALS_URL) {
      (async () => {
        try {
          const response = await fetch(process.env.TURN_CREDENTIALS_URL, { signal: AbortSignal.timeout(7000) });
          if (!response.ok) throw new Error(`TURN provider returned HTTP ${response.status}`);
          const supplied = await response.json();
          if (!Array.isArray(supplied)) throw new Error('TURN provider response was not an ICE server array');
          const iceServers = supplied.filter(item => item && (typeof item.urls === 'string' || Array.isArray(item.urls))).slice(0, 20);
          const turnConfigured = iceServers.some(item => (Array.isArray(item.urls) ? item.urls : [item.urls]).some(url => /^turns?:/i.test(String(url))));
          json(res, 200, { iceServers: iceServers.length ? iceServers : fallbackIceServers, turnConfigured });
        } catch (error) {
          console.warn('Could not fetch TURN credentials:', error.message);
          json(res, 200, { iceServers: fallbackIceServers, turnConfigured: false, turnError: 'TURN credentials unavailable' });
        }
      })();
      return;
    }
    const urls = String(process.env.TURN_URLS || '').split(',').map(value => value.trim()).filter(Boolean);
    const iceServers = [...fallbackIceServers];
    if (urls.length && process.env.TURN_SECRET) {
      // Coturn REST-style short-lived credentials; the shared secret never reaches the browser.
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const username = `${expiry}:${process.env.TURN_USER || 'disapp'}`;
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      iceServers.push({ urls, username, credential });
    } else if (urls.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      // Static provider credentials are supported when the provider does not offer REST credentials.
      iceServers.push({ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    }
    return json(res, 200, { iceServers, turnConfigured: iceServers.length > 1 });
  }
  if (pathname !== '/' && pathname !== '/index.html') return json(res, 404, { error: 'Not found' });
  const html = path.join(__dirname, 'index.html');
  fs.readFile(html, (error, data) => {
    if (error) return json(res, 500, { error: 'Application file is missing' });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(self)'
    });
    if (req.method === 'HEAD') return res.end();
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

function signalPeer(client, message) {
  const targetId = String(message.targetId || '');
  const target = clients.get(targetId);
  if (!target || !target.account || target.id === client.id) return;
  if (message.type === 'rtcDescription') {
    const description = message.description;
    if (!description || !['offer', 'answer'].includes(description.type) || typeof description.sdp !== 'string' || description.sdp.length > 200000) return;
    if (description.type === 'offer') {
      client.callPeers.add(target.id);
      target.callPeers.add(client.id);
    } else if (!client.callPeers.has(target.id)) return;
    send(target.ws, { type: 'rtcDescription', fromId: client.id, fromName: client.name, description, video: !!message.video });
    return;
  }
  if (message.type === 'iceCandidate') {
    if (!client.callPeers.has(target.id)) return;
    if (message.candidate && JSON.stringify(message.candidate).length > 12000) return;
    send(target.ws, { type: 'iceCandidate', fromId: client.id, candidate: message.candidate || null });
    return;
  }
  if (message.type === 'callReject' || message.type === 'callEnd') {
    if (!client.callPeers.has(target.id)) return;
    client.callPeers.delete(target.id);
    target.callPeers.delete(client.id);
    send(target.ws, { type: message.type, fromId: client.id, fromName: client.name });
  }
}

function authClient(client, message) {
  if (client.account) return send(client.ws, { type: 'authError', message: 'You are already signed in.' });
  const username = validName(message.username);
  const password = String(message.password || '');
  if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(username) || password.length < 6 || password.length > 256) {
    return send(client.ws, { type: 'authError', message: 'Use a username of 3–24 letters/numbers and a password of at least 6 characters.' });
  }
  const accountId = username.toLowerCase();
  const existing = accounts[accountId];
  if (message.mode === 'restore') {
    const recovery = message.recovery;
    if (existing) {
      return send(client.ws, { type: 'authError', code: 'ACCOUNT_EXISTS', message: 'That account is already on the server. Log in instead.' });
    }
    if (!recovery || recovery.version !== 1 ||
        typeof recovery.username !== 'string' || recovery.username.toLowerCase() !== accountId ||
        !Array.isArray(recovery.friends) || recovery.friends.length > 200) {
      return send(client.ws, { type: 'authError', message: 'This device does not have a valid recovery copy for that account.' });
    }
    const recoveredFriends = [...new Set(recovery.friends
      .map(validName)
      .map(friendId => friendId.toLowerCase())
      .filter(friendId => friendId && friendId !== accountId && accounts[friendId]))];
    accounts[accountId] = { username, friends: recoveredFriends, ...hashPassword(password) };
    for (const friendId of recoveredFriends) {
      const friends = accountFriends(friendId);
      if (!friends.includes(accountId)) friends.push(accountId);
      accounts[friendId].friends = friends;
    }
    saveAccounts();
  } else if (message.mode === 'create') {
    if (existing) return send(client.ws, { type: 'authError', message: 'That username is already taken.' });
    accounts[accountId] = { username, friends: [], ...hashPassword(password) };
    saveAccounts();
  } else {
    if (!existing) {
      return send(client.ws, { type: 'authError', code: 'ACCOUNT_NOT_FOUND', message: 'That account is not currently on the server.' });
    }
    if (typeof existing.salt !== 'string' || typeof existing.hash !== 'string') {
      return send(client.ws, { type: 'authError', message: 'Username or password is incorrect.' });
    }
    const attempt = hashPassword(password, existing.salt).hash;
    const savedHash = Buffer.from(existing.hash, 'hex');
    const attemptHash = Buffer.from(attempt, 'hex');
    if (savedHash.length !== attemptHash.length || !crypto.timingSafeEqual(attemptHash, savedHash)) {
      return send(client.ws, { type: 'authError', message: 'Username or password is incorrect.' });
    }
  }
  client.name = accounts[accountId].username;
  client.account = accountId;
  if (!Array.isArray(accounts[accountId].friends)) { accounts[accountId].friends = []; saveAccounts(); }
  send(client.ws, authMessage(client));
  broadcast(client.channel, { type: 'userJoined', user: publicUser(client) });
  for (const other of clients.values()) {
    if (other.account && other.account !== accountId && accountFriends(other.account).includes(accountId)) {
      send(other.ws, { type: 'friendsUpdated', friends: friendStatusList(other.account) });
    }
  }
}

wss.on('connection', (ws, request) => {
  if (clients.size >= MAX_CLIENTS) return ws.close(1013, 'Server is full');
  const client = {
    id: crypto.randomUUID(), ws, name: '', account: null,
    channel: defaultChannels[0].id, callPeers: new Set(), messageTimes: [],
    authAttempts: 0, authBlockedUntil: 0, alive: true
  };
  clients.set(client.id, client);
  ws.on('pong', () => { client.alive = true; });
  send(ws, { type: 'hello' });

  ws.on('message', raw => {
    const now = Date.now();
    client.messageTimes = client.messageTimes.filter(time => now - time < 10000);
    if (client.messageTimes.length >= 100) return ws.close(1008, 'Too many messages');
    client.messageTimes.push(now);
    let message;
    try { message = JSON.parse(raw.toString()); }
    catch (_) { return send(ws, { type: 'error', message: 'Invalid message format.' }); }
    if (!message || typeof message.type !== 'string') return;

    try {
      if (message.type === 'auth') {
        if (Date.now() < client.authBlockedUntil) return send(ws, { type: 'authError', message: 'Too many attempts. Please wait a moment.' });
        if (++client.authAttempts > 10) { client.authBlockedUntil = Date.now() + 30000; client.authAttempts = 0; return send(ws, { type: 'authError', message: 'Too many attempts. Please wait 30 seconds.' }); }
        return authClient(client, message);
      }
      if (!client.account) return send(ws, { type: 'authError', message: 'Please log in first.' });

      if (message.type === 'switchChannel') {
        const requested = getChannel(String(message.channel || ''));
        if (requested.id !== message.channel || !canAccessChannel(client, requested)) return send(ws, { type: 'error', message: 'That channel is unavailable or private.' });
        const previous = client.channel;
        if (previous === requested.id) return;
        client.channel = requested.id;
        send(ws, { type: 'channelJoined', channel: client.channel, messages: history.get(client.channel) || [], users: channelClients(client.channel).map(publicUser) });
        broadcast(previous, { type: 'userLeft', id: client.id });
        broadcast(client.channel, { type: 'userJoined', user: publicUser(client) });
        return;
      }

      if (message.type === 'addFriend') {
        const friendId = validName(message.username).toLowerCase();
        if (!friendId || !accounts[friendId] || friendId === client.account) return send(ws, { type: 'error', message: 'Enter an existing username other than your own.' });
        const ownFriends = accountFriends(client.account);
        const theirFriends = accountFriends(friendId);
        if (!ownFriends.includes(friendId)) ownFriends.push(friendId);
        if (!theirFriends.includes(client.account)) theirFriends.push(client.account);
        accounts[client.account].friends = ownFriends;
        accounts[friendId].friends = theirFriends;
        saveAccounts();
        send(ws, { type: 'friendsUpdated', friends: friendStatusList(client.account) });
        for (const friendClient of clients.values()) if (friendClient.account === friendId) send(friendClient.ws, { type: 'friendsUpdated', friends: friendStatusList(friendId) });
        return;
      }

      if (message.type === 'createPrivateGroup') {
        const name = String(message.name || '').trim().replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, ' ').slice(0, 30);
        const requestedMembers = Array.isArray(message.members) ? message.members : [];
        const memberIds = [...new Set([client.account, ...requestedMembers.map(validName).map(value => value.toLowerCase())])];
        if (!name || memberIds.length < 2 || memberIds.length > 12) return send(ws, { type: 'error', message: 'Choose a name and at least one friend (up to 11).'});
        if (memberIds.some(id => !accounts[id] || (id !== client.account && !accountFriends(client.account).includes(id)))) return send(ws, { type: 'error', message: 'Private groups can only include your friends.' });
        const id = `private-${crypto.randomBytes(6).toString('hex')}`;
        const group = { id, name, ownerId: client.account, members: memberIds };
        privateGroups.push(group);
        channels.push({ ...group, private: true });
        history.set(id, []);
        saveGroups();
        for (const memberClient of clients.values()) if (memberIds.includes(memberClient.account)) send(memberClient.ws, { type: 'channelsUpdated', channels: channelList(memberClient) });
        const previous = client.channel;
        client.channel = id;
        send(ws, { type: 'channelJoined', channel: id, messages: [], users: channelClients(id).map(publicUser) });
        broadcast(previous, { type: 'userLeft', id: client.id });
        broadcast(id, { type: 'userJoined', user: publicUser(client) });
        return;
      }

      if (message.type === 'createChannel') {
        const name = String(message.name || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
        if (!name || channels.some(channel => channel.id === name)) return send(ws, { type: 'error', message: 'Choose a new channel name.' });
        channels.push({ id: name, name, ownerId: client.account });
        history.set(name, []);
        for (const connected of clients.values()) if (connected.account) send(connected.ws, { type: 'channelsUpdated', channels: channelList(connected) });
        return;
      }

      if (message.type === 'sendMessage') {
        if (!canAccessChannel(client, getChannel(client.channel))) return send(ws, { type: 'error', message: 'You are not a member of this private group.' });
        const text = String(message.text || '').trim().slice(0, 2000);
        if (!text) return;
        const messages = history.get(client.channel) || [];
        const item = { id: `m${Date.now()}-${client.id}`, userId: client.id, name: client.name, text, timestamp: new Date().toISOString() };
        messages.push(item);
        if (messages.length > MAX_HISTORY) messages.shift();
        history.set(client.channel, messages);
        broadcast(client.channel, { type: 'message', message: item });
        return;
      }

      if (['rtcDescription', 'iceCandidate', 'callEnd', 'callReject'].includes(message.type)) {
        signalPeer(client, message);
        return;
      }
    } catch (error) {
      console.error('Message handling error:', error);
      send(ws, { type: 'error', message: 'The server could not process that request.' });
    }
  });

  ws.on('close', () => {
    clients.delete(client.id);
    for (const peerId of client.callPeers) {
      const peer = clients.get(peerId);
      if (peer) {
        peer.callPeers.delete(client.id);
        send(peer.ws, { type: 'callEnd', fromId: client.id, fromName: client.name || 'A user' });
      }
    }
    if (client.account) {
      broadcast(client.channel, { type: 'userLeft', id: client.id });
      for (const other of clients.values()) {
        if (other.account && accountFriends(other.account).includes(client.account)) {
          send(other.ws, { type: 'friendsUpdated', friends: friendStatusList(other.account) });
        }
      }
    }
  });
  ws.on('error', error => console.warn('WebSocket error:', error.message));
});

// Render recommends periodic WebSocket pings so dead mobile connections are detected.
const heartbeat = setInterval(() => {
  for (const client of clients.values()) {
    if (!client.alive) { client.ws.terminate(); continue; }
    client.alive = false;
    if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
  }
}, 25000);

function shutdown(signal) {
  console.log(`${signal} received; closing connections…`);
  clearInterval(heartbeat);
  for (const client of clients.values()) {
    send(client.ws, { type: 'serverRestart', message: 'The server is restarting. Reconnect in a moment.' });
    client.ws.close(1012, 'Server restarting');
  }
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 25000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log(`DisApp server listening on ${HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
  console.log(`TURN server: ${process.env.TURN_URLS && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL ? 'configured' : 'not configured (STUN only)'}`);
});
