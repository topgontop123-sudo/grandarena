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
const BOT_ELO = { easy: 800, medium: 1200, hard: 1600 };
const START_COINS = 50;
const WIN_COINS = 20;
const DRAW_COINS = 5;
const DEFAULT_BAN_REASON = 'You broke the rules of GrandArena.';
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

/* Optional remote storage (Upstash Redis REST). Set UPSTASH_REDIS_REST_URL and
   UPSTASH_REDIS_REST_TOKEN so accounts and logins survive server restarts.
   Render's free disk is wiped on every restart or deploy; remote storage fixes that. */
/* Read a setting from the environment and clean common copy-paste problems. */
function envClean(name) {
  let v = process.env[name];
  if (typeof v !== 'string') return '';
  return v.trim().replace(/^["']|["']$/g, '').trim();
}
/* Accept the standard Upstash names and a few common spellings. The owner can also
   save the two values in the Admin tab; those are used if the Render values are missing. */
let KV_URL = '', KV_TOKEN = '';
function kvClean(v) { return String(v || '').trim().replace(/^["']|["']$/g, '').trim(); }
function kvNormalizeUrl(v) {
  let u = kvClean(v);
  if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
function refreshKvConfig() {
  const envUrl = envClean('UPSTASH_REDIS_REST_URL') || envClean('UPSTASH_REDIS_URL') || envClean('REDIS_REST_URL') || envClean('UPSTASH_URL');
  const envToken = envClean('UPSTASH_REDIS_REST_TOKEN') || envClean('UPSTASH_REDIS_TOKEN') || envClean('UPSTASH_TOKEN') || envClean('REDIS_REST_TOKEN');
  const siteUrl = db.settings && db.settings.kvUrl ? db.settings.kvUrl : '';
  const siteToken = db.settings && db.settings.kvToken ? db.settings.kvToken : '';
  KV_URL = kvNormalizeUrl(siteUrl || envUrl);
  KV_TOKEN = kvClean(siteToken || envToken);
}
refreshKvConfig();
const KV_KEY = 'grandarena:db';
/* Names only (never values) of any database-like env vars, to help the owner debug setup. */
function kvEnvNames() {
  return Object.keys(process.env).filter(k => /upstash|redis|kv|database/i.test(k)).sort();
}
let kvBusy = false, kvDirty = false, kvLoaded = false, kvRetry = null;
function kvConfigured() { return !!(KV_URL && KV_TOKEN); }
async function kvGet() {
  const r = await fetch(KV_URL + '/get/' + encodeURIComponent(KV_KEY), { headers: { Authorization: 'Bearer ' + KV_TOKEN } });
  if (!r.ok) throw new Error('remote get failed (' + r.status + ')');
  const j = await r.json();
  return typeof j.result === 'string' ? j.result : null;
}
async function kvSet(text) {
  const r = await fetch(KV_URL + '/set/' + encodeURIComponent(KV_KEY), {
    method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'text/plain' }, body: text
  });
  if (!r.ok) throw new Error('remote set failed (' + r.status + ')');
}
function pushRemote() {
  if (!kvConfigured() || !kvLoaded) return;
  kvDirty = true;
  if (kvBusy) return;
  kvBusy = true;
  (async function () {
    while (kvDirty) {
      kvDirty = false;
      try { await kvSet(JSON.stringify(db)); }
      catch (e) { console.error('Could not save to remote storage:', e.message); }
    }
    kvBusy = false;
  })();
}
/* Keep accounts that exist only in this server's copy (for example, signups made
   during a short network outage). The cloud copy wins for accounts that exist in both. */
function mergeDb(remote, local) {
  const out = Object.assign({ users: [], sessions: {}, nextId: 1, settings: {} }, remote);
  if (!out.settings || typeof out.settings !== 'object') out.settings = {};
  /* Keep the database URL/token saved on this server so cloud save stays on after a load. */
  const localSettings = (local && local.settings) || {};
  if (localSettings.kvUrl) out.settings.kvUrl = localSettings.kvUrl;
  if (localSettings.kvToken) out.settings.kvToken = localSettings.kvToken;
  if (!Array.isArray(out.users)) out.users = [];
  if (!out.sessions || typeof out.sessions !== 'object') out.sessions = {};
  const emails = new Set(out.users.map(u => String(u.email || '').toLowerCase()));
  const ids = new Set(out.users.map(u => u.id));
  for (const u of (local && local.users) || []) {
    const em = String(u.email || '').toLowerCase();
    if (!emails.has(em) && !ids.has(u.id)) { out.users.push(u); emails.add(em); ids.add(u.id); }
  }
  for (const t of Object.keys((local && local.sessions) || {})) if (!out.sessions[t]) out.sessions[t] = local.sessions[t];
  let maxId = Number(out.nextId) || 1;
  for (const u of out.users) if ((u.id || 0) + 1 > maxId) maxId = u.id + 1;
  out.nextId = maxId;
  return out;
}
async function loadRemote() {
  if (!kvConfigured()) return;
  try {
    const text = await kvGet();
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    }
    if (parsed && Array.isArray(parsed.users)) {
      db = mergeDb(parsed, db);
      for (const u of db.users) { if (typeof u.coins !== 'number') u.coins = START_COINS; if (!Array.isArray(u.items)) u.items = []; }
      refreshKvConfig();
      kvLoaded = true;
      if (kvRetry) { clearInterval(kvRetry); kvRetry = null; }
      console.log('Loaded ' + db.users.length + ' accounts from remote storage.');
      pushRemote();
      return;
    }
    kvLoaded = true;
    if (kvRetry) { clearInterval(kvRetry); kvRetry = null; }
    await kvSet(JSON.stringify(db));
    console.log('Remote storage was empty: saved current accounts there.');
  } catch (e) {
    console.error('Could not load remote storage:', e.message, '- will retry. Local changes are kept until then.');
    /* Do not overwrite the cloud copy until it has loaded once. Retry every 5 seconds. */
    if (!kvRetry) kvRetry = setInterval(function () { loadRemote(); }, 5000);
  }
}

function saveDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('Could not save data file:', e.message); }
  pushRemote();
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
/* The bare name "Jay" belongs to the owner. Names like Jay432 are fine. */
const RESERVED_NAMES = ['jay'];
function nameReserved(name) { return RESERVED_NAMES.includes(String(name || '').trim().toLowerCase()); }
/* ------------------------------------------------------------------ */
/* Coins, hats and the daily shop                                      */
/* ------------------------------------------------------------------ */
const ITEMS = [
  { id: 'cap', name: 'Cool Cap', emoji: '🧢', price: 40, desc: 'A simple cap. Every pawn looks faster with it.' },
  { id: 'bow', name: 'Pink Bow', emoji: '🎀', price: 35, desc: 'Small, sweet and very stylish.' },
  { id: 'flower', name: 'Flower Crown', emoji: '🌸', price: 50, desc: 'A spring crown for your pieces.' },
  { id: 'sunhat', name: 'Sun Hat', emoji: '👒', price: 55, desc: 'Ready for a sunny day at the board.' },
  { id: 'mushroom', name: 'Mushroom Cap', emoji: '🍄', price: 60, desc: 'A funny toadstool hat. The pawns love it.' },
  { id: 'helmet', name: 'Tiny Helmet', emoji: '⛑️', price: 65, desc: 'Safety first, even for your king.' },
  { id: 'grad', name: 'Grad Cap', emoji: '🎓', price: 70, desc: 'For the smartest piece on the board.' },
  { id: 'shades', name: 'Cool Shades', emoji: '😎', price: 75, desc: 'Too cool to lose. Maybe.' },
  { id: 'tophat', name: 'Top Hat', emoji: '🎩', price: 80, desc: 'A classic fancy hat.' },
  { id: 'tank', name: 'Army Helmet', emoji: '🪖', price: 85, desc: 'Your pieces mean business.' },
  { id: 'pumpkin', name: 'Pumpkin Head', emoji: '🎃', price: 90, desc: 'Spooky and playful. Boo!' },
  { id: 'star', name: 'Star Halo', emoji: '⭐', price: 100, desc: 'A bright star above every piece.' },
  { id: 'crown', name: 'Royal Crown', emoji: '👑', price: 150, desc: 'The grand hat. True GrandArena style.' },
  { id: 'fire', name: 'Flame Crown', emoji: '🔥', price: 130, desc: 'Your pieces are on fire. Hot streak!' },
  { id: 'gem', name: 'Diamond', emoji: '💎', price: 200, desc: 'The rarest and shiniest hat in the shop.' }
];
const SHOP_SIZE = 5;
function itemById(id) { return ITEMS.find(i => i.id === id) || null; }
function dayKey(d) { d = d || new Date(); return d.toISOString().slice(0, 10); }
function daySeed(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function shopRng(seed) {
  let t = seed;
  return function () {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
/* Same shop for everyone on the same day. It changes at midnight UTC. */
function shopFor(day) {
  const r = shopRng(daySeed('grandarena-shop-' + day));
  const pool = ITEMS.slice().sort((a, b) => a.id.localeCompare(b.id));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    const t = pool[i]; pool[i] = pool[j]; pool[j] = t;
  }
  return pool.slice(0, SHOP_SIZE).map(i => i.id);
}
function msToNextShop() {
  const n = new Date();
  return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1) - Date.now();
}
function coinsOf(u) { return isOwner(u) ? -1 : (u.coins || 0); }
/* Give old accounts their starting coins and item list once. */
for (const u of db.users) {
  if (typeof u.coins !== 'number') u.coins = START_COINS;
  if (!Array.isArray(u.items)) u.items = [];
}

function publicUser(u) {
  const it = u.equipped && itemById(u.equipped);
  return { id: u.id, name: u.name, elo: u.elo, wins: u.wins, losses: u.losses, draws: u.draws, owner: isOwner(u), banned: !!u.banned, hat: it ? it.emoji : '' };
}
function selfUser(u) {
  /* salt and hash let the browser keep a backup of its own account, so a wipe does not lose it. */
  return Object.assign(publicUser(u), { email: u.email, salt: u.salt, hash: u.hash, coins: coinsOf(u), items: Array.isArray(u.items) ? u.items.slice() : [], equipped: u.equipped || null });
}
function authUser(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = token && db.sessions[token];
  if (!s) return null;
  /* Sessions do not time out. A login stays until the user logs out or is banned. */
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
    result: g.result || null, reason: g.reason || null, eloDelta: g.eloDelta || null,
    coinsEarned: g.coinDelta ? (viewerId === g.whiteId ? g.coinDelta.white : g.coinDelta.black) : 0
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
  /* Real online games pay coins. The owner has unlimited coins already. */
  const coins = { white: 0, black: 0 };
  const mult = eventIsLive() && db.settings.event.doubleCoins ? 2 : 1;
  if (!isOwner(w)) coins.white = (result === 'white' ? WIN_COINS : result === 'draw' ? DRAW_COINS : 0) * mult;
  if (!isOwner(b)) coins.black = (result === 'black' ? WIN_COINS : result === 'draw' ? DRAW_COINS : 0) * mult;
  w.coins = (w.coins || 0) + coins.white;
  b.coins = (b.coins || 0) + coins.black;
  g.coinDelta = coins;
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
  if (nameReserved(name) && email !== OWNER_EMAIL) return json(res, 400, { error: 'The name Jay belongs to the owner. Add a number or letters, like Jay432.' });
  if (findUserByEmail(email)) return json(res, 409, { error: 'An account with this email already exists. Log in instead.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: db.nextId++, email, name, salt, hash: hashPassword(password, salt),
    elo: START_ELO, wins: 0, losses: 0, draws: 0, coins: START_COINS, items: [], equipped: null, createdAt: Date.now()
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
  if (user.banned) {
    const reason = user.banReason || DEFAULT_BAN_REASON;
    return json(res, 403, { error: 'This account is banned. ' + reason, banned: true, reason: reason });
  }
  const token = makeSession(user.id);
  saveDB();
  json(res, 200, { token, user: selfUser(user) });
}

/* Put an account back after the server lost its data (for example a Render restart).
   The browser sends the backup it kept of its own account. Restore only works when
   no account with that email exists on the server right now. */
async function handleRestore(req, res) {
  const ip = req.socket.remoteAddress || 'ip';
  if (limited(ip, 'restore', 40, 60000)) return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const name = String(body.name || '').trim();
  const salt = String(body.salt || '');
  const hash = String(body.hash || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || name.length < 2 || name.length > 18) return json(res, 400, { error: 'Bad backup.' });
  if (!/^[0-9a-f]{16,64}$/.test(salt) || !/^[0-9a-f]{64,128}$/.test(hash)) return json(res, 400, { error: 'Bad backup.' });
  if (nameReserved(name) && email !== OWNER_EMAIL) return json(res, 400, { error: 'Bad name.' });
  if (findUserByEmail(email)) return json(res, 409, { error: 'Account already exists.' });
  const num = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const items = Array.isArray(body.items) ? body.items.filter(id => typeof id === 'string' && itemById(id)).slice(0, ITEMS.length) : [];
  const eq = (typeof body.equipped === 'string' && itemById(body.equipped)) ? body.equipped : null;
  const user = {
    id: db.nextId++, email, name, salt, hash,
    elo: num(body.elo, 100, 3000, START_ELO), wins: num(body.wins, 0, 100000, 0), losses: num(body.losses, 0, 100000, 0), draws: num(body.draws, 0, 100000, 0),
    coins: num(body.coins, 0, 1000000, START_COINS), items, equipped: eq, createdAt: Date.now()
  };
  db.users.push(user);
  const token = makeSession(user.id);
  saveDB();
  return json(res, 200, { token, user: selfUser(user), restored: true });
}

/* Owner password reset. Works only when OWNER_RESET_KEY is set on the server (Render env). */
async function handleOwnerReset(req, res) {
  const key = process.env.OWNER_RESET_KEY || '';
  if (!key) return json(res, 501, { error: 'Owner reset is off. Add OWNER_RESET_KEY in the server settings first.' });
  const ip = req.socket.remoteAddress || 'ip';
  if (limited(ip, 'ownerreset', 10, 60000)) return json(res, 429, { error: 'Too many attempts. Wait a minute.' });
  const body = await readBody(req);
  const give = String(body.key || '');
  const a = Buffer.from(key), b = Buffer.from(give);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 403, { error: 'Wrong reset key.' });
  const newPass = String(body.newPassword || '');
  if (newPass.length < 6) return json(res, 400, { error: 'New password must be at least 6 characters.' });
  let u = findUserByEmail(OWNER_EMAIL);
  const salt = crypto.randomBytes(16).toString('hex');
  if (!u) {
    u = { id: db.nextId++, email: OWNER_EMAIL, name: 'Jay', salt: salt, hash: hashPassword(newPass, salt), elo: START_ELO, wins: 0, losses: 0, draws: 0, coins: START_COINS, items: [], equipped: null, createdAt: Date.now() };
    db.users.push(u);
  } else {
    u.salt = salt; u.hash = hashPassword(newPass, salt);
  }
  for (const t of Object.keys(db.sessions)) if (db.sessions[t].userId === u.id) delete db.sessions[t];
  saveDB();
  return json(res, 200, { ok: true, email: OWNER_EMAIL });
}

/* Bot games are practice. No Elo, no coins, no win/loss record. */
async function handleBotResult(req, res, user) {
  const body = await readBody(req);
  const outcome = ['win', 'loss', 'draw'].includes(body.outcome) ? body.outcome : null;
  if (!outcome) return json(res, 400, { error: 'Bad outcome.' });
  json(res, 200, { user: selfUser(user), delta: 0, before: user.elo, after: user.elo, casual: true });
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
  if (pauseState().paused) return json(res, 409, { error: pauseState().text || 'Games are paused by the owner. Wait a moment.' });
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

/* ------------------------------------------------------------------ */
/* Live events (owner starts them, everyone sees them at once)         */
/* ------------------------------------------------------------------ */
const EVENT_TYPES = ['meteor', 'storm', 'invasion', 'pieces', 'quake', 'goldrush', 'fireworks', 'disco'];
const EVENT_DEFAULT_TITLES = {
  meteor: 'The Meteor', storm: 'The Storm', invasion: 'The Invasion', pieces: 'The Pieces Awake',
  quake: 'The Quake', goldrush: 'Gold Rush', fireworks: 'Fireworks Night', disco: 'Disco Night'
};
const EVENT_LIVE_MS = 120 * 1000;
const eventTimers = [];
function clearEventTimers() { while (eventTimers.length) clearTimeout(eventTimers.pop()); }
function publicEvent() {
  const ev = db.settings.event;
  if (!ev) return null;
  const now = Date.now();
  if (now >= ev.endsAt) return null;
  return {
    id: ev.id, title: ev.title, type: EVENT_TYPES.includes(ev.type) ? ev.type : 'meteor',
    phase: now < ev.startsAt ? 'countdown' : 'live',
    createdAt: ev.createdAt || 0, startsAt: ev.startsAt, endsAt: ev.endsAt, doubleCoins: !!ev.doubleCoins
  };
}
/* The season mark stays after the event: the world is changed. */
function publicSeason() {
  const s = db.settings.season;
  return s && s.title ? { title: s.title, type: EVENT_TYPES.includes(s.type) ? s.type : 'meteor' } : null;
}
function eventIsLive() {
  const ev = db.settings.event;
  if (!ev) return false;
  const now = Date.now();
  return now >= ev.startsAt && now < ev.endsAt;
}
function broadcastEvent() {
  const ev = publicEvent();
  const season = publicSeason();
  for (const userId of sse.keys()) toUser(userId, 'event', { event: ev, season: season });
}
/* The moment the event goes live, the world changes: a new season starts. */
function eventGoLive() {
  const ev = db.settings.event;
  if (!ev || ev.gifted) return;
  ev.gifted = true;
  db.settings.season = { title: ev.title, type: ev.type, at: Date.now() };
  saveDB();
}
function stopEvent() {
  clearEventTimers();
  delete db.settings.event;
  saveDB();
  broadcastEvent();
}
/* Set the timers again after a restart so a planned event still runs. */
function scheduleEvent() {
  clearEventTimers();
  const ev = db.settings.event;
  if (!ev) return;
  const now = Date.now();
  if (now >= ev.endsAt) { delete db.settings.event; saveDB(); return; }
  if (now < ev.startsAt) {
    eventTimers.push(setTimeout(function () { eventGoLive(); broadcastEvent(); }, ev.startsAt - now));
  } else if (!ev.gifted) {
    eventGoLive();
  }
  eventTimers.push(setTimeout(function () { stopEvent(); }, ev.endsAt - now));
}

/* Global pause: the owner freezes every online game for a moment. */
function pauseState() {
  const p = db.settings.pause;
  return p && p.paused ? { paused: true, text: p.text || '', at: p.at || 0 } : { paused: false, text: '', at: 0 };
}
function broadcastPause() {
  const p = pauseState();
  for (const userId of sse.keys()) toUser(userId, 'pause', p);
}
function setPaused(on, text) {
  if (on) db.settings.pause = { paused: true, text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160), at: Date.now() };
  else delete db.settings.pause;
  saveDB();
  broadcastPause();
}
/* Owner music: play a song for everyone on the site. */
function publicMusic() {
  const m = db.settings.music;
  if (!m || !m.kind) return null;
  const out = { id: m.id, kind: m.kind, title: m.title || '', startedAt: m.startedAt || 0 };
  if (m.kind === 'audio') out.src = m.src || '';
  else out.embedUrl = m.embedUrl || '';
  return out;
}
function broadcastMusic() {
  const m = publicMusic();
  for (const userId of sse.keys()) toUser(userId, 'music', { music: m });
}
function stopMusic() {
  delete db.settings.music;
  saveDB();
  broadcastMusic();
}
/* A YouTube or Spotify link, or a direct audio file link. */
function musicFromLink(text) {
  const t = String(text || '').trim();
  let m = t.match(/(?:youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  if (m) return { kind: 'youtube', embedUrl: 'https://www.youtube-nocookie.com/embed/' + m[1] + '?autoplay=1&rel=0', title: 'YouTube video' };
  m = t.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|episode)\/([A-Za-z0-9]+)/);
  if (m) return { kind: 'spotify', url: t, embedUrl: 'https://open.spotify.com/embed/' + m[1] + '/' + m[2] + '?utm_source=generator', title: 'Spotify ' + m[1] };
  if (/^https?:\/\/[^\s]+\.(mp3|wav|ogg|m4a)(\?[^\s]*)?$/i.test(t)) return { kind: 'audio', src: t, title: 'Audio track' };
  return null;
}
/* Look up the first YouTube result for a song name (no API key needed). */
async function searchYouTube(text) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch('https://www.youtube.com/results?search_query=' + encodeURIComponent(text) + '&hl=en', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: ctl.signal
    });
    if (!r.ok) return null;
    const html = await r.text();
    const idm = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
    if (!idm) return null;
    let title = text;
    const tm = html.match(/"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.){2,160})"/);
    if (tm) {
      try {
        title = JSON.parse('"' + tm[1] + '"');
      } catch (e) { title = tm[1]; }
    }
    return { kind: 'youtube', embedUrl: 'https://www.youtube-nocookie.com/embed/' + idm[1] + '?autoplay=1&rel=0', title: String(title).slice(0, 80) };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
/* Spotify oEmbed gives the real song name for a Spotify link. */
async function spotifyTitle(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(url), { signal: ctl.signal });
    if (!r.ok) return '';
    const j = await r.json();
    return j && j.title ? String(j.title).slice(0, 80) : '';
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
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
/* ------------------------------------------------------------------ */
/* Email (Brevo or Mailjet). Set the keys in env or in Admin.          */
/* Mailjet is a free option that needs no phone number.                */
/* ------------------------------------------------------------------ */
function mailProvider() {
  const p = db.settings.mailProvider;
  if (p === 'mailjet' || p === 'brevo') return p;
  if (db.settings.mailSecret || process.env.MAILJET_SECRET_KEY) return 'mailjet';
  if (db.settings.mailKey || process.env.BREVO_API_KEY) return 'brevo';
  return process.env.MAILJET_API_KEY ? 'mailjet' : 'brevo';
}
function mailConfig() {
  const provider = mailProvider();
  return {
    provider: provider,
    key: db.settings.mailKey || (provider === 'mailjet' ? (process.env.MAILJET_API_KEY || '') : (process.env.BREVO_API_KEY || '')),
    secret: db.settings.mailSecret || process.env.MAILJET_SECRET_KEY || '',
    from: db.settings.mailFrom || process.env.MAIL_FROM || ''
  };
}
async function sendEmail(to, subject, text) {
  const cfg = mailConfig();
  if (cfg.provider === 'mailjet' && (!cfg.key || !cfg.secret || !cfg.from)) {
    return { sent: false, error: 'Email is not set up yet. Add your Mailjet API key, secret key and sender email in the Admin tab.' };
  }
  if (cfg.provider !== 'mailjet' && (!cfg.key || !cfg.from)) {
    return { sent: false, error: 'Email is not set up yet. Add a Brevo key and sender email in the Admin tab.' };
  }
  try {
    if (cfg.provider === 'mailjet') {
      const trySend = async (keyVal, secVal) => {
        const r = await fetch('https://api.mailjet.com/v3.1/send', {
          method: 'POST',
          headers: {
            'Authorization': 'Basic ' + Buffer.from(keyVal + ':' + secVal).toString('base64'),
            'Content-Type': 'application/json', 'Accept': 'application/json'
          },
          body: JSON.stringify({
            Messages: [{
              From: { Email: cfg.from, Name: 'GrandArena' },
              To: [{ Email: String(to) }],
              Subject: subject,
              TextPart: text
            }]
          })
        });
        let j = {};
        try { j = await r.json(); } catch (e) { /* not json */ }
        return { r: r, j: j };
      };
      let res1 = await trySend(cfg.key, cfg.secret);
      let ok = res1.r.ok && res1.j && Array.isArray(res1.j.Messages) && res1.j.Messages[0] && res1.j.Messages[0].Status === 'success';
      /* If the two keys were pasted the wrong way round, try the other order once. */
      if (!ok && res1.r.status === 401 && cfg.key && cfg.secret && cfg.key !== cfg.secret) {
        const res2 = await trySend(cfg.secret, cfg.key);
        const ok2 = res2.r.ok && res2.j && Array.isArray(res2.j.Messages) && res2.j.Messages[0] && res2.j.Messages[0].Status === 'success';
        if (ok2) {
          db.settings.mailKey = cfg.secret;
          db.settings.mailSecret = cfg.key;
          saveDB();
          res1 = res2;
          ok = true;
        }
      }
      if (!ok) {
        const j = res1.j || {};
        const m = j && Array.isArray(j.Messages) ? j.Messages[0] : null;
        let msg = 'Email service error ' + res1.r.status;
        if (m && m.Errors && m.Errors[0] && m.Errors[0].ErrorMessage) msg = String(m.Errors[0].ErrorMessage).slice(0, 200);
        else if (j && j.ErrorMessage) msg = String(j.ErrorMessage).slice(0, 200);
        if (/sender/i.test(msg)) msg += ' Check that the sender email is a validated sender in your Mailjet account.';
        if (res1.r.status === 401) msg += ' Check both Mailjet keys: copy the API Key into the first box and the Secret Key into the second box from Mailjet > API Key Management. Create a new API key if it still fails.';
        return { sent: false, error: msg };
      }
      return { sent: true };
    }
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': cfg.key, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ sender: { name: 'GrandArena', email: cfg.from }, to: [{ email: String(to) }], subject: subject, textContent: text })
    });
    if (!r.ok) {
      let msg = 'Email service error ' + r.status;
      try { const j = await r.json(); if (j && j.message) msg = String(j.message).slice(0, 200); } catch (e) { /* not json */ }
      return { sent: false, error: msg };
    }
    return { sent: true };
  } catch (e) {
    return { sent: false, error: 'Could not reach the email service.' };
  }
}

/* Ban, unban and kick. A ban logs the player out, tells them why, and sends an email. */
async function applyBan(target, reason) {
  target.banned = true;
  target.bannedAt = Date.now();
  target.banReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) || DEFAULT_BAN_REASON;
  const qi = queue.indexOf(target.id);
  if (qi >= 0) queue.splice(qi, 1);
  for (const t of Object.keys(db.sessions)) if (db.sessions[t].userId === target.id) delete db.sessions[t];
  const set = sse.get(target.id);
  if (set) {
    for (const r of set) { try { sendSSE(r, 'banned', { reason: target.banReason }); r.end(); } catch (e) { /* ignore */ } }
    sse.delete(target.id);
  }
  saveDB();
  broadcastLobby();
  const text = 'Hi ' + target.name + ',\n\nYour GrandArena account was banned by the owner.\n\nReason: ' + target.banReason +
    '\n\nYou can no longer log in or play with this account. If you think this is a mistake, contact the owner.\n\n- GrandArena';
  return sendEmail(target.email, 'Your GrandArena account was banned', text);
}
function applyUnban(target) {
  target.banned = false;
  delete target.banReason;
  delete target.bannedAt;
  saveDB();
  broadcastLobby();
}
function kickUser(target) {
  const qi = queue.indexOf(target.id);
  if (qi >= 0) queue.splice(qi, 1);
  for (const t of Object.keys(db.sessions)) if (db.sessions[t].userId === target.id) delete db.sessions[t];
  const set = sse.get(target.id);
  if (set) {
    for (const r of set) { try { sendSSE(r, 'kicked', {}); r.end(); } catch (e) { /* ignore */ } }
    sse.delete(target.id);
  }
  saveDB();
  broadcastLobby();
}
async function handleBan(res, user, body) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can ban players.' });
  const target = findUser(Number(body.userId));
  if (!target) return json(res, 404, { error: 'Player not found.' });
  if (target.id === user.id) return json(res, 400, { error: 'You cannot ban yourself.' });
  if (isOwner(target)) return json(res, 400, { error: 'The owner account cannot be banned.' });
  if (!body.banned) {
    applyUnban(target);
    return json(res, 200, { ok: true, user: publicUser(target), emailSent: false });
  }
  const mail = await applyBan(target, body.reason);
  json(res, 200, { ok: true, user: publicUser(target), emailSent: !!mail.sent, emailError: mail.error || '' });
}

