// Builds the GrandArena Discord server: roles, categories, channels and posts.
// Needs Node 18+ (uses built-in fetch). No packages to install.
//
// Run:  node discord/setup-server.mjs
//
// Env (put in .env or set in the shell):
//   DISCORD_BOT_TOKEN  required. Bot token from the Discord Developer Portal.
//   DISCORD_GUILD_ID   optional. The server id. Leave empty if the bot is in only one server.
//   OWNER_USER_ID      optional. Your Discord user id. The bot gives you the Owner role.
//
// Safe to run again: it reuses roles and channels that already exist and does not repeat posts.

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
loadEnv(path.join(root, '.env'));

const TOKEN = process.env.DISCORD_BOT_TOKEN;
if (!TOKEN) {
  console.error('Missing DISCORD_BOT_TOKEN. Add it to .env or the shell.');
  process.exit(1);
}

const API = 'https://discord.com/api/v10';
const OWNER_USER_ID = (process.env.OWNER_USER_ID || '').trim();
let GUILD_ID = (process.env.DISCORD_GUILD_ID || '').trim();

const P = {
  ADMINISTRATOR: 8n,
  VIEW_CHANNEL: 1024n,
  SEND_MESSAGES: 2048n,
  READ_MESSAGE_HISTORY: 65536n,
  ADD_REACTIONS: 64n,
  MANAGE_MESSAGES: 8192n,
  KICK_MEMBERS: 2n,
  BAN_MEMBERS: 4n,
  MODERATE_MEMBERS: 1099511627776n,
};
const sum = (...bits) => bits.reduce((a, b) => a | b, 0n).toString();

