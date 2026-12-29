'use strict';
/*
 * GrandArena server. Zero dependencies.
 * Serves the static site, accounts (email + password), Elo, lobby and online games (SSE + HTTP).
 * Optional: ELEVENLABS_API_KEY for a natural coach voice (falls back to the browser voice).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

require('./engine.js');
const C = globalThis.Chess;

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const ROOT = __dirname;
const DATA_DIR = process.env.GA_DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'db.json');

const OWNER_EMAIL = 'jacobviles4@gmail.com';
const START_ELO = 1000;
const K_FACTOR = 32;
const SESSION_DAYS = 30;
const BOT_ELO = { easy: 800, medium: 1200, hard: 1600 };
/* Load simple KEY=VALUE lines from .env if the file exists */
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { /* ignore a broken .env */ }

const ELEVEN_KEY = process.env.ELEVENLABS_API_KEY || '';
const ELEVEN_VOICE = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
/* Natural neural voices from Microsoft Edge (free, no key). "Brian" = young male, warm and calm. */
let MsEdgeTTS = null, OUTPUT_FORMAT = null;
try {
  const edge = require('msedge-tts');
  MsEdgeTTS = edge.MsEdgeTTS;
  OUTPUT_FORMAT = edge.OUTPUT_FORMAT;
} catch (e) { console.warn('msedge-tts not installed: run npm install for the natural coach voice.'); }
const EDGE_VOICE = process.env.EDGE_TTS_VOICE || 'en-US-BrianNeural';

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */
let db = { users: [], sessions: {}, nextId: 1, settings: {} };
try {
  if (fs.existsSync(DATA_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.users)) db = Object.assign({ users: [], sessions: {}, nextId: 1, settings: {} }, parsed);
  }
} catch (e) { console.error('Could not read data file:', e.message); }
if (!db.settings || typeof db.settings !== 'object') db.settings = {};

function saveDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('Could not save data file:', e.message); }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req, maxBytes) {
  const limit = maxBytes || 64 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('Bad JSON')); }
    });
    req.on('error', reject);
  });
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function makeSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = { userId, createdAt: Date.now() };
  return token;
}
function findUser(id) { return db.users.find(u => u.id === id) || null; }
function findUserByEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return db.users.find(u => u.email === e) || null;
}
function isOwner(user) { return !!user && user.email === OWNER_EMAIL; }
function publicUser(u) {
  return { id: u.id, name: u.name, elo: u.elo, wins: u.wins, losses: u.losses, draws: u.draws, owner: isOwner(u), banned: !!u.banned };
}
function selfUser(u) {
  return Object.assign(publicUser(u), { email: u.email });
}
function authUser(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = token && db.sessions[token];
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_DAYS * 86400000) { delete db.sessions[token]; return null; }
  const u = findUser(s.userId);
  return u && !u.banned ? u : null;
}

function eloExpected(ra, rb) { return 1 / (1 + Math.pow(10, (rb - ra) / 400)); }
function eloNext(ra, rb, score) { return Math.round(ra + K_FACTOR * (score - eloExpected(ra, rb))); }

/* Simple per-IP rate limit for sensitive routes */
const rate = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + '|' + ip;
  const now = Date.now();
  const e = rate.get(k);
  if (!e || now > e.reset) { rate.set(k, { count: 1, reset: now + windowMs }); return false; }
  e.count += 1;
  return e.count > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rate) if (now > v.reset) rate.delete(k); }, 60000).unref();

/* ------------------------------------------------------------------ */
/* Live state: SSE clients + online games                              */
/* ------------------------------------------------------------------ */
const sse = new Map();  // userId -> Set<response>
const games = new Map(); // gameId -> game
const queue = [];        // userIds waiting for a quick online match (first come, first served)

function isOnline(userId) { const s = sse.get(userId); return !!s && s.size > 0; }

function sendSSE(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) { /* closed */ }
}
function toUser(userId, event, data) {
  const set = sse.get(userId);
  if (!set) return;
  for (const res of set) sendSSE(res, event, data);
}