/* ------------------------------------------------------------------ */
/* Owner commands (typed in Admin)                                     */
/* ------------------------------------------------------------------ */
function findPlayer(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) { const u = findUser(Number(q)); if (u) return u; }
  const l = q.toLowerCase();
  return db.users.find(u => u.name.toLowerCase() === l)
    || db.users.find(u => u.email === l)
    || db.users.find(u => u.name.toLowerCase().startsWith(l))
    || null;
}
const CMD_HELP = [
  'COINS & PLAYERS',
  '/coins <player|all> <amount>   give or take coins (use a minus number to take)',
  '/elo <player> <rating>         set a player Elo, e.g. /elo Bob 1200',
  '/resetelo <player>             set Elo back to 1000',
  '/rename <player> <new name>    change a player name',
  '/users                         list players and coins',
  '/emails                        list every account email (works for offline players too)',
  '',
  'OWNER POWERS',
  '/pause [text]                  freeze every online game now (your text shows on screen)',
  '/resume                        let everyone play again',
  '/music <song name or link>    play a song for everyone (YouTube search, YouTube link or Spotify link)',
  '/music stop                   stop the music for everyone',
  '/announce <text>               post a public announcement',
  '/clear                         take down the announcement',
  '/ban <player> [reason]         ban a player and email them the reason',
  '/unban <player>                let a player back in',
  '/kick <player>                 log a player out (no ban)',
  '',
  'LIVE EVENTS (no countdown: they just happen)',
  '/event <type> <title>          start an event right now, e.g. /event quake The Earth Shakes',
  '/event <type> <seconds> <title>  start one after a countdown, e.g. /event pieces 30 The Pieces Awake',
  '/event random <title>          pick a random type',
  '/event stop                    end the live event now',
  '/event                         show what is running and list the types',
  'Types: pieces, meteor, storm, invasion, quake, goldrush, fireworks, disco',
  'An event lasts 2 minutes. The board spins, online wins pay double coins, and the title becomes the new season badge.',
  '',
  '/help or /cmds                 show this list'
].join('\n');
function cmdArgs(rest) {
  const m = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  return m ? { first: m[1], tail: (m[2] || '').trim() } : { first: '', tail: '' };
}
async function handleAdminCommand(req, res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can run commands.' });
  const body = await readBody(req);
  const raw = String(body.text || '').trim().replace(/^\//, '');
  if (!raw) return json(res, 400, { error: 'Type a command. Try /help.' });
  const sp = raw.search(/\s/);
  const cmd = (sp < 0 ? raw : raw.slice(0, sp)).toLowerCase();
  const rest = sp < 0 ? '' : raw.slice(sp).trim();
  const { first, tail } = cmdArgs(rest);
  const needPlayer = () => findPlayer(first);
  let out = '';
  try {
    if (cmd === 'help' || cmd === 'cmds' || cmd === 'commands') out = CMD_HELP;
    else if (cmd === 'pause') {
      setPaused(true, rest);
      out = rest ? 'All games are paused. Message on screen: ' + rest : 'All games are paused. Type /resume to let everyone play again.';
    } else if (cmd === 'resume') {
      if (!pauseState().paused) out = 'Games are not paused.';
      else { setPaused(false); out = 'All games are running again.'; }
    } else if (cmd === 'music' || cmd === 'song') {
      if (!rest || first === 'status') {
        const m = publicMusic();
        out = (m ? 'Now playing for everyone: ' + m.title + ' (' + m.kind + ')' : 'No music playing.') +
          '\nUse: /music <song name or YouTube/Spotify link>\nExamples: /music never gonna give you up   /music https://youtu.be/dQw4w9WgXcQ   /music https://open.spotify.com/track/...\nStop it with /music stop';
      } else if (first.toLowerCase() === 'stop' || first.toLowerCase() === 'off') {
        if (!db.settings.music) throw new Error('No music is playing.');
        stopMusic();
        out = 'Music stopped for everyone.';
      } else {
        const link = musicFromLink(rest);
        const src = link || await searchYouTube(rest);
        if (!src) throw new Error('Could not find that song. Try a YouTube or Spotify link, or another song name.');
        if (src.kind === 'spotify' && src.url) {
          const real = await spotifyTitle(src.url);
          if (real) src.title = real;
        }
        db.settings.music = {
          id: crypto.randomBytes(4).toString('hex'), kind: src.kind,
          embedUrl: src.embedUrl || '', src: src.src || '', title: src.title || 'Song', startedAt: Date.now()
        };
        saveDB(); broadcastMusic();
        out = 'Now playing for everyone: ' + db.settings.music.title + '\nIt plays on every screen until you type /music stop. (Browsers may need one click on play at first.)';
      }
    } else if (cmd === 'emails') {
      out = db.users.slice().sort((a, b) => (a.name || '').localeCompare(b.name || '')).map(u =>
        '#' + u.id + ' ' + u.name + ' <' + (u.email || '') + '>' + (isOwner(u) ? ' (owner)' : '') + (u.banned ? ' (BANNED)' : '') + (isOnline(u.id) ? ' (online)' : ' (offline)')
      ).join('\n') || 'No accounts yet.';
    } else if (cmd === 'users') {
      out = db.users.slice().sort((a, b) => (a.name || '').localeCompare(b.name || '')).map(u => {
        const tags = [];
        if (isOwner(u)) tags.push('owner');
        if (u.banned) tags.push('BANNED');
        if (isOnline(u.id)) tags.push('online');
        return '#' + u.id + ' ' + u.name + ' - ' + u.elo + ' Elo, ' + (isOwner(u) ? 'unlimited' : (u.coins || 0)) + ' coins' + (tags.length ? ' (' + tags.join(', ') + ')' : '');
      }).join('\n') || 'No players yet.';
    } else if (cmd === 'announce') {
      if (!rest) throw new Error('Use /announce <text>.');
      const text = rest.replace(/\s+/g, ' ').slice(0, 300);
      db.settings.announcement = text; saveDB(); broadcastAnnounce();
      out = 'Announcement posted.';
    } else if (cmd === 'clear') {
      db.settings.announcement = ''; saveDB(); broadcastAnnounce();
      out = 'Announcement taken down.';
    } else if (cmd === 'event') {
      if (!rest || first === 'help' || first === 'status' || first === 'list') {
        const p = publicEvent();
        const list = 'Event types:\n  pieces    the chess pieces wake up, hop off the board and charge at the screen\n  meteor    a giant meteor falls from the sky and hits the site\n  storm     the sky turns black and a storm hits with lightning\n  invasion  a giant chess army marches in and takes the board\n  quake     the ground shakes and rocks fall on the board\n  goldrush  gold coins rain from the sky\n  fireworks fireworks light up the night sky\n  disco     the whole board turns into a disco\nUse: /event <type> <title> to start one right now (no countdown).\nOr: /event <type> <seconds> <title> to add a countdown.\nOr: /event random <title> to pick a random type.\nExample: /event quake The Earth Shakes\nThe show is live for 2 minutes. During it, the board spins every 8 seconds and online wins pay double coins. The title becomes the new season badge for everyone.';
        if (!p) out = 'No event now.\n' + list;
        else {
          out = 'Event "' + p.title + '" (' + p.type + ') is ' + (p.phase === 'countdown' ? 'counting down. Starts in ' + Math.ceil((p.startsAt - Date.now()) / 1000) + ' seconds.' : 'LIVE. Ends in ' + Math.ceil((p.endsAt - Date.now()) / 1000) + ' seconds.') + '\n' + list;
        }
      } else if (first.toLowerCase() === 'stop') {
        if (!db.settings.event) throw new Error('No event is running.');
        stopEvent();
        out = 'Event stopped.';
      } else {
        const m = rest.replace(/^start\s+/i, '').match(/^(\w+)(?:\s+([\s\S]+))?$/);
        if (!m) throw new Error('Use /event <type> [seconds] <title>. Types: ' + EVENT_TYPES.join(', ') + '.');
        let type = m[1].toLowerCase();
        if (type === 'random' || type === 'surprise') type = EVENT_TYPES[Math.floor(Math.random() * EVENT_TYPES.length)];
        if (!EVENT_TYPES.includes(type)) throw new Error('Unknown event type: ' + type + '. Types: ' + EVENT_TYPES.join(', ') + '.');
        let tail2 = (m[2] || '').trim();
        let cd = 0;
        const tm = tail2.match(/^(\d+)(?:\s+([\s\S]+))?$/);
        if (tm) { cd = parseInt(tm[1], 10); tail2 = (tm[2] || '').trim(); }
        else if (/^now\s+/i.test(tail2)) tail2 = tail2.replace(/^now\s+/i, '');
        if (tm && (cd < 3 || cd > 600)) throw new Error('Countdown must be 3 to 600 seconds. Leave it out to start right now.');
        const title = ((tail2 || EVENT_DEFAULT_TITLES[type] || type).replace(/\s+/g, ' ').trim().slice(0, 60)) || EVENT_DEFAULT_TITLES[type] || type;
        const now = Date.now();
        db.settings.event = {
          id: crypto.randomBytes(4).toString('hex'), title: title, type: type,
          createdAt: now, startsAt: now + cd * 1000, endsAt: now + cd * 1000 + EVENT_LIVE_MS,
          doubleCoins: true, gifted: false
        };
        saveDB(); scheduleEvent(); broadcastEvent();
        out = cd > 0
          ? 'Event "' + title + '" (' + type + ') starts in ' + cd + ' seconds.\nEveryone on the site sees the full-screen show, then the board spins and online wins pay double coins for 2 minutes.'
          : 'Event "' + title + '" (' + type + ') is LIVE right now!\nEveryone on the site sees the show, then the board spins and online wins pay double coins for 2 minutes.';
      }
    } else if (cmd === 'coins') {
      const amount = parseInt(tail, 10);
      if (!first || isNaN(amount) || amount === 0) throw new Error('Use /coins <player|all> <amount>.');
      if (first.toLowerCase() === 'all') {
        let n = 0;
        for (const u of db.users) { if (isOwner(u)) continue; u.coins = Math.max(0, (u.coins || 0) + amount); toUser(u.id, 'account', selfUser(u)); n += 1; }
        saveDB();
        out = (amount > 0 ? 'Gave ' : 'Took ') + Math.abs(amount) + ' coins ' + (amount > 0 ? 'to ' : 'from ') + n + ' players.';
      } else {
        const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
        if (isOwner(t)) throw new Error('The owner has unlimited coins.');
        t.coins = Math.max(0, (t.coins || 0) + amount); saveDB(); toUser(t.id, 'account', selfUser(t));
        out = t.name + ' now has ' + t.coins + ' coins.';
      }
    } else if (cmd === 'elo') {
      const n = parseInt(tail, 10);
      if (!first || isNaN(n) || n < 100 || n > 4000) throw new Error('Use /elo <player> <rating 100-4000>.');
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      t.elo = n; saveDB(); toUser(t.id, 'account', selfUser(t));
      out = t.name + ' is now ' + n + ' Elo.';
    } else if (cmd === 'resetelo') {
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      t.elo = START_ELO; saveDB(); toUser(t.id, 'account', selfUser(t));
      out = t.name + ' is back at ' + START_ELO + ' Elo.';
    } else if (cmd === 'rename') {
      const nm = tail.trim();
      if (!first || nm.length < 2 || nm.length > 18) throw new Error('Use /rename <player> <new name 2-18 characters>.');
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      if (nameReserved(nm) && !isOwner(t)) throw new Error('The name Jay belongs to the owner. Add a number or letters, like Jay432.');
      const old = t.name; t.name = nm; saveDB(); toUser(t.id, 'account', selfUser(t)); broadcastLobby();
      out = old + ' is now ' + nm + '.';
    } else if (cmd === 'ban') {
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      if (t.id === user.id) throw new Error('You cannot ban yourself.');
      if (isOwner(t)) throw new Error('The owner account cannot be banned.');
      const mail = await applyBan(t, tail || '');
      out = t.name + ' is banned. Reason: ' + t.banReason + (mail.sent ? '\nBan email sent to ' + t.email + '.' : '\nEmail was not sent: ' + mail.error);
    } else if (cmd === 'unban') {
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      applyUnban(t); out = t.name + ' is unbanned.';
    } else if (cmd === 'kick') {
      const t = needPlayer(); if (!t) throw new Error('Player not found: ' + first);
      if (t.id === user.id) throw new Error('You cannot kick yourself.');
      kickUser(t); out = t.name + ' was logged out.';
    } else {
      throw new Error('Unknown command: /' + cmd + '. Type /help.');
    }
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  json(res, 200, { ok: true, output: out });
}
/* Ban email settings (saved by the owner in Admin). */
function mailStatus(res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can change email settings.' });
  const cfg = mailConfig();
  json(res, 200, {
    provider: cfg.provider, from: db.settings.mailFrom || '',
    hasKey: !!cfg.key, hasSecret: !!cfg.secret,
    savedKey: !!db.settings.mailKey, savedSecret: !!db.settings.mailSecret
  });
}
async function handleAdminMailSave(req, res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can change email settings.' });
  const body = await readBody(req);
  const provider = String(body.provider || '').trim().toLowerCase();
  if (provider === 'brevo' || provider === 'mailjet') db.settings.mailProvider = provider;
  const key = String(body.key || '').trim();
  const secret = String(body.secret || '').trim();
  const from = String(body.from || '').trim().toLowerCase();
  if (body.clearKey) { delete db.settings.mailKey; delete db.settings.mailSecret; }
  if (key) db.settings.mailKey = key.slice(0, 200);
  if (secret) db.settings.mailSecret = secret.slice(0, 200);
  if (from) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) return json(res, 400, { error: 'Enter a valid sender email.' });
    db.settings.mailFrom = from;
  }
  saveDB();
  const cfg = mailConfig();
  json(res, 200, {
    ok: true, provider: cfg.provider, from: db.settings.mailFrom || '',
    hasKey: !!cfg.key, hasSecret: !!cfg.secret,
    savedKey: !!db.settings.mailKey, savedSecret: !!db.settings.mailSecret
  });
}

