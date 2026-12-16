const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const WORLD_W = 4000;
const WORLD_H = 4000;
const MAP_ROTATE_MS = 150000;
const MAX_PLAYERS = 50;
const MAX_TURRETS_PER_PLAYER = 16;
const players = new Map();
const builds = new Map();
const teams = new Map();
const MAX_TEAM_MEMBERS = 20;
const STATIONARY_TIMEOUT_MS = Math.max(30000, Number(process.env.PALMON_STATIONARY_TIMEOUT_MS) || 180000);
const MOVEMENT_EPSILON = 0.5;
const MAX_UPGRADE_LEVEL = 5;
const UPGRADE_KEYS = ['health', 'speed', 'tame', 'damage', 'armor', 'armyCap', 'gather', 'fireRate', 'dashCd', 'tameRange', 'turretDmg', 'regen'];
const BASE_PLAYER_SPEED = 245;
const MAX_SPEED_POTION_MULTIPLIER = 1.8;
const DASH_MULTIPLIER = 2.8;
const SERVER_DASH_DURATION_MS = 220;
const SERVER_MIN_DASH_COOLDOWN_MS = 450; // 1.8s cooldown with the maximum 5 dash upgrades.
const MOVEMENT_ALLOWANCE_MULTIPLIER = 1.12;
let nextId = 1;
let nextBuildId = 1;
let nextTeamId = 1;
let enemyAuthorityId = null;
let mapSeed = Date.now();
const gone = new Set();
let goneSeed = 0;
let latestEnemyState = { mapSeed, ready: false, soldiers: [], bots: [] };
let lastMapResetAt = Date.now();

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function publicPlayer(player) {
  return {
    id: player.id,
    name: player.name,
    x: player.x,
    y: player.y,
    angle: player.angle,
    color: player.color,
    teamId: player.teamId || null,
    teamName: player.teamName || null,
    command: player.command || 'FOLLOW',
    soldiers: player.soldiers || []
  };
}