function gameForClient(g, viewerId) {
  return {
    id: g.id, status: g.status, state: g.state, moves: g.moves, lastMove: g.lastMove,
    white: publicUser(findUser(g.whiteId)), black: publicUser(findUser(g.blackId)),
    yourColor: viewerId === g.whiteId ? 'w' : viewerId === g.blackId ? 'b' : null,
    result: g.result || null, reason: g.reason || null, eloDelta: g.eloDelta || null
  };
}
function emitGame(g) {
  if (g.status === 'pending') return;
  toUser(g.whiteId, 'game', gameForClient(g, g.whiteId));
  toUser(g.blackId, 'game', gameForClient(g, g.blackId));
}

function userInActiveGame(userId) {
  for (const g of games.values()) {
    if (g.status === 'active' && (g.whiteId === userId || g.blackId === userId)) return true;
  }
  return false;
}
function lobbyFor(viewerId) {
  const online = db.users
    .filter(u => u.id !== viewerId && isOnline(u.id))
    .map(u => Object.assign(publicUser(u), { inGame: userInActiveGame(u.id) }));
  const challenges = [];
  for (const g of games.values()) {
    if (g.status !== 'pending') continue;
    if (g.whiteId !== viewerId && g.blackId !== viewerId) continue;
    challenges.push({
      id: g.id, from: publicUser(findUser(g.whiteId)), to: publicUser(findUser(g.blackId)),
      toMe: g.blackId === viewerId, fromMe: g.whiteId === viewerId
    });
  }
  const active = [];
  for (const g of games.values()) {
    if (g.status === 'active' && (g.whiteId === viewerId || g.blackId === viewerId)) active.push(g.id);
  }
  return { online, challenges, active, inQueue: queue.indexOf(viewerId) >= 0, queueCount: queue.length };
}
function broadcastLobby() {
  for (const userId of sse.keys()) toUser(userId, 'lobby', lobbyFor(userId));
}

function newGameId() { return crypto.randomBytes(5).toString('hex'); }

function finishGame(g, result, reason) {
  if (g.status === 'done') return;
  g.status = 'done'; g.result = result; g.reason = reason; g.endedAt = Date.now();
  const w = findUser(g.whiteId), b = findUser(g.blackId);
  if (!w || !b) return;
  const sw = result === 'white' ? 1 : result === 'draw' ? 0.5 : 0;
  const nw = eloNext(w.elo, b.elo, sw);
  const nb = eloNext(b.elo, w.elo, 1 - sw);
  g.eloDelta = {
    white: { userId: w.id, before: w.elo, after: nw },
    black: { userId: b.id, before: b.elo, after: nb }
  };
  w.elo = nw; b.elo = nb;
  if (result === 'white') { w.wins += 1; b.losses += 1; }
  else if (result === 'black') { b.wins += 1; w.losses += 1; }
  else { w.draws += 1; b.draws += 1; }
  saveDB();
  toUser(w.id, 'account', selfUser(w));
  toUser(b.id, 'account', selfUser(b));
}

/* ------------------------------------------------------------------ */
/* API handlers                                                        */
/* ------------------------------------------------------------------ */
async function handleSignup(req, res) {
  const ip = req.socket.remoteAddress || 'ip';
  if (limited(ip, 'signup', 20, 60000)) return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const name = String(body.name || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });
  if (password.length < 6) return json(res, 400, { error: 'Password must be at least 6 characters.' });
  if (name.length < 2 || name.length > 18) return json(res, 400, { error: 'Name must be 2 to 18 characters.' });
  if (findUserByEmail(email)) return json(res, 409, { error: 'An account with this email already exists. Log in instead.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: db.nextId++, email, name, salt, hash: hashPassword(password, salt),
    elo: START_ELO, wins: 0, losses: 0, draws: 0, createdAt: Date.now()
  };
  db.users.push(user);
  const token = makeSession(user.id);
  saveDB();
  json(res, 200, { token, user: selfUser(user) });
}