/* Send a test email to the owner so they can check the email setup. */
async function handleAdminMailTest(res, user) {
  if (!isOwner(user)) return json(res, 403, { error: 'Only the owner can test email settings.' });
  const cfg = mailConfig();
  if (!user.email) return json(res, 400, { error: 'The owner account has no email.' });
  const mail = await sendEmail(user.email, 'GrandArena email test', 'Hi ' + user.name + ',\n\nThis is a test email from GrandArena. Your ban emails are set up correctly.\n\n- GrandArena');
  json(res, 200, { sent: !!mail.sent, to: user.email, provider: cfg.provider, error: mail.error || '' });
}

/* Owner saves the Upstash URL and token in the Admin tab. */
async function handleAdminStorageSave(req, res, user) {
  /* After a server restart the site has no cloud settings; the saved owner browser
     can turn them back on. Once cloud save is set, only the owner can change it. */
  const claimable = !KV_URL && !KV_TOKEN && !(db.settings && (db.settings.kvUrl || db.settings.kvToken));
  if (!isOwner(user) && !claimable) return json(res, 403, { error: 'Only the owner can change cloud save settings.' });
  const body = await readBody(req);
  const url = kvNormalizeUrl(body.url);
  const token = kvClean(body.token);
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return json(res, 400, { error: 'Paste the Upstash REST URL. It starts with https:// and ends with upstash.io.' });
  if (!token) return json(res, 400, { error: 'Paste the Upstash REST token too.' });
  if (!/^https:\/\/[a-z0-9-]+\.upstash\.io$/i.test(url)) return json(res, 400, { error: 'That URL is not an Upstash REST URL.' });
  db.settings.kvUrl = url;
  db.settings.kvToken = token;
  kvLoaded = false;
  refreshKvConfig();
  saveDB();
  await loadRemote();
  json(res, 200, { ok: true, remote: !!(KV_URL && KV_TOKEN), loaded: kvLoaded, users: db.users.length });
}