function cleanTeamName(value) {
  return String(value || '')
    .replace(/[<>\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function hasSameTeam(a, b) {
  const teamA = a && a.teamId != null ? String(a.teamId).trim() : '';
  const teamB = b && b.teamId != null ? String(b.teamId).trim() : '';
  return !!teamA && !!teamB && teamA === teamB;
}

function canDamagePlayer(attacker, target) {
  return !!attacker && !!target && attacker.id !== target.id && !hasSameTeam(attacker, target);
}

function cleanUpgradeLevels(raw) {
  const cleaned = {};
  for (const key of UPGRADE_KEYS) {
    const value = Number(raw && raw[key]);
    cleaned[key] = Number.isFinite(value) ? Math.max(0, Math.min(MAX_UPGRADE_LEVEL, Math.floor(value))) : 0;
  }
  return cleaned;
}

function spendDamageBudget(player, channel, amount, maxPerSecond) {
  const now = Date.now();
  if (!player.damageBudgets) player.damageBudgets = {};
  let budget = player.damageBudgets[channel];
  if (!budget || now - budget.startedAt >= 1000) {
    budget = { startedAt: now, used: 0 };
    player.damageBudgets[channel] = budget;
  }
  if (budget.used + amount > maxPerSecond) return false;
  budget.used += amount;
  return true;
}

function registerSpeedStrike(player, now) {
  player.speedStrikes = (player.speedStrikes || []).filter(at => now - at < 10000);
  player.speedStrikes.push(now);
  return player.speedStrikes.length >= 6;
}

function publicTeam(team) {
  return {
    id: team.id,
    name: team.name,
    memberCount: team.members.size,
    maxMembers: MAX_TEAM_MEMBERS,
    joinable: team.members.size < MAX_TEAM_MEMBERS
  };
}

function teamList() {
  return [...teams.values()]
    .map(publicTeam)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function sendTeamList(ws, player = null) {
  const ownTeam = player && player.teamId ? teams.get(player.teamId) : null;
  send(ws, {
    type: 'teamList',
    teams: teamList(),
    ownTeam: ownTeam ? publicTeam(ownTeam) : null
  });
}

function broadcastTeamList() {
  broadcast({ type: 'teamList', teams: teamList() });
}

function removePlayerFromTeam(player) {
  if (!player.teamId) return false;
  const oldTeam = teams.get(player.teamId);
  if (oldTeam) {
    oldTeam.members.delete(player.id);
    if (oldTeam.members.size === 0) teams.delete(oldTeam.id);
  }
  player.teamId = null;
  player.teamName = null;
  return true;
}

function updatePlayerTeam(player) {
  const team = player.teamId ? teams.get(player.teamId) : null;
  if (!team) {
    player.teamId = null;
    player.teamName = null;
  } else {
    player.teamName = team.name;
  }
  const packet = {
    type: 'teamUpdated',
    team: team ? publicTeam(team) : null,
    teams: teamList(),
    player: publicPlayer(player)
  };
  send(player.ws, packet);
  broadcast({ type: 'playerUpdated', player: publicPlayer(player) });
  broadcastTeamList();
}

function broadcast(message, exceptId = null) {
  for (const player of players.values()) {
    if (player.id !== exceptId) send(player.ws, message);
  }
}

function snapshot() {
  return [...players.values()].map(publicPlayer);
}

function cleanEnemyState(raw) {
  const stateSeed = Number(raw && raw.mapSeed);
  const soldiers = (Array.isArray(raw && raw.soldiers) ? raw.soldiers : []).slice(0, 180)
    .map(s => ({
      id: String(s && s.id != null ? s.id : '' ).slice(0, 80),
      type: String(s && s.type || 'Recruit').slice(0, 40),
      x: Number(s && s.x), y: Number(s && s.y),
      hp: Number(s && s.hp), maxHp: Number(s && s.maxHp),
      state: ['wild', 'hostile', 'tamed'].includes(s && s.state) ? s.state : 'wild',
      ownerId: s && s.ownerId != null ? String(s.ownerId).slice(0, 80) : null,
      angle: Number(s && s.angle) || 0
    }))
    .filter(s => s.id && Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.hp) && s.hp > 0 && Number.isFinite(s.maxHp))
    .map(s => ({ ...s, x: Math.max(0, Math.min(WORLD_W, s.x)), y: Math.max(0, Math.min(WORLD_H, s.y)), hp: Math.max(0, Math.min(100000, s.hp)), maxHp: Math.max(1, Math.min(100000, s.maxHp)) }));
  const bots = (Array.isArray(raw && raw.bots) ? raw.bots : []).slice(0, 12)
    .map(b => ({
      id: String(b && b.id != null ? b.id : '').slice(0, 80),
      x: Number(b && b.x), y: Number(b && b.y),
      hp: Number(b && b.hp), maxHp: Number(b && b.maxHp),
      angle: Number(b && b.angle) || 0,
      radius: Math.max(8, Math.min(50, Number(b && b.radius) || 20)),
      weaponName: String(b && b.weaponName || 'Rifle').slice(0, 40)
    }))
    .filter(b => b.id && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.hp) && b.hp > 0 && Number.isFinite(b.maxHp))
    .map(b => ({ ...b, x: Math.max(0, Math.min(WORLD_W, b.x)), y: Math.max(0, Math.min(WORLD_H, b.y)), hp: Math.max(0, Math.min(100000, b.hp)), maxHp: Math.max(1, Math.min(100000, b.maxHp)) }));
  let wildCount = 0;
  const seen = new Set();
  const limited = soldiers.filter(x => !seen.has(x.id) && seen.add(x.id) && (x.state === 'tamed' || ++wildCount <= 30));
  return { mapSeed: Number.isFinite(stateSeed) ? Math.floor(stateSeed) : mapSeed, ready: true, soldiers: limited, bots: bots.slice(0, 3) };
}

function publishEnemyAuthority() {
  broadcast({ type: 'enemyAuthority', authorityId: enemyAuthorityId, enemyState: latestEnemyState, mapSeed });
}

function publicBuild(build, viewer = null) {
  const ownedByYou = !!(viewer && build.ownerKey && viewer.ownerKey && build.ownerKey === viewer.ownerKey);
  return {
    id: build.id,
    ownerId: build.ownerId,
    x: build.x,
    y: build.y,
    hp: build.hp,
    maxHp: build.maxHp,
    kind: build.kind,
    radius: build.radius,
    ownerTeamId: build.ownerTeamId || null,
    ownedByYou,
    clientBuildId: ownedByYou ? (build.clientBuildId ?? null) : null
  };
}

function buildSnapshot(viewer = null) {
  return [...builds.values()].map(build => publicBuild(build, viewer));
}

function broadcastBuildUpdate(type, build) {
  for (const viewer of players.values()) {
    send(viewer.ws, { type, build: publicBuild(build, viewer) });
  }
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') return json(res, 200, { ok: true, players: players.size, builds: builds.size, stationaryTimeoutMs: STATIONARY_TIMEOUT_MS, mapSeed, mapRotateMs: MAP_ROTATE_MS, buildingPersistence: 'map-rotation-only', chat: true, voiceSignaling: true, pvp: true, sharedEnemies: true, antiCheat: true, maxUpgradeLevel: MAX_UPGRADE_LEVEL, serverMovementChecks: true, damageRateLimits: true });
  if (req.url === '/api/status') return json(res, 200, { ok: true, players: players.size, builds: builds.size, stationaryTimeoutMs: STATIONARY_TIMEOUT_MS, mapSeed, mapRotateMs: MAP_ROTATE_MS, buildingPersistence: 'map-rotation-only', chat: true, voiceSignaling: true, pvp: true, sharedEnemies: true, antiCheat: true, maxUpgradeLevel: MAX_UPGRADE_LEVEL, serverMovementChecks: true, damageRateLimits: true });

  const pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = path.resolve(__dirname, `.${requested}`);
  if (!file.startsWith(path.resolve(__dirname))) return json(res, 403, { error: 'Forbidden' });

  fs.readFile(file, (error, data) => {
    if (error) return json(res, 404, { error: 'Not found' });
    const contentType = path.extname(file).toLowerCase() === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  if (players.size >= MAX_PLAYERS) return ws.close(1013, 'Server full');

  const player = {
    id: `p${nextId++}`,
    ws,
    name: 'Palmon Player',
    x: WORLD_W / 2,
    y: WORLD_H / 2,
    angle: 0,
    color: `hsl(${Math.floor(Math.random() * 360)} 75% 55%)`,
    teamId: null,
    teamName: null,
    ownerKey: '',
    command: 'FOLLOW',
    soldiers: [],
    lastMovedAt: Date.now(),
    lastStateAt: Date.now(),
    afkKicked: false,
    lastChatAt: 0,
    hasStarted: false,
    upgradeLevels: cleanUpgradeLevels(null),
    lastDashAt: 0,
    dashUntil: 0,
    lastDashSignal: false,
    speedStrikes: [],
    damageBudgets: {},
    lastBuildAt: 0
  };
  players.set(player.id, player);
  if (!enemyAuthorityId) enemyAuthorityId = player.id;
  send(ws, { type: 'welcome', id: player.id, players: snapshot(), builds: [], teams: teamList(), mapSeed, mapRotateMs: MAP_ROTATE_MS, enemyAuthorityId, enemyState: latestEnemyState, gone: goneSeed === mapSeed ? [...gone] : [] });
  publishEnemyAuthority();
  broadcast({ type: 'playerJoined', player: publicPlayer(player) }, player.id);

  ws.on('message', raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'join') {
        player.name = String(message.name || 'Palmon Player').trim().slice(0, 20) || 'Palmon Player';
        player.ownerKey = String(message.ownerKey || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || `session-${player.id}`;
        send(ws, { type: 'snapshot', players: snapshot(), builds: buildSnapshot(player), teams: teamList(), mapSeed, mapRotateMs: MAP_ROTATE_MS, enemyAuthorityId, enemyState: latestEnemyState, gone: goneSeed === mapSeed ? [...gone] : [] });
        broadcast({ type: 'playerUpdated', player: publicPlayer(player) });
      }
      if (message.type === 'upgradeSync') {
        player.upgradeLevels = cleanUpgradeLevels(message.upgrades);
        send(ws, { type: 'upgradeLevels', upgrades: player.upgradeLevels, maxLevel: MAX_UPGRADE_LEVEL });
        return;
      }

      if (message.type === 'getTeams') {
        sendTeamList(ws, player);
        return;
      }

      if (message.type === 'enemyState') {
        if (player.id !== enemyAuthorityId) return;
        const cleaned = cleanEnemyState(message.state || message);
        if (cleaned.mapSeed !== mapSeed) return;
        latestEnemyState = cleaned;
        broadcast({ type: 'enemyState', enemyState: latestEnemyState, authorityId: enemyAuthorityId }, player.id);
        return;
      }

      if (message.type === 'enemyTame') {
        const enemyId = String(message.enemyId || '').slice(0, 80);
        const target = latestEnemyState.soldiers.find(enemy => enemy.id === enemyId && enemy.state === 'wild');
        if (!target || !enemyAuthorityId || enemyAuthorityId === player.id) return;
        const dx = target.x - player.x, dy = target.y - player.y;
        if ((dx * dx) + (dy * dy) > 300 * 300) return;
        const authority = players.get(enemyAuthorityId);
        if (authority) send(authority.ws, {
          type: 'applyEnemyTame', enemyId, tamerId: player.id,
          tameChance: Math.max(1, Math.min(95, Number(message.tameChance) || 1))
        });
        return;
      }

      if (message.type === 'enemyTameResult') {
        if (player.id !== enemyAuthorityId) return;
        const tamer = players.get(String(message.tamerId || ''));
        if (tamer) send(tamer.ws, {
          type: 'enemyTameResult', enemyId: String(message.enemyId || ''),
          success: message.success === true,
          x: Math.max(0, Math.min(WORLD_W, Number(message.x) || 0)),
          y: Math.max(0, Math.min(WORLD_H, Number(message.y) || 0))
        });
        return;
      }

      if (message.type === 'enemyDamage') {
        const enemyId = String(message.enemyId || '').slice(0, 80);
        const damage = Math.min(300, Number(message.damage)); // clamp strong hits instead of dropping them
        if (!enemyId || !Number.isFinite(damage) || damage <= 0 || !enemyAuthorityId || enemyAuthorityId === player.id) return;
        const target = [...latestEnemyState.soldiers, ...latestEnemyState.bots].find(enemy => enemy.id === enemyId);
        if (!target) return;
        const dx = target.x - player.x, dy = target.y - player.y;
        if ((dx * dx) + (dy * dy) > 1900 * 1900) return;
        if (!spendDamageBudget(player, 'enemy', damage, 2200)) return;
        const authority = players.get(enemyAuthorityId);
        if (authority) send(authority.ws, { type: 'applyEnemyDamage', enemyId, damage: Math.min(300, damage), state: ['wild', 'hostile', 'tamed'].includes(message.state) ? message.state : null, attackerId: player.id, attackerName: player.name });
        return;
      }

      if (message.type === 'enemyKilled') {
        if (player.id !== enemyAuthorityId) return;
        const attacker = players.get(String(message.attackerId || ''));
        if (!attacker || attacker.id === enemyAuthorityId) return;
        send(attacker.ws, {
          type: 'enemyReward',
          enemyKind: message.enemyKind === 'bot' ? 'bot' : 'soldier',
          x: Math.max(0, Math.min(WORLD_W, Number(message.x) || 0)),
          y: Math.max(0, Math.min(WORLD_H, Number(message.y) || 0))
        });
        return;
      }

      if (message.type === 'chat') {
        const now = Date.now();
        if (now - player.lastChatAt < 650) return;
        player.lastChatAt = now;
        const text = String(message.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240);
        if (!text) return;
        const packet = { type: 'chat', fromId: player.id, name: player.name, text, scope: message.scope === 'team' ? 'team' : 'global', at: now };
        if (packet.scope === 'team') {
          if (!player.teamId) return send(ws, { type: 'chatError', message: 'Join a team to use team chat.' });
          for (const memberId of teams.get(player.teamId)?.members || []) {
            const member = players.get(memberId);
            if (member) send(member.ws, packet);
          }
        } else broadcast(packet);
        return;
      }

      if (message.type === 'voiceSignal') {
        const targetId = String(message.targetId || '');
        const target = players.get(targetId);
        if (!target || target.id === player.id) return;
        const dx = target.x - player.x, dy = target.y - player.y;
        if ((dx * dx) + (dy * dy) > 700 * 700) return;
        const signal = message.signal;
        if (!signal || typeof signal !== 'object') return;
        send(target.ws, { type: 'voiceSignal', fromId: player.id, fromName: player.name, signal });
        return;
      }

      if (message.type === 'playerDamage') {
        const target = players.get(String(message.targetId || ''));
        const damage = Math.min(200, Number(message.damage)); // clamp strong hits instead of dropping them
        if (!target || !canDamagePlayer(player, target) || !Number.isFinite(damage) || damage <= 0) return;
        const dx = target.x - player.x, dy = target.y - player.y;
        // Long-range weapons can travel up to roughly 1,680 world units before
        // their client projectile expires, so allow a little network movement margin.
        if ((dx * dx) + (dy * dy) > 1800 * 1800) return;
        if (!spendDamageBudget(player, 'player', damage, 1800)) return;
        send(target.ws, { type: 'playerDamage', damage: Math.min(200, damage), attackerId: player.id, attackerName: player.name });
        return;
      }

      if (message.type === 'createTeam') {
        const name = cleanTeamName(message.name);
        if (!name) {
          send(ws, { type: 'teamError', message: 'Enter a team name first.' });
          return;
        }
        const duplicate = [...teams.values()].some(team => team.name.toLowerCase() === name.toLowerCase());
        if (duplicate) {
          send(ws, { type: 'teamError', message: 'A team with that name already exists.' });
          return;
        }
        removePlayerFromTeam(player);
        const team = { id: `team-${nextTeamId++}`, name, members: new Set(), createdAt: Date.now() };
        teams.set(team.id, team);
        team.members.add(player.id);
        player.teamId = team.id;
        player.teamName = team.name;
        updatePlayerTeam(player);
        return;
      }

      if (message.type === 'joinTeam') {
        // Accept the team ID sent by the current client and the name fallback
        // used by older Palmon clients. IDs are preferred because names can change.
        const requestedId = String(message.teamId || message.team || message.id || '').trim();
        const requestedName = String(message.teamName || message.name || '').trim().toLowerCase();
        const wanted = teams.get(requestedId)
          || [...teams.values()].find(team => team.name.toLowerCase() === (requestedName || requestedId.toLowerCase()));

        if (!requestedId && !requestedName) {
          send(ws, { type: 'teamError', message: 'Choose a team to join.' });
          sendTeamList(ws, player);
          return;
        }
        if (!wanted) {
          send(ws, { type: 'teamError', message: 'That team no longer exists. Refresh the team list.' });
          sendTeamList(ws, player);
          return;
        }
        if (wanted.members.size >= MAX_TEAM_MEMBERS && !wanted.members.has(player.id)) {
          send(ws, { type: 'teamError', message: 'That team is full.' });
          sendTeamList(ws, player);
          return;
        }

        if (player.teamId !== wanted.id) removePlayerFromTeam(player);
        wanted.members.add(player.id);
        player.teamId = wanted.id;
        player.teamName = wanted.name;
        updatePlayerTeam(player);
        send(ws, {
          type: 'teamJoined',
          team: publicTeam(wanted),
          teams: teamList(),
          player: publicPlayer(player)
        });
        return;
      }

      if (message.type === 'leaveTeam') {
        if (!removePlayerFromTeam(player)) {
          send(ws, { type: 'teamError', message: 'You are not in a team.' });
          return;
        }
        updatePlayerTeam(player);
        return;
      }

      if (message.type === 'state') {
        player.hasStarted = true;
        const currentAuthority = players.get(enemyAuthorityId);
        if (!currentAuthority || !currentAuthority.hasStarted) {
          if (enemyAuthorityId !== player.id) {
            enemyAuthorityId = player.id;
            publishEnemyAuthority();
          }
        }
        const x = Number(message.x);
        const y = Number(message.y);
        const angle = Number(message.angle);
        let requestedX = Number.isFinite(x) ? Math.max(0, Math.min(WORLD_W, x)) : player.x;
        let requestedY = Number.isFinite(y) ? Math.max(0, Math.min(WORLD_H, y)) : player.y;
        const now = Date.now();
        const elapsedSeconds = Math.max(0.05, Math.min(0.5, (now - player.lastStateAt) / 1000));

        // A dash signal is accepted only once per server-controlled cooldown.
        const wantsDash = message.dashActive === true;
        if (wantsDash && !player.lastDashSignal && now - player.lastDashAt >= SERVER_MIN_DASH_COOLDOWN_MS) {
          player.lastDashAt = now;
          player.dashUntil = now + SERVER_DASH_DURATION_MS;
        }
        player.lastDashSignal = wantsDash;

        // Client-reported speed, position and upgrade caps are never trusted.
        // The server calculates the maximum legal speed from its own clamped upgrade level.
        const speedLevel = Math.max(0, Math.min(MAX_UPGRADE_LEVEL, Number(player.upgradeLevels.speed) || 0));
        const legalRunSpeed = BASE_PLAYER_SPEED * (1 + speedLevel * 0.10) * MAX_SPEED_POTION_MULTIPLIER;
        const legalSpeed = now < player.dashUntil ? legalRunSpeed * DASH_MULTIPLIER : legalRunSpeed;
        const allowedDistance = legalSpeed * elapsedSeconds * MOVEMENT_ALLOWANCE_MULTIPLIER;
        const dx = requestedX - player.x;
        const dy = requestedY - player.y;
        const requestedDistance = Math.hypot(dx, dy);
        let movementCorrected = false;
        if (requestedDistance > allowedDistance && requestedDistance > 0) {
          const ratio = allowedDistance / requestedDistance;
          requestedX = player.x + dx * ratio;
          requestedY = player.y + dy * ratio;
          movementCorrected = true;
          if (requestedDistance > allowedDistance * 2.5 && registerSpeedStrike(player, now)) {
            send(ws, { type: 'antiCheatKick', message: 'Repeated impossible movement detected. Reconnect without speed modifications.' });
            try { ws.close(4008, 'Impossible movement detected'); } catch (_) { try { ws.terminate(); } catch (_) {} }
            return;
          }
        }
        if (Math.hypot(requestedX - player.x, requestedY - player.y) > MOVEMENT_EPSILON) player.lastMovedAt = now;
        player.lastStateAt = now;
        player.x = requestedX;
        player.y = requestedY;
        if (movementCorrected) send(ws, { type: 'positionCorrection', x: player.x, y: player.y });
        if (Number.isFinite(angle)) player.angle = angle;
        if (typeof message.command === 'string') player.command = String(message.command).slice(0, 16);
        if (Array.isArray(message.soldiers)) {
          player.soldiers = message.soldiers.slice(0, 6 + 2 * Math.max(0, Math.min(MAX_UPGRADE_LEVEL, Number(player.upgradeLevels.armyCap) || 0))).map(s => ({
            id: String(s.id), type: String(s.type || 'Recruit').slice(0, 40),
            x: Number(s.x) || 0, y: Number(s.y) || 0,
            hp: Number(s.hp) || 0, maxHp: Number(s.maxHp) || 1, angle: Number(s.angle) || 0
          }));
        }
        broadcast({ type: 'playerUpdated', player: publicPlayer(player) }, player.id);
      }
      if ((message.type === 'build' || message.type === 'buildPlaced') && message.build && typeof message.build.kind === 'string') {
        const b = message.build;
        const now = Date.now();
        if (now - player.lastBuildAt < 250) return;
        player.lastBuildAt = now;
        const x = Number(b.x), y = Number(b.y), hp = Number(b.hp), maxHp = Number(b.maxHp), radius = Number(b.radius);
        if (![x, y, hp, maxHp, radius].every(Number.isFinite)) return;
        if (x < 0 || x > WORLD_W || y < 0 || y > WORLD_H) return;
        const kind = String(b.kind).slice(0, 32);
        if (kind === 'turret') {
          const owned = [...builds.values()].filter(t => t.kind === 'turret' && (t.ownerId === player.id || (player.ownerKey && t.ownerKey === player.ownerKey)));
          if (owned.length >= MAX_TURRETS_PER_PLAYER) return;
        }
        const near = (p, r) => Math.hypot(x - p.x, y - p.y) <= r;
        if (!near(player, 600) && !(player.soldiers || []).some(u => near(u, 200))) return;
        const id = `b${nextBuildId++}`;
        const build = {
          id,
          ownerId: player.id,
          ownerKey: player.ownerKey || `session-${player.id}`,
          ownerTeamId: player.teamId || null,
          clientBuildId: b.clientBuildId == null ? null : String(b.clientBuildId).slice(0, 80),
          x, y, hp: Math.max(1, hp), maxHp: Math.max(1, maxHp), kind,
          radius: Math.max(1, Math.min(100, radius))
        };
        builds.set(id, build);
        for (const viewer of players.values()) {
          send(viewer.ws, { type: 'buildAdded', build: publicBuild(build, viewer) });
        }
      }

      if (message.type === 'buildDamage') {
        const id = String(message.id || message.buildId || '');
        const build = builds.get(id);
        const damage = Number(message.damage);
        if (!build || !Number.isFinite(damage) || damage <= 0 || damage > 500) return;
        build.hp = Math.max(0, build.hp - damage);
        if (build.hp <= 0) {
          builds.delete(id);
            broadcast({ type: 'buildRemoved', id, build: publicBuild(build) });
        } else {
            broadcastBuildUpdate('buildUpdated', build);
        }
      }

      if (message.type === 'buildRemove' || message.type === 'buildRemoved' || message.type === 'destroyBuild') {
        const id = String(message.id || message.buildId || '');
        const build = builds.get(id);
        if (!build || (build.ownerId !== player.id && (!player.ownerKey || build.ownerKey !== player.ownerKey))) return;
        builds.delete(id);
        broadcast({ type: 'buildRemoved', id, build: publicBuild(build) });
      }

      if (message.type === 'interact' || message.type === 'interactPlayer' || message.type === 'playerInteract') {
        const targetId = String(message.targetId || '');
        const target = players.get(targetId);
        if (!target || target.id === player.id) return;
        const dx = target.x - player.x;
        const dy = target.y - player.y;
        if ((dx * dx) + (dy * dy) > 180 * 180) return;
        send(target.ws, { type: 'playerInteraction', from: publicPlayer(player), fromId: player.id, fromName: player.name });
      }

      if (message.type === 'resourceGone') {
        if (Number(message.mapSeed) === mapSeed && /^\d{1,4},\d{1,4}$/.test(String(message.key))) {
          if (goneSeed !== mapSeed) { goneSeed = mapSeed; gone.clear(); }
          if (gone.size < 160) gone.add(String(message.key));
        }
        return;
      }

      if (message.type === 'mapRequest') {
        const now = Date.now();
        if (now - lastMapResetAt < MAP_ROTATE_MS - 2000) return;
        mapSeed = Number.isFinite(Number(message.seed)) ? Math.floor(Number(message.seed)) : now;
        lastMapResetAt = now;
        latestEnemyState = { mapSeed, ready: false, soldiers: [], bots: [] };
        broadcast({ type: 'mapReset', seed: mapSeed, mapSeed, enemyState: latestEnemyState, enemyAuthorityId });
      }
    } catch (_) {}
  });

  ws.on('close', () => {
    if (!players.has(player.id)) return;
    removePlayerFromTeam(player);
    players.delete(player.id);
    if (enemyAuthorityId === player.id) {
      enemyAuthorityId = players.keys().next().value || null;
      publishEnemyAuthority();
    }

    // Buildings remain during map rotations, but are removed when their
    // owner disconnects or is AFK-kicked.
    for (const [buildId, build] of builds) {
      if (build.ownerId !== player.id) continue;
      builds.delete(buildId);
      broadcast({ type: 'buildRemoved', id: buildId, ownerId: player.id });
    }

    broadcast({ type: 'playerLeft', id: player.id, teams: teamList() });
    broadcastTeamList();
  });
});

setInterval(() => {
  const now = Date.now();
  for (const player of players.values()) {
    const stationaryFor = now - player.lastMovedAt;
    const stateMissingFor = now - player.lastStateAt;
    if (stationaryFor >= STATIONARY_TIMEOUT_MS || stateMissingFor >= STATIONARY_TIMEOUT_MS) {
      if (player.afkKicked) continue;
      player.afkKicked = true;
      send(player.ws, {
        type: 'afkKick',
        reason: 'stationary',
        timeoutMs: STATIONARY_TIMEOUT_MS,
        message: `Removed after ${Math.round(STATIONARY_TIMEOUT_MS / 60000)} minutes without movement. Move to reconnect.`
      });
      try { player.ws.close(4001, 'Removed for inactivity'); }
      catch (_) { try { player.ws.terminate(); } catch (_) {} }
    }
  }
}, 5000);

setInterval(() => {
  for (const viewer of players.values()) {
    send(viewer.ws, { type: 'snapshot', players: snapshot(), builds: buildSnapshot(viewer), teams: teamList(), mapSeed, mapRotateMs: MAP_ROTATE_MS, enemyAuthorityId, enemyState: latestEnemyState, gone: goneSeed === mapSeed ? [...gone] : [] });
  }
}, 100);

setInterval(() => {
  mapSeed = Date.now();
  lastMapResetAt = Date.now();
  latestEnemyState = { mapSeed, ready: false, soldiers: [], bots: [] };
  broadcast({ type: 'mapReset', mapSeed, mapRotateMs: MAP_ROTATE_MS, enemyState: latestEnemyState, enemyAuthorityId });
}, MAP_ROTATE_MS);

server.listen(PORT, HOST, () => {
  console.log(`Palmon server running at http://localhost:${PORT}`);
});