async function handleLogin(req, res) {
  const ip = req.socket.remoteAddress || 'ip';
  if (limited(ip, 'login', 20, 60000)) return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
  const body = await readBody(req);
  const user = findUserByEmail(body.email);
  const password = String(body.password || '');
  if (!user) return json(res, 401, { error: 'Wrong email or password.' });
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'Wrong email or password.' });
  if (user.banned) return json(res, 403, { error: 'This account is banned.' });
  const token = makeSession(user.id);
  saveDB();
  json(res, 200, { token, user: selfUser(user) });
}

async function handleBotResult(req, res, user) {
  const body = await readBody(req);
  const difficulty = ['easy', 'medium', 'hard'].includes(body.difficulty) ? body.difficulty : 'medium';
  const outcome = ['win', 'loss', 'draw'].includes(body.outcome) ? body.outcome : null;
  if (!outcome) return json(res, 400, { error: 'Bad outcome.' });
  const bot = BOT_ELO[difficulty];
  const score = outcome === 'win' ? 1 : outcome === 'draw' ? 0.5 : 0;
  const before = user.elo;
  const after = eloNext(before, bot, score);
  user.elo = after;
  if (outcome === 'win') user.wins += 1;
  else if (outcome === 'loss') user.losses += 1;
  else user.draws += 1;
  saveDB();
  json(res, 200, { user: selfUser(user), delta: after - before, before, after });
}

async function handleChallengeCreate(req, res, user) {
  const body = await readBody(req);
  const target = findUser(Number(body.toId));
  if (!target) return json(res, 404, { error: 'Player not found.' });
  if (target.id === user.id) return json(res, 400, { error: 'You cannot challenge yourself.' });
  if (!isOnline(target.id)) return json(res, 409, { error: target.name + ' is offline now.' });
  if (userInActiveGame(user.id)) return json(res, 409, { error: 'Finish your current game first.' });
  if (userInActiveGame(target.id)) return json(res, 409, { error: target.name + ' is in a game right now.' });
  for (const g of games.values()) {
    if (g.status === 'pending' && (g.whiteId === user.id || g.blackId === target.id || g.whiteId === target.id || g.blackId === user.id)) {
      return json(res, 409, { error: 'There is already a pending challenge. Accept, decline or cancel it first.' });
    }
  }
  const g = {
    id: newGameId(), status: 'pending', whiteId: user.id, blackId: target.id,
    state: C.initialState(), moves: [], lastMove: null, createdAt: Date.now()
  };
  games.set(g.id, g);
  broadcastLobby();
  json(res, 200, { game: { id: g.id } });
}

function handleChallengeRespond(res, user, body, accept) {
  const g = games.get(String(body.id || ''));
  if (!g || g.status !== 'pending') return json(res, 404, { error: 'Challenge is gone.' });
  if (body.action === 'cancel' || body.cancel) {
    if (g.whiteId !== user.id) return json(res, 403, { error: 'Only the sender can cancel.' });
    games.delete(g.id); broadcastLobby();
    return json(res, 200, { ok: true });
  }
  if (accept) {
    if (g.blackId !== user.id) return json(res, 403, { error: 'This challenge is not for you.' });
    g.status = 'active'; g.startedAt = Date.now();
    emitGame(g); broadcastLobby();
    return json(res, 200, { ok: true });
  }
  // decline
  if (g.blackId !== user.id) return json(res, 403, { error: 'This challenge is not for you.' });
  games.delete(g.id); broadcastLobby();
  return json(res, 200, { ok: true });
}