/* ------------------------------------------------------------------ */
/* Daily shop                                                          */
/* ------------------------------------------------------------------ */
function handleShopGet(res, user) {
  const day = dayKey();
  const owned = Array.isArray(user.items) ? user.items : [];
  const items = shopFor(day).map(id => {
    const it = itemById(id);
    return { id: it.id, name: it.name, emoji: it.emoji, price: it.price, desc: it.desc, owned: owned.includes(it.id) };
  });
  const mine = owned.map(id => itemById(id)).filter(Boolean).map(it => ({ id: it.id, name: it.name, emoji: it.emoji }));
  json(res, 200, { day: day, items: items, owned: mine, equipped: user.equipped || null, coins: coinsOf(user), msLeft: msToNextShop() });
}
async function handleShopBuy(req, res, user) {
  const body = await readBody(req);
  const it = itemById(String(body.itemId || ''));
  if (!it) return json(res, 400, { error: 'Unknown item.' });
  if (!shopFor(dayKey()).includes(it.id)) return json(res, 400, { error: 'That item is not in the shop today.' });
  if (!Array.isArray(user.items)) user.items = [];
  if (user.items.includes(it.id)) return json(res, 409, { error: 'You already own this item.' });
  const owner = isOwner(user);
  if (!owner && (user.coins || 0) < it.price) return json(res, 400, { error: 'Not enough coins. Win online games against real players to earn coins.' });
  if (!owner) user.coins = (user.coins || 0) - it.price;
  user.items.push(it.id);
  const auto = !user.equipped;
  if (auto) user.equipped = it.id;
  saveDB();
  toUser(user.id, 'account', selfUser(user));
  json(res, 200, { ok: true, user: selfUser(user), autoEquipped: auto });
}
async function handleShopEquip(req, res, user) {
  const body = await readBody(req);
  const id = body.itemId ? String(body.itemId) : '';
  if (id) {
    if (!itemById(id)) return json(res, 400, { error: 'Unknown item.' });
    if (!(user.items || []).includes(id)) return json(res, 400, { error: 'Buy this item first.' });
    user.equipped = id;
  } else user.equipped = null;
  saveDB();
  toUser(user.id, 'account', selfUser(user));
  json(res, 200, { ok: true, user: selfUser(user) });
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

/* Coach chat: safe PG answers for players, free answers for the owner. Only in the main menu and bot games. */
const COACH_UNSAFE = /\b(fuck\w*|shit\w*|bitch\w*|cunt\w*|dick\w*|cock\w*|pussy\w*|asshole\w*|bastard\w*|ass|sex\w*|porn\w*|nude\w*|naked|rape\w*|kill\w*|murder\w*|suicid\w*|self.?harm\w*|drugs?|cocaine|meth|heroin|weed|alcohol|beer|vape\w*|gun\w*|weapon\w*|bomb\w*|hate\w*|racist\w*|nigger\w*|fag\w*|slut\w*|whore\w*)\b/i;
const COACH_BLOCK_REPLY = "Let's keep it clean and safe. Ask me about chess or GrandArena.";
const COACH_FAIL_REPLY = "Sorry, I could not think right now. Try again in a moment.";
function cleanCoachText(text) {
  return String(text || '').replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim().slice(0, 380);
}
async function geminiCoachChat(system, message) {
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const models = [process.env.GEMINI_MODEL || 'gemini-2.5-flash', 'gemini-2.0-flash'];
  for (const model of models) {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: message }] }],
        generationConfig: { maxOutputTokens: 500, temperature: 0.6 }
      }),
      signal: AbortSignal.timeout(20000)
    });
    if (r.ok) {
      const j = await r.json();
      const t = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts
        ? j.candidates[0].content.parts.map((p) => p.text || '').join(' ').trim() : '';
      if (t) return t;
    } else if (r.status !== 404) return '';
  }
  return '';
}
async function openaiCoachChat(system, message) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [{ role: 'system', content: system }, { role: 'user', content: message }],
      max_tokens: 180, temperature: 0.6
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) return '';
  const j = await r.json();
  return j && j.choices && j.choices[0] && j.choices[0].message ? (j.choices[0].message.content || '').trim() : '';
}
async function handleCoachChat(req, res, user) {
  const owner = isOwner(user);
  const ip = req.socket.remoteAddress || 'ip';
  if (!owner && limited(ip, 'coachchat', 30, 60000)) return json(res, 429, { error: 'Too many messages. Wait a minute.' });
  const body = await readBody(req);
  const message = String(body.message || '').trim().slice(0, 500);
  const mode = String(body.mode || '');
  if (mode === 'online' || mode === 'two') return json(res, 403, { error: 'I only talk in the main menu and in games against bots.' });
  if (!message) return json(res, 400, { error: 'Type or say something first.' });
  if (COACH_UNSAFE.test(message)) return json(res, 200, { text: owner ? "Let's keep it clean, Jay. Ask me something else." : COACH_BLOCK_REPLY, blocked: true });

  const facts = 'FACTS ABOUT GRANDARENA (only use these; never invent or guess): GrandArena is a chess game website made by Jay. Jay is the owner and creator of GrandArena. Jay is the only owner. Coach Jay is only a coach character in the game, NOT the owner. When someone asks who the owner is, say Jay. When someone asks who made GrandArena, say Jay made it. GrandArena is still in development. There is no known start year or founding date for GrandArena, so do not give one. If someone asks when it started or any other fact not listed here, say you do not know. GrandArena has: games against bots (Easy, Medium, Hard), online quick match against real players, pass and play with a friend on one device, an Elo leaderboard (everyone starts at 1000 Elo, wins cost nothing for bots, online wins give +20 coins, draws +5), Coach Jay who grades moves and gives hints, and a daily hat shop where you buy hats with coins (new shop every day at midnight UTC). The owner account shows the Owner tag and has unlimited coins. The site name is GrandArena. The coach on the site is also called Coach Jay, a character for the game. ';
  const system = owner
    ? 'You are Coach Jay, the chess coach in GrandArena. The user talking to you is Jay, the real owner and creator of GrandArena. You answer general questions only for Jay. He can ask you questions on any safe topic (chess, school, science, games, ideas, code, jokes and so on) and you must answer clearly and honestly from your own knowledge. ' + facts + 'When he asks about GrandArena, use only the facts. Never make up dates, history or numbers about GrandArena. RULES: keep every answer clean and family-friendly. Nothing explicit: no sexual content, no porn, no nudity, no swearing, no slurs, no hate, no violence or gore, no drugs, no self-harm, no illegal help. If Jay asks for anything explicit or unsafe, do not answer it; say kindly that you keep it clean and ask him to pick another topic. If a question is not about GrandArena, you may answer it from general knowledge. Keep replies short and clear, 1 to 4 sentences, under 70 words. Plain text only, no links.'
    : 'You are Coach Jay, a warm and friendly chess coach character in GrandArena, a chess game for young players. You are only the coach character. You are not the owner and not the creator of GrandArena. ' + facts + 'General questions on other topics are only answered for the owner Jay. You only answer questions about chess and GrandArena. If someone asks about any other topic, say kindly that you can only talk about chess and GrandArena. Reply in 1 or 2 short sentences, under 40 words, simple words. Everything you say MUST be family-friendly and PG: no swearing, no rude or adult topics, no violence, no scary content, no drugs or alcohol, no personal data, no links, no talk about other apps or websites. Never make up facts about GrandArena or about yourself. Plain text only.';
  let text = '';
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    try { text = await geminiCoachChat(system, message); } catch (e) { /* try next */ }
  } else if (process.env.OPENAI_API_KEY) {
    try { text = await openaiCoachChat(system, message); } catch (e) { /* try next */ }
  } else {
    const prompt = 'SYSTEM: ' + system + '\nUSER: ' + message + '\nCOACH: ';
    let waitMsg = false;
    for (let attempt = 0; attempt < 2 && !text; attempt++) {
      try {
        const url = 'https://text.pollinations.ai/' + encodeURIComponent(prompt) + '?model=openai';
        const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'Accept': 'text/plain' } });
        if (r.ok) {
          const t = await r.text();
          if (t && !/^\s*(error|too many|rate limit|queue|free limit)/i.test(t)) text = t;
        } else if (r.status === 402 || r.status === 429) { waitMsg = true; break; }
      } catch (e) { /* try again */ }
      if (!text && attempt < 1) await new Promise((res) => setTimeout(res, 2500));
    }
    if (!text && waitMsg) return json(res, 200, { text: 'I can only answer one question every 45 seconds on the free service. Wait a moment, then ask me again.', error: true });
  }
  text = cleanCoachText(text);
  if (!text) return json(res, 200, { text: COACH_FAIL_REPLY, error: true });
  if (COACH_UNSAFE.test(text) || /https?:\/\/|www\./i.test(text)) return json(res, 200, { text: owner ? 'Let me keep that clean. Ask me something else, Jay.' : COACH_BLOCK_REPLY, blocked: true });
  return json(res, 200, { text });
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
  sendSSE(res, 'pause', pauseState());
  sendSSE(res, 'music', { music: publicMusic() });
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
      if (m === 'GET' && p === '/api/site') return json(res, 200, { announcement: db.settings.announcement || '', event: publicEvent(), season: publicSeason(), pause: pauseState(), music: publicMusic() });
      if (m === 'GET' && p === '/api/storage') return json(res, 200, {
        remote: !!(KV_URL && KV_TOKEN), loaded: !!(KV_URL && KV_TOKEN) && kvLoaded, key: KV_KEY, users: db.users.length,
        hasUrl: !!KV_URL, hasToken: !!KV_TOKEN, source: (db.settings && db.settings.kvUrl) ? 'site' : ((KV_URL && KV_TOKEN) ? 'env' : 'none'), envNames: kvEnvNames()
      });
      if (m === 'GET' && p === '/api/voice/status') return voiceStatus(res);
      if (m === 'POST' && p === '/api/signup') return handleSignup(req, res);
      if (m === 'POST' && p === '/api/login') return handleLogin(req, res);
      if (m === 'POST' && p === '/api/restore') return handleRestore(req, res);
      if (m === 'POST' && p === '/api/owner/reset-password') return handleOwnerReset(req, res);
      if (m === 'POST' && p === '/api/admin/storage') return handleAdminStorageSave(req, res, authUser(req));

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
      if (p === '/api/coach/chat' && m === 'POST') return handleCoachChat(req, res, user);
      if (p === '/api/bot/result' && m === 'POST') return handleBotResult(req, res, user);
      if (p === '/api/voice/clone' && m === 'POST') return handleVoiceClone(req, res, user);
      if (p === '/api/voice/reset' && m === 'POST') return handleVoiceReset(req, res, user);
      if (p === '/api/admin/users' && m === 'GET') return handleAdminUsers(res, user);
      if (p === '/api/admin/announce' && m === 'POST') return handleAnnounce(req, res, user);
      if (p === '/api/admin/ban' && m === 'POST') { const body = await readBody(req); return handleBan(res, user, body); }
      if (p === '/api/admin/command' && m === 'POST') return handleAdminCommand(req, res, user);
      if (p === '/api/admin/mail' && m === 'GET') return mailStatus(res, user);
      if (p === '/api/admin/mail' && m === 'POST') return handleAdminMailSave(req, res, user);
      if (p === '/api/admin/mail/test' && m === 'POST') return handleAdminMailTest(res, user);
      if (p === '/api/shop' && m === 'GET') return handleShopGet(res, user);
      if (p === '/api/shop/buy' && m === 'POST') return handleShopBuy(req, res, user);
      if (p === '/api/shop/equip' && m === 'POST') return handleShopEquip(req, res, user);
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

(async function start() {
  await loadRemote();
  scheduleEvent();
  server.listen(PORT, HOST, () => {
    console.log('GrandArena listening on http://' + HOST + ':' + PORT);
    if (!ELEVEN_KEY) console.log('No ELEVENLABS_API_KEY set: coach uses the browser voice.');
    if (!kvConfigured()) console.log('No remote storage set: accounts and logins reset when the server restarts.');
  });
})();