async function api(method, route, body) {
  const res = await fetch(API + route, {
    method,
    headers: {
      Authorization: `Bot ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data && (data.message || data.error) ? `${data.message || data.error}` : text;
    const err = new Error(`${method} ${route} failed (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const ROLES = [
  { key: 'owner', name: 'Owner', color: 0xffd166, permissions: P.ADMINISTRATOR.toString(), hoist: true },
  {
    key: 'mod',
    name: 'Mod',
    color: 0xff5f9e,
    permissions: sum(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.ADD_REACTIONS, P.MANAGE_MESSAGES, P.KICK_MEMBERS, P.BAN_MEMBERS, P.MODERATE_MEMBERS),
    hoist: true,
  },
  { key: 'player', name: 'Player', color: 0x7c5cff, permissions: '0', hoist: false },
];

const CATEGORIES = [
  {
    name: 'START HERE',
    channels: [
      {
        name: 'welcome',
        locked: true,
        topic: 'Welcome to GrandArena',
        post: {
          embeds: [{
            title: 'Welcome to GrandArena ♟️',
            description: 'The chess club of Jay.\n\nPlay bots, challenge friends, or quick match real players online.\n\n• Climb the Elo leaderboard\n• Meet Coach Jay — he grades your moves and talks you through the game\n• Win coins and buy hats for your pieces\n\nGrandArena is still in development. New features land all the time 💜',
            color: 0x7c5cff,
          }],
        },
      },
      {
        name: 'rules',
        locked: true,
        topic: 'Server rules',
        post: {
          embeds: [{
            title: 'Server rules',
            description: '1. Be kind. No insults or bullying.\n2. No cheating. Play fair.\n3. No spam or ads.\n4. Keep the arena clean and fair for everyone.\n\nIf you see a problem, report it in #bug-reports or to a Mod.',
            color: 0xff5f9e,
            footer: { text: 'GrandArena · still in development' },
          }],
        },
      },
      {
        name: 'announcements',
        locked: true,
        topic: 'News and updates from Jay',
        post: { content: 'Jay posts GrandArena updates here. New features land all the time 🚧' },
      },
    ],
  },
  {
    name: 'COMMUNITY',
    channels: [
      {
        name: 'general-chat',
        topic: 'Talk chess, games and GrandArena.',
        post: { content: 'Say hi! Talk chess, games and GrandArena here ♟️' },
      },
      {
        name: 'find-a-game',
        topic: 'Post your name and Elo to find an opponent.',
        post: { content: 'Post your GrandArena name and Elo to find an opponent.\nExample: Alex · 1000 Elo · online quick match' },
      },
      {
        name: 'bug-reports',
        topic: 'Report bugs and problems.',
        post: { content: 'Found a bug or a problem? Post it here.\nTell us: what you did, what happened, and what you expected.' },
      },
      {
        name: 'mod-applications',
        topic: 'Apply to be a GrandArena mod.',
        post: {
          embeds: [{
            title: '💬 Want to be a mod?',
            description: 'Post your application here and tell us:\n1. Your GrandArena name\n2. Why you want to help\n3. How much time you can give each day\n\nMods keep the arena clean and fair, welcome new players, and help shape new updates.',
            color: 0xffd166,
          }],
        },
      },
      {
        name: 'leaderboard',
        topic: 'Top Elo players.',
        post: { content: 'Top Elo players will be posted here 🏆\nEveryone starts at 1000 Elo. Win online games and climb!' },
      },
    ],
  },
  {
    name: 'STAFF',
    channels: [
      {
        name: 'staff-chat',
        private: true,
        topic: 'Staff only: reports, bans and mod applications.',
        post: { content: 'Staff only. Talk about reports, bans and mod applications here.' },
      },
    ],
  },
];

async function ensureGuild() {
  if (GUILD_ID) {
    const guild = await api('GET', `/guilds/${GUILD_ID}`);
    console.log(`Using existing server: ${guild.name} (${GUILD_ID})`);
    return guild;
  }
  // Discord does not let bots create servers. Find a server the bot was invited to.
  const guilds = await api('GET', '/users/@me/guilds');
  const pick = guilds.find((g) => g.name === 'GrandArena') || (guilds.length === 1 ? guilds[0] : null);
  if (!pick) {
    if (guilds.length === 0) {
      throw new Error('The bot is not in any server yet. Create a server in Discord, then invite the bot to it. See discord/README.md.');
    }
    throw new Error(`The bot is in several servers (${guilds.map((g) => g.name).join(', ')}). Set DISCORD_GUILD_ID in .env to pick one.`);
  }
  GUILD_ID = pick.id;
  console.log(`Found server: ${pick.name} (${GUILD_ID})`);
  console.log(`Tip: add this to .env: DISCORD_GUILD_ID=${GUILD_ID}`);
  return api('GET', `/guilds/${GUILD_ID}`);
}

async function ensureRoles(guild) {
  const existing = await api('GET', `/guilds/${guild.id}/roles`);
  const byName = new Map(existing.map((r) => [r.name, r]));
  const out = {};
  for (const def of ROLES) {
    let role = byName.get(def.name);
    if (!role) {
      role = await api('POST', `/guilds/${guild.id}/roles`, {
        name: def.name,
        color: def.color,
        permissions: def.permissions,
        hoist: def.hoist,
        mentionable: def.key === 'mod',
      });
      console.log(`  role created: ${def.name}`);
    } else {
      console.log(`  role exists: ${def.name}`);
    }
    out[def.key] = role;
  }
  return out;
}

function overwritesFor(ch, guild, roles) {
  const everyone = guild.id;
  const allowView = P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY;
  if (ch.private) {
    return [
      { id: everyone, type: 0, deny: P.VIEW_CHANNEL.toString(), allow: '0' },
      { id: roles.mod.id, type: 0, allow: sum(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.ADD_REACTIONS), deny: '0' },
      { id: roles.owner.id, type: 0, allow: P.ADMINISTRATOR.toString(), deny: '0' },
    ];
  }
  if (ch.locked) {
    return [
      { id: everyone, type: 0, allow: allowView.toString(), deny: P.SEND_MESSAGES.toString() },
      { id: roles.mod.id, type: 0, allow: sum(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.MANAGE_MESSAGES), deny: '0' },
    ];
  }
  return [];
}

async function ensureChannels(guild, roles) {
  const all = await api('GET', `/guilds/${guild.id}/channels`);
  const byKey = (name, type) => all.find((c) => c.name === name && c.type === type);

  for (const cat of CATEGORIES) {
    let category = byKey(cat.name, 4);
    if (!category) {
      category = await api('POST', `/guilds/${guild.id}/channels`, { name: cat.name, type: 4 });
      console.log(`  category created: ${cat.name}`);
    }
    for (const ch of cat.channels) {
      let channel = byKey(ch.name, 0);
      if (!channel) {
        channel = await api('POST', `/guilds/${guild.id}/channels`, {
          name: ch.name,
          type: 0,
          parent_id: category.id,
          topic: ch.topic,
          permission_overwrites: overwritesFor(ch, guild, roles),
        });
        console.log(`  channel created: #${ch.name}`);
      } else if (channel.parent_id !== category.id) {
        await api('PATCH', `/channels/${channel.id}`, { parent_id: category.id });
      }
      if (ch.post) {
        const msgs = await api('GET', `/channels/${channel.id}/messages?limit=5`);
        if (msgs.length === 0) {
          await api('POST', `/channels/${channel.id}/messages`, ch.post);
          console.log(`  post added: #${ch.name}`);
        }
      }
    }
  }
}

async function giveOwnerRole(guild, roles) {
  if (!OWNER_USER_ID) return;
  try {
    await api('PUT', `/guilds/${guild.id}/members/${OWNER_USER_ID}/roles/${roles.owner.id}`);
    console.log(`Owner role given to user ${OWNER_USER_ID}.`);
  } catch (e) {
    console.warn(`Could not give the Owner role to ${OWNER_USER_ID}: ${e.message}`);
    console.warn('Check that the user id is right and that the user joined the server first.');
  }
}

async function makeInvite(guild) {
  const all = await api('GET', `/guilds/${guild.id}/channels`);
  const welcome = all.find((c) => c.name === 'welcome' && c.type === 0) || all.find((c) => c.type === 0);
  if (!welcome) return null;
  const inv = await api('POST', `/channels/${welcome.id}/invites`, { max_age: 0, max_uses: 0, unique: false });
  return inv.code ? `https://discord.gg/${inv.code}` : null;
}

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const raw = fs.readFileSync(file, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

async function main() {
  const me = await api('GET', '/users/@me');
  console.log(`Bot: ${me.username}`);
  const guild = await ensureGuild();
  console.log('Roles:');
  const roles = await ensureRoles(guild);
  console.log('Channels:');
  await ensureChannels(guild, roles);
  await giveOwnerRole(guild, roles);
  const invite = await makeInvite(guild);
  console.log('\nDone.');
  console.log(`Server id: ${GUILD_ID}`);
  if (invite) console.log(`Invite link: ${invite}`);
  if (!OWNER_USER_ID) {
    console.log('Tip: set OWNER_USER_ID (your Discord user id) in .env, join with the invite link, then run this script again to get the Owner role.');
  }
}

main().catch((e) => {
  console.error('\nError:', e.message);
  if (e.status === 401) console.error('The bot token looks wrong. Copy the token again from the Discord Developer Portal.');
  if (e.status === 403) console.error('The bot is missing permissions. Give the bot the Administrator permission.');
  process.exit(1);
});