function handleOnlineMove(res, user, gameId, mv) {
  const g = games.get(String(gameId || ''));
  if (!g) return json(res, 404, { error: 'Game not found.' });
  if (g.status !== 'active') return json(res, 409, { error: 'This game is not active.' });
  const color = user.id === g.whiteId ? 'w' : user.id === g.blackId ? 'b' : null;
  if (!color) return json(res, 403, { error: 'You are not in this game.' });
  if (g.state.turn !== color) return json(res, 409, { error: 'Not your turn.' });
  const legal = C.legalMoves(g.state, color);
  const chosen = legal.find(m => m.from === mv.from && m.to === mv.to && (m.promo || null) === (mv.promo || null));
  if (!chosen) return json(res, 400, { error: 'Illegal move.' });
  const san = C.moveToNotation(g.state, chosen);
  const captured = C.capturedOf(g.state, chosen);
  g.state = C.makeMove(g.state, chosen);
  g.moves.push({ san, from: chosen.from, to: chosen.to, promo: chosen.promo || null, flag: chosen.flag || null, cap: captured || null });
  g.lastMove = { from: chosen.from, to: chosen.to };
  const nextMoves = C.legalMoves(g.state, g.state.turn);
  if (!nextMoves.length) {
    const mate = C.inCheck(g.state, g.state.turn);
    finishGame(g, mate ? (g.state.turn === 'w' ? 'black' : 'white') : 'draw', mate ? 'checkmate' : 'stalemate');
  } else if (g.state.half >= 100) {
    finishGame(g, 'draw', 'fifty-move');
  }
  emitGame(g);
  broadcastLobby();
  json(res, 200, { game: gameForClient(g, user.id) });
}

function handleOnlineResign(res, user, body) {
  const g = games.get(String(body.id || ''));
  if (!g || g.status !== 'active') return json(res, 404, { error: 'Game not found.' });
  const color = user.id === g.whiteId ? 'w' : user.id === g.blackId ? 'b' : null;
  if (!color) return json(res, 403, { error: 'You are not in this game.' });
  finishGame(g, color === 'w' ? 'black' : 'white', 'resign');
  emitGame(g);
  broadcastLobby();
  json(res, 200, { ok: true });
}

/* Owner tools: announcements + bans */
function broadcastAnnounce() {
  const text = db.settings.announcement || '';
  for (const userId of sse.keys()) toUser(userId, 'announce', { text });
}
async function handleAnnounce(req, res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can post announcements.' });
  const body = await readBody(req);
  const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  db.settings.announcement = text;
  saveDB();
  broadcastAnnounce();
  json(res, 200, { ok: true, announcement: text });
}
function handleAdminUsers(res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can see player emails.' });
  const list = db.users.slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map(u => Object.assign(publicUser(u), { email: u.email, joined: u.createdAt || 0 }));
  json(res, 200, { users: list });
}
function handleBan(res, user, body) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can ban players.' });
  const target = findUser(Number(body.userId));
  if (!target) return json(res, 404, { error: 'Player not found.' });
  if (target.id === user.id) return json(res, 400, { error: 'You cannot ban yourself.' });
  if (isOwner(target)) return json(res, 400, { error: 'The owner account cannot be banned.' });
  target.banned = !!body.banned;
  if (target.banned) {
    const qi = queue.indexOf(target.id);
    if (qi >= 0) queue.splice(qi, 1);
    for (const t of Object.keys(db.sessions)) if (db.sessions[t].userId === target.id) delete db.sessions[t];
    const set = sse.get(target.id);
    if (set) {
      for (const r of set) { try { sendSSE(r, 'banned', {}); r.end(); } catch (e) { /* ignore */ } }
      sse.delete(target.id);
    }
  }
  saveDB();
  broadcastLobby();
  json(res, 200, { ok: true, user: publicUser(target) });
}

/* Quick matchmaking: players wait in one queue and the server pairs them automatically. */
function handleQueueJoin(res, user) {
  if (userInActiveGame(user.id)) return json(res, 409, { error: 'Finish your current game first.' });
  if (queue.indexOf(user.id) >= 0) { broadcastLobby(); return json(res, 200, { status: 'queued' }); }
  let opponentId = null;
  while (queue.length) {
    const id = queue.shift();
    const u = findUser(id);
    if (!u || u.banned || id === user.id || !isOnline(id)) continue;
    opponentId = id;
    break;
  }
  if (opponentId !== null) {
    const whiteId = Math.random() < 0.5 ? user.id : opponentId;
    const blackId = whiteId === user.id ? opponentId : user.id;
    const g = {
      id: newGameId(), status: 'active', whiteId, blackId,
      state: C.initialState(), moves: [], lastMove: null,
      createdAt: Date.now(), startedAt: Date.now()
    };
    games.set(g.id, g);
    emitGame(g);
    broadcastLobby();
    return json(res, 200, { status: 'matched', gameId: g.id });
  }
  queue.push(user.id);
  broadcastLobby();
  json(res, 200, { status: 'queued' });
}
function handleQueueLeave(res, user) {
  const i = queue.indexOf(user.id);
  if (i >= 0) queue.splice(i, 1);
  broadcastLobby();
  json(res, 200, { ok: true });
}

/* Coach voice: cloned ElevenLabs voice if saved, else natural Edge neural voice, else ElevenLabs, else browser. */
function voiceEngine() {
  if (db.settings.voiceId && ELEVEN_KEY) return 'cloned';
  if (MsEdgeTTS) return 'natural';
  if (ELEVEN_KEY) return 'eleven';
  return 'browser';
}
async function edgeSynth(text) {
  if (!MsEdgeTTS) throw new Error('Natural voice is not installed.');
  const tts = new MsEdgeTTS();
  await tts.setMetadata(EDGE_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const out = await tts.toStream(text);
  const chunks = [];
  for await (const c of out.audioStream) chunks.push(c);
  return Buffer.concat(chunks);
}
async function elevenSynth(text, voiceId) {
  if (!ELEVEN_KEY) throw new Error('No ElevenLabs key.');
  const upstream = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voiceId) + '?output_format=mp3_44100_128', {
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
    body: JSON.stringify({
      text,
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0.35, use_speaker_boost: true }
    })
  });
  if (!upstream.ok) {
    let msg = 'Voice service error ' + upstream.status;
    try {
      const j = await upstream.json();
      const d = j && j.detail;
      if (d && d.message) msg = d.message;
      else if (typeof d === 'string') msg = d;
      else if (d && d.status) msg = d.status;
    } catch (e) { /* not json */ }
    throw new Error(String(msg).slice(0, 300));
  }
  return Buffer.from(await upstream.arrayBuffer());
}
async function handleTTS(req, res) {
  const ip = req.socket.remoteAddress || 'ip';
  if (limited(ip, 'tts', 90, 60000)) return json(res, 429, { error: 'Too many voice requests.' });
  const body = await readBody(req);
  const text = String(body.text || '').trim().slice(0, 400);
  if (!text) return json(res, 400, { error: 'No text.' });
  let buf = null, lastErr = '';
  if (db.settings.voiceId && ELEVEN_KEY) {
    try { buf = await elevenSynth(text, db.settings.voiceId); } catch (e) { lastErr = e.message; }
  }
  if (!buf && MsEdgeTTS) {
    try { buf = await edgeSynth(text); } catch (e) { lastErr = e.message; }
  }
  if (!buf && ELEVEN_KEY) {
    try { buf = await elevenSynth(text, ELEVEN_VOICE); } catch (e) { lastErr = e.message; }
  }
  if (!buf) return json(res, 502, { error: lastErr || 'Voice service is not reachable.' });
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

/* Voice cloning: owner records samples in the browser, we send them to ElevenLabs. */
function voiceStatus(res) {
  json(res, 200, { hasKey: !!ELEVEN_KEY, hasClonedVoice: !!db.settings.voiceId, voiceId: db.settings.voiceId || '', engine: voiceEngine() });
}
async function handleVoiceClone(req, res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the site owner can change the coach voice.' });
  if (!ELEVEN_KEY) return json(res, 501, { error: 'No ElevenLabs key on the server. Set ELEVENLABS_API_KEY and restart the server.' });
  const body = await readBody(req, 40 * 1024 * 1024);
  const samples = Array.isArray(body.samples) ? body.samples : [];
  if (samples.length < 2) return json(res, 400, { error: 'Record at least 2 clips first.' });
  const fd = new FormData();
  fd.append('name', String(body.name || 'GrandArena Coach').slice(0, 60));
  fd.append('remove_background_noise', 'true');
  fd.append('description', 'GrandArena chess coach voice');
  let total = 0, added = 0;
  for (const s of samples.slice(0, 10)) {
    const buf = Buffer.from(String(s.data || ''), 'base64');
    if (!buf.length) continue;
    total += buf.length;
    if (total > 30 * 1024 * 1024) break;
    fd.append('files', new Blob([buf], { type: s.type || 'audio/wav' }), String(s.name || ('sample' + added + '.wav')).replace(/[^\w.\-]/g, '_'));
    added += 1;
  }
  if (!added) return json(res, 400, { error: 'The clips were empty.' });
  try {
    const up = await fetch('https://api.elevenlabs.io/v1/voices/add', {
      method: 'POST', headers: { 'xi-api-key': ELEVEN_KEY }, body: fd
    });
    const data = await up.json().catch(() => ({}));
    if (!up.ok) {
      const detail = data && data.detail;
      const msg = (detail && (detail.message || detail.status)) || (typeof detail === 'string' ? detail : '') || ('Voice service error ' + up.status);
      return json(res, 502, { error: msg });
    }
    const newId = data.voice_id;
    if (!newId) return json(res, 502, { error: 'The voice service gave no voice id.' });
    const oldId = db.settings.voiceId;
    db.settings.voiceId = newId;
    saveDB();
    if (oldId && oldId !== newId) {
      try { await fetch('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(oldId), { method: 'DELETE', headers: { 'xi-api-key': ELEVEN_KEY } }); } catch (e) { /* ignore */ }
    }
    json(res, 200, { voiceId: newId, samples: added });
  } catch (e) {
    json(res, 502, { error: 'Could not reach the voice service. Check the internet connection.' });
  }
}
async function handleVoiceReset(req, res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the site owner can change the coach voice.' });
  const oldId = db.settings.voiceId;
  db.settings.voiceId = '';
  saveDB();
  if (oldId && ELEVEN_KEY) {
    try { await fetch('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(oldId), { method: 'DELETE', headers: { 'xi-api-key': ELEVEN_KEY } }); } catch (e) { /* ignore */ }
  }
  json(res, 200, { ok: true });
}

/* ------------------------------------------------------------------ */
/* Static files                                                        */
/* ------------------------------------------------------------------ */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/engine.js': ['engine.js', 'text/javascript; charset=utf-8'],
  '/jay.png': ['jay.png', 'image/png'],
  '/logo.svg': ['logo.svg', 'image/svg+xml']
};
function serveStatic(res, file, type) {
  fs.readFile(path.join(ROOT, file), (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function handleEvents(req, res, url) {
  const token = url.searchParams.get('token') || '';
  const s = db.sessions[token];
  const user = s && findUser(s.userId);
  if (!user || user.banned) return json(res, 401, { error: 'Login required.' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  if (!sse.has(user.id)) sse.set(user.id, new Set());
  sse.get(user.id).add(res);
  sendSSE(res, 'hello', { ok: true });
  sendSSE(res, 'announce', { text: db.settings.announcement || '' });
  broadcastLobby();
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 20000);
  req.on('close', () => {
    clearInterval(ping);
    const set = sse.get(user.id);
    if (set) { set.delete(res); if (!set.size) sse.delete(user.id); }
    if (!isOnline(user.id)) {
      const qi = queue.indexOf(user.id);
      if (qi >= 0) queue.splice(qi, 1);
    }
    broadcastLobby();
  });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;

    if (m === 'GET' && p === '/api/events') return handleEvents(req, res, url);

    if (p.startsWith('/api/')) {
      if (m === 'POST' && p === '/api/tts') return handleTTS(req, res);
      if (m === 'GET' && p === '/api/tts/status') return json(res, 200, { available: voiceEngine() !== 'browser', engine: voiceEngine(), cloned: !!db.settings.voiceId });
      if (m === 'GET' && p === '/api/site') return json(res, 200, { announcement: db.settings.announcement || '' });
      if (m === 'GET' && p === '/api/voice/status') return voiceStatus(res);
      if (m === 'POST' && p === '/api/signup') return handleSignup(req, res);
      if (m === 'POST' && p === '/api/login') return handleLogin(req, res);

      const user = authUser(req);
      if (p === '/api/me' && m === 'GET') {
        if (!user) return json(res, 401, { error: 'Not logged in.' });
        return json(res, 200, { user: selfUser(user) });
      }
      if (p === '/api/logout' && m === 'POST') {
        const h = req.headers['authorization'] || '';
        const token = h.startsWith('Bearer ') ? h.slice(7) : '';
        if (token) { delete db.sessions[token]; saveDB(); }
        return json(res, 200, { ok: true });
      }
      if (p === '/api/leaderboard' && m === 'GET') {
        const list = db.users.slice()
          .sort((a, b) => b.elo - a.elo || b.wins - a.wins || a.name.localeCompare(b.name))
          .map(publicUser);
        return json(res, 200, { leaderboard: list });
      }
      if (!user) return json(res, 401, { error: 'Login required.' });
      if (p === '/api/bot/result' && m === 'POST') return handleBotResult(req, res, user);
      if (p === '/api/voice/clone' && m === 'POST') return handleVoiceClone(req, res, user);
      if (p === '/api/voice/reset' && m === 'POST') return handleVoiceReset(req, res, user);
      if (p === '/api/admin/users' && m === 'GET') return handleAdminUsers(res, user);
      if (p === '/api/admin/announce' && m === 'POST') return handleAnnounce(req, res, user);
      if (p === '/api/admin/ban' && m === 'POST') { const body = await readBody(req); return handleBan(res, user, body); }
      if (p === '/api/lobby' && m === 'GET') return json(res, 200, lobbyFor(user.id));
      if (p === '/api/queue/join' && m === 'POST') return handleQueueJoin(res, user);
      if (p === '/api/queue/leave' && m === 'POST') return handleQueueLeave(res, user);
      if (p === '/api/challenge' && m === 'POST') return handleChallengeCreate(req, res, user);
      if (p === '/api/challenge/respond' && m === 'POST') {
        const body = await readBody(req);
        return handleChallengeRespond(res, user, body, body.accept === true);
      }
      if (p === '/api/game/resign' && m === 'POST') {
        const body = await readBody(req);
        return handleOnlineResign(res, user, body);
      }
      if (p === '/api/game/move' && m === 'POST') {
        const body = await readBody(req);
        return handleOnlineMove(res, user, body.id, body.move || {});
      }
      return json(res, 404, { error: 'Unknown API route.' });
    }

    if (m === 'GET' && STATIC[p]) return serveStatic(res, STATIC[p][0], STATIC[p][1]);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    console.error('Request error:', e.message);
    try { json(res, 500, { error: 'Server error.' }); } catch (err) { /* ignore */ }
  }
});

/* Clean up old games once in a while */
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [id, g] of games) {
    const age = now - (g.endedAt || g.createdAt);
    if ((g.status === 'done' && age > 30 * 60000) || (g.status === 'pending' && age > 15 * 60000)) {
      games.delete(id); changed = true;
    }
  }
  for (let i = queue.length - 1; i >= 0; i--) {
    const u = findUser(queue[i]);
    if (!u || u.banned || !isOnline(queue[i])) { queue.splice(i, 1); changed = true; }
  }
  if (changed) broadcastLobby();
}, 60000).unref();

server.listen(PORT, HOST, () => {
  console.log('GrandArena listening on http://' + HOST + ':' + PORT);
  if (!ELEVEN_KEY) console.log('No ELEVENLABS_API_KEY set: coach uses the browser voice.');
});
