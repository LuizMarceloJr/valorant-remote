// Valorant Remote — a bridge between Valorant on this PC and your phone.
// Run `node server.js` (or ValorantRemote.exe), then scan the QR code with your phone (same Wi-Fi).
//
// Unlike League, almost nothing about a Valorant match lives on this PC. The Riot Client's local API
// only hands out the login tokens, the region and this player's presence; the party, the queue and
// agent select live on Riot's servers (glz-<region>-1.<shard>.a.pvp.net), which the game itself
// talks to with those same tokens. So this file has two halves: the local client (lockfile, tokens,
// presence) and the remote calls made on the player's behalf.
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, exec, spawn } = require('child_process');
const QRCode = require('qrcode');
const { createConsoleUI } = require('./console-ui');
const updater = require('./updater');
const tray = require('./tray');
const { version: VERSION } = require('./package.json');

// When packaged as ValorantRemote.exe the phone app is embedded in the exe.
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }

let port = Number(process.env.PORT) || 3000; // may move to the next free port at startup
// One settings folder for the exe and for `node server.js`, so switching never re-pairs the phone.
const DATA_DIR = process.env.VALORANT_REMOTE_DATA || (process.platform === 'win32'
  ? path.join(process.env.APPDATA || os.homedir(), 'ValorantRemote')
  : path.join(os.homedir(), '.valorant-remote'));
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'sons'), { recursive: true }); // where the player can drop their own alert sounds
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const INSTANCE_PATH = path.join(DATA_DIR, 'instance.json');
const CATALOG_PATH = path.join(DATA_DIR, 'catalog.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const readPublic = file => sea ? Buffer.from(sea.getAsset(file)) : fs.readFileSync(path.join(PUBLIC_DIR, file));

// --background: started by ValorantRemote.exe (see main.js) to live in the system tray, with no console.
const BACKGROUND = process.argv.includes('--background');
const ui = BACKGROUND ? null : createConsoleUI();

function fatal(msg) {
  if (BACKGROUND) {
    tray.showMessage('Valorant Remote', msg).then(() => process.exit(1));
    return;
  }
  (ui ? ui.error : console.error)(`\n  ${msg}\n`);
  if (!process.stdin.isTTY) process.exit(1);
  (ui ? ui.error : console.error)('  Aperte Enter para fechar.');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
}
process.on('uncaughtException', e => fatal(`Algo deu errado: ${e.message}`));

const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const LOCKFILE_PATH = path.join(LOCAL_APPDATA, 'Riot Games', 'Riot Client', 'Config', 'lockfile');
const SHOOTER_LOG = path.join(LOCAL_APPDATA, 'VALORANT', 'Saved', 'Logs', 'ShooterGame.log');
const fail = (message, status, extra) => Object.assign(new Error(message), { status, ...extra });

// ---------- config (pairing key + mode), persisted in DATA_DIR ----------
// The pairing code is the only gate: a phone that has it can do what the player does in the lobby and
// in agent select, while the PC keeps working as usual alongside it. Wrong codes are slowed down
// further below (keyFails), so the code can't be guessed from the Wi-Fi.
function randomKey() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(6), b => abc[b % abc.length]).join('');
}
const config = (() => {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  cfg.key ??= randomKey();
  delete cfg.control; // left over from the old Alert/Control switch
  return cfg;
})();
const saveConfig = () => fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
saveConfig();

// ---------- the Riot Client on this PC ----------
// The lockfile is "name:pid:port:password:protocol" and only exists while the Riot Client runs.
let riot = null; // { base, auth }

function findRiotClient() {
  const auth = pw => 'Basic ' + Buffer.from(`riot:${pw}`).toString('base64');
  if (process.env.VALORANT_LOCAL_URL) return { base: process.env.VALORANT_LOCAL_URL, auth: auth('demo') };
  try {
    const [, , p, pw, proto] = fs.readFileSync(LOCKFILE_PATH, 'utf8').trim().split(':');
    if (p && pw) return { base: `${proto || 'https'}://127.0.0.1:${p}`, auth: auth(pw) };
  } catch {}
  return null;
}

// The local client uses a self-signed certificate, so it gets its own bounded agent.
const localAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 4, maxFreeSockets: 2, timeout: 30000 });

function local(method, urlPath, body) {
  if (!riot) return Promise.reject(fail('O Riot Client não está aberto', 503));
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, riot.base);
    const isHttps = url.protocol === 'https:';
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { Authorization: riot.auth, Accept: 'application/json' };
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    const req = (isHttps ? https : http).request(url, { method, headers, agent: isHttps ? localAgent : undefined }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        if (res.statusCode >= 400) return reject(fail(json?.message || `O Riot Client respondeu ${res.statusCode}`, res.statusCode));
        resolve(json);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('O Riot Client demorou para responder')));
    if (data) req.write(data);
    req.end();
  });
}
const tryLocal = urlPath => local('GET', urlPath).catch(() => null);

// ---------- login tokens, region and game version ----------
// Riot's servers want four headers: the access token, the entitlement token, the platform and the
// exact client version. Tokens last about an hour; they are re-read every few minutes, and at once
// when Riot rejects one.
const CLIENT_PLATFORM = Buffer.from(JSON.stringify({
  platformType: 'PC', platformOS: 'Windows', platformOSVersion: '10.0.19042.1.256.64bit', platformChipset: 'Unknown',
})).toString('base64');
let session = null; // { puuid, accessToken, entitlement, glz, pd, clientVersion, at }

async function getSession() {
  if (session && Date.now() - session.at < 4 * 60 * 1000) return session;
  const tok = await local('GET', '/entitlements/v1/token');
  if (!tok?.accessToken || !tok.subject) throw fail('Faça login no Riot Client', 503, { code: 'NO_LOGIN' });
  const servers = session?.puuid === tok.subject ? session : await findServers();
  const clientVersion = session?.clientVersion || await findClientVersion();
  session = { puuid: tok.subject, accessToken: tok.accessToken, entitlement: tok.token, glz: servers.glz, pd: servers.pd, clientVersion, at: Date.now() };
  return session;
}

// Valorant's launch arguments name its region and shard; they only exist while the game runs,
// which is also how "the Riot Client is open but Valorant isn't" is told apart.
async function findServers() {
  const sessions = await tryLocal('/product-session/v1/external-sessions') || {};
  const game = Object.values(sessions).find(s => s?.productId === 'valorant');
  if (!game) throw fail('Abra o Valorant', 503, { code: 'NO_GAME' });
  if (process.env.VALORANT_REMOTE_URL) return { glz: process.env.VALORANT_REMOTE_URL, pd: process.env.VALORANT_REMOTE_URL };
  const args = (game.launchConfiguration?.arguments || []).join(' ');
  const region = /-ares-deployment=([a-z]+)/.exec(args)?.[1];
  const shard = /-config-endpoint=https:\/\/shared\.([a-z]+)\.a\.pvp\.net/.exec(args)?.[1];
  if (!region || !shard) throw fail('Não foi possível descobrir a região do Valorant', 503, { code: 'NO_GAME' });
  return { glz: `https://glz-${region}-1.${shard}.a.pvp.net`, pd: `https://pd.${shard}.a.pvp.net` };
}

// The game writes its exact build to its log on every start; valorant-api.com is the fallback.
async function findClientVersion() {
  try {
    const m = /CI server version: (release-[\w.-]+)/.exec(fs.readFileSync(SHOOTER_LOG, 'utf8'));
    if (m) return m[1];
  } catch {}
  const v = await externalJson('https://valorant-api.com/v1/version').catch(() => null);
  return v?.data?.riotClientVersion || '';
}

// After a 429 every request to Riot waits out the pause instead of insisting.
let remotePausedUntil = 0;

async function remote(method, base, urlPath, body, retried = false) {
  if (Date.now() < remotePausedUntil) throw fail('A Riot pediu para ir mais devagar — tente de novo em alguns segundos', 429);
  const s = await getSession();
  const res = await fetch(new URL(urlPath, s[base]), {
    method,
    headers: {
      Authorization: `Bearer ${s.accessToken}`, 'X-Riot-Entitlements-JWT': s.entitlement,
      'X-Riot-ClientPlatform': CLIENT_PLATFORM, 'X-Riot-ClientVersion': s.clientVersion,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if ((res.status === 401 || json?.errorCode === 'BAD_CLAIMS') && !retried) {
    session = null; // the token expired early: read a fresh one and try once more
    return remote(method, base, urlPath, body, true);
  }
  if (res.status === 429) {
    remotePausedUntil = Date.now() + Math.max(10, Number(res.headers.get('retry-after')) || 0) * 1000;
    console.log('A Riot pediu para ir mais devagar — pausando as consultas por alguns segundos.');
    throw fail('A Riot pediu para ir mais devagar — tente de novo em alguns segundos', 429);
  }
  if (res.status >= 400) throw fail(json?.message || json?.errorCode || `Os servidores da Riot responderam ${res.status}`, res.status, { riotCode: json?.errorCode });
  return json;
}
const glz = (method, urlPath, body) => remote(method, 'glz', urlPath, body);
const tryGlz = urlPath => glz('GET', urlPath).catch(() => null);

async function externalJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${new URL(url).host} respondeu ${res.status}`);
  return res.json();
}

// ---------- agents and maps ----------
// The game has no local asset API like League's, so names and icons come from valorant-api.com
// (in Portuguese). The last good copy is kept on disk, so a slow or offline site never empties the list.
let catalog = null; // { agents: [{ id, name, role, base }], maps: { '/Game/Maps/...': { id, name } } }
let catalogLoading = null;

function getCatalog() {
  if (catalog) return Promise.resolve(catalog);
  catalogLoading ||= (async () => {
    try {
      const q = 'language=pt-BR';
      const [agents, maps] = await Promise.all([
        externalJson(`https://valorant-api.com/v1/agents?isPlayableCharacter=true&${q}`),
        externalJson(`https://valorant-api.com/v1/maps?${q}`),
      ]);
      catalog = {
        agents: agents.data
          .map(a => ({ id: a.uuid, name: a.displayName, role: a.role?.displayName || '', base: !!a.isBaseContent }))
          .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
        maps: Object.fromEntries(maps.data.filter(m => m.mapUrl).map(m => [m.mapUrl, { id: m.uuid, name: m.displayName }])),
      };
      try { fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog)); } catch {}
    } catch (e) {
      try { catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')); } catch {}
      if (!catalog) throw fail(`Não foi possível carregar os agentes (${e.message})`, 503);
    } finally {
      catalogLoading = null;
    }
    return catalog;
  })();
  return catalogLoading;
}

// Agents this account has unlocked. Starter agents are not entitlements, so they count as owned.
const AGENT_ITEM_TYPE = '01bb38e1-da47-4e6a-9b3d-945fe4655707';
const ownedCache = { at: 0, list: null };
async function ownedAgents() {
  if (ownedCache.list && Date.now() - ownedCache.at < 5 * 60 * 1000) return ownedCache.list;
  const s = await getSession();
  const [ent, cat] = await Promise.all([
    remote('GET', 'pd', `/store/v1/entitlements/${s.puuid}/${AGENT_ITEM_TYPE}`).catch(() => null),
    getCatalog().catch(() => null),
  ]);
  // Without both lists, say nothing, so the phone leaves everything tappable instead of greying it all out.
  if (!ent?.Entitlements || !cat) return null;
  const list = [...new Set([...ent.Entitlements.map(e => e.ItemID), ...cat.agents.filter(a => a.base).map(a => a.id)])];
  Object.assign(ownedCache, { at: Date.now(), list });
  return list;
}

// ---------- weapons and skins ----------
// The loadout lives on Riot's server (the same one the game's Collection screen saves to), so a
// skin chosen on the phone is what the game shows in the next menu, agent select or match. Only
// skins and chromas this account owns are offered, and Riot's server checks that again.
const ITEM = { skinLevel: 'e7c63390-eda7-46e0-bb7a-a6abdacd2433', chroma: '3ad1b2b2-acdb-4524-852f-954a76ddae0a' };
const WEAPONS_PATH = path.join(DATA_DIR, 'weapons.json');
const CATEGORY_ORDER = ['Sidearm', 'SMG', 'Shotgun', 'Rifle', 'Sniper', 'Heavy', 'Melee'];
let weapons = null; // [{ id, name, defaultSkin, skins: [{ id, name, levels: [id], chromas: [{ id, name }] }] }]
let weaponsLoading = null;

function getWeapons() {
  if (weapons) return Promise.resolve(weapons);
  weaponsLoading ||= (async () => {
    try {
      const r = await externalJson('https://valorant-api.com/v1/weapons?language=pt-BR');
      const rank = w => CATEGORY_ORDER.indexOf(String(w.category).split('::').pop()) * 10000 + (w.shopData?.cost || 0);
      weapons = r.data.sort((a, b) => rank(a) - rank(b)).map(w => ({
        id: w.uuid, name: w.displayName, defaultSkin: w.defaultSkinUuid,
        skins: w.skins.filter(s => s.levels?.length && s.chromas?.length).map(s => ({
          id: s.uuid, name: s.displayName, levels: s.levels.map(l => l.uuid),
          chromas: s.chromas.map(c => ({ id: c.uuid, name: c.displayName })),
        })),
      }));
      try { fs.writeFileSync(WEAPONS_PATH, JSON.stringify(weapons)); } catch {}
    } catch (e) {
      try { weapons = JSON.parse(fs.readFileSync(WEAPONS_PATH, 'utf8')); } catch {}
      if (!weapons) throw fail(`Não foi possível carregar as armas (${e.message})`, 503);
    } finally {
      weaponsLoading = null;
    }
    return weapons;
  })();
  return weaponsLoading;
}

const ownedItemsCache = { at: 0, puuid: null, levels: null, chromas: null };
async function ownedItems() {
  const s = await getSession();
  if (ownedItemsCache.puuid === s.puuid && Date.now() - ownedItemsCache.at < 5 * 60 * 1000) return ownedItemsCache;
  const [levels, chromas] = await Promise.all([ITEM.skinLevel, ITEM.chroma].map(t =>
    remote('GET', 'pd', `/store/v1/entitlements/${s.puuid}/${t}`).then(r => new Set((r?.Entitlements || []).map(e => e.ItemID.toLowerCase())))));
  return Object.assign(ownedItemsCache, { at: Date.now(), puuid: s.puuid, levels, chromas });
}

// A weapon's owned skins: the standard skin always, others when any of their levels is owned. A skin's
// first chroma comes with the skin; the others are separate items.
function ownedSkins(weapon, owned) {
  const has = id => owned.levels.has(id.toLowerCase());
  return weapon.skins
    .filter(s => s.id === weapon.defaultSkin || s.levels.some(has))
    .map(s => ({
      ...s,
      level: [...s.levels].reverse().find(has) || s.levels[0], // the highest level owned
      chromas: s.chromas.filter((c, i) => i === 0 || owned.chromas.has(c.id.toLowerCase())),
    }));
}

// v3 is what the game itself reads (seen in its log); v2 answers 404 since late 2026.
const LOADOUT_PATH = puuid => `/personalization/v3/players/${puuid}/playerloadout`;

async function readLoadout() {
  const s = await getSession();
  return remote('GET', 'pd', LOADOUT_PATH(s.puuid));
}

async function getLoadout() {
  const [list, loadout] = await Promise.all([getWeapons(), readLoadout()]);
  const guns = new Map((loadout.Guns || []).map(g => [g.ID.toLowerCase(), g]));
  return list.filter(w => guns.has(w.id.toLowerCase())).map(w => {
    const g = guns.get(w.id.toLowerCase());
    const skin = w.skins.find(x => x.id.toLowerCase() === g.SkinID?.toLowerCase());
    return { id: w.id, name: w.name, skinId: g.SkinID, chromaId: g.ChromaID, skinName: skin?.name || '' };
  });
}

async function getSkins(weaponId) {
  const w = (await getWeapons()).find(x => x.id.toLowerCase() === String(weaponId).toLowerCase());
  if (!w) throw fail('Arma desconhecida', 400);
  const [owned, loadout] = await Promise.all([ownedItems(), readLoadout()]);
  const g = (loadout.Guns || []).find(x => x.ID.toLowerCase() === w.id.toLowerCase());
  return { id: w.id, name: w.name, skinId: g?.SkinID || '', chromaId: g?.ChromaID || '', skins: ownedSkins(w, owned).map(({ levels, ...s }) => s) };
}

// Applies a skin and chroma to one weapon, keeping everything else in the loadout as it is.
// Reported as done only after the loadout has been read back with the change.
async function setSkin(weaponId, skinId, chromaId) {
  const w = (await getWeapons()).find(x => x.id.toLowerCase() === String(weaponId).toLowerCase());
  const skin = w && ownedSkins(w, await ownedItems()).find(s => s.id.toLowerCase() === String(skinId).toLowerCase());
  if (!skin) throw fail('Essa skin não está na sua coleção', 400);
  const chroma = skin.chromas.find(c => c.id.toLowerCase() === String(chromaId || skin.chromas[0].id).toLowerCase());
  if (!chroma) throw fail('Essa variante não está na sua coleção', 400);
  const s = await getSession();
  const loadout = await readLoadout();
  const gun = (loadout.Guns || []).find(x => x.ID.toLowerCase() === w.id.toLowerCase());
  if (!gun) throw fail('Essa arma não está no seu loadout', 409);
  Object.assign(gun, { SkinID: skin.id, SkinLevelID: skin.level, ChromaID: chroma.id });
  try {
    await remote('PUT', 'pd', LOADOUT_PATH(s.puuid), loadout);
  } catch (e) { await logFailure(`skin ${w.name}`, e); throw e; }
  const after = (await readLoadout()).Guns?.find(x => x.ID.toLowerCase() === w.id.toLowerCase());
  if (after?.SkinID?.toLowerCase() !== skin.id.toLowerCase() || after?.ChromaID?.toLowerCase() !== chroma.id.toLowerCase()) {
    throw fail('NÃO aplicada — o jogo manteve a skin antiga', 502);
  }
  return { weapon: w.name, skin: skin.name, chroma: chroma.name };
}

// ---------- friends and chat ----------
// Friends, who is online and private messages all live in the Riot Client on this PC (the same chat
// the game and the client show), so none of this asks Riot's game servers anything. A private
// conversation's id is simply the friend's chat id ("pid").
const friendsCache = { at: 0, list: null };
const decode = b64 => { try { return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { return null; } };
const LOOP_TEXT = { MENUS: 'No menu', PREGAME: 'Seleção de agentes', INGAME: 'Em partida' };
const PRODUCT_TEXT = { valorant: 'Valorant', league_of_legends: 'League of Legends', keystone: 'Riot Client', bacon: 'LoR', '2xko': '2XKO' };

async function getFriends(fresh = false) {
  if (!fresh && friendsCache.list && Date.now() - friendsCache.at < 5000) return friendsCache.list;
  const [f, p] = await Promise.all([local('GET', '/chat/v4/friends'), local('GET', '/chat/v4/presences')]);
  // a friend can be online in several products at once: Valorant wins, then any other
  const online = new Map();
  for (const pr of p?.presences || []) {
    if (!pr.puuid || pr.state === 'offline') continue;
    if (!online.has(pr.puuid) || pr.product === 'valorant') online.set(pr.puuid, pr);
  }
  const list = (f?.friends || []).map(x => {
    const pr = online.get(x.puuid);
    const val = pr?.product === 'valorant' ? decode(pr.private) : null;
    const loop = val?.matchPresenceData?.sessionLoopState ?? val?.sessionLoopState;
    names.set(x.puuid, { name: x.game_name, tag: x.game_tag });
    return {
      puuid: x.puuid, pid: x.pid, name: x.game_name, tag: x.game_tag, online: !!pr, inValorant: pr?.product === 'valorant',
      away: pr?.state === 'away' || pr?.state === 'dnd',
      status: !pr ? '' : val ? `Valorant · ${LOOP_TEXT[loop] || 'Online'}` : PRODUCT_TEXT[pr.product] || 'Online',
    };
  }).sort((a, b) => Number(b.inValorant) - Number(a.inValorant) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'pt-BR'));
  Object.assign(friendsCache, { at: Date.now(), list });
  return list;
}

let myChatPid = null;
async function chatPid() {
  myChatPid ||= (await local('GET', '/chat/v1/session'))?.pid || null;
  return myChatPid;
}

async function getMessages(pid) {
  if (!/^[\w.-]+@[\w.-]+$/.test(String(pid))) throw fail('Conversa desconhecida', 400);
  const [r, me] = await Promise.all([local('GET', `/chat/v6/messages?cid=${encodeURIComponent(pid)}`), chatPid()]);
  local('POST', '/chat/v7/conversations/read', { cid: pid }).catch(() => {}); // opening a conversation reads it, like in the client
  chatState.unreadBy[pid] = 0;
  return (r?.messages || [])
    .filter(m => m.cid === pid)
    .sort((a, b) => Number(a.time ?? a.ts) - Number(b.time ?? b.ts))
    .slice(-60)
    .map(m => ({ id: m.id, body: m.body, ts: Number(m.time ?? m.ts), mine: m.pid === me }));
}

// Sends one private message, and only reports it as sent once it shows up in the conversation.
async function sendMessage(pid, text) {
  const message = String(text || '').trim();
  if (!message) throw fail('Mensagem vazia', 400);
  if (message.length > 500) throw fail('Mensagem longa demais (máximo 500 letras)', 400);
  const friend = (await getFriends()).find(f => f.pid === pid);
  if (!friend) throw fail('Só dá para mandar mensagem para amigos', 400);
  const before = Date.now() - 2000;
  try {
    await local('POST', '/chat/v6/messages', { cid: pid, message, type: 'chat' });
  } catch (e) { await logFailure('chat', e); throw e; }
  for (const end = Date.now() + 3000; Date.now() < end; await sleep(300)) {
    if ((await getMessages(pid)).some(m => m.mine && m.body === message && m.ts >= before)) return { to: `${friend.name}#${friend.tag}` };
  }
  throw fail('A mensagem não apareceu na conversa — confira no PC', 502);
}

// Unread private messages, checked every few seconds; the newest one is kept so the phone can show
// who wrote. Only friends' conversations count (not party or team chat).
const chatState = { at: 0, unread: 0, unreadBy: {}, last: null };
async function refreshChat() {
  if (Date.now() - chatState.at < 3000) return;
  chatState.at = Date.now();
  const r = await local('GET', '/chat/v7/conversations').catch(() => null);
  const convos = (r?.conversations || []).filter(c => c.type === 'chat');
  const grew = convos.filter(c => (c.unread_count || 0) > (chatState.unreadBy[c.cid] || 0));
  chatState.unreadBy = Object.fromEntries(convos.map(c => [c.cid, c.unread_count || 0]));
  chatState.unread = convos.reduce((n, c) => n + (c.unread_count || 0), 0);
  if (grew.length) {
    const cid = grew[0].cid;
    const msgs = (await local('GET', `/chat/v6/messages?cid=${encodeURIComponent(cid)}`).catch(() => null))?.messages || [];
    const m = msgs.filter(x => x.cid === cid).sort((a, b) => Number(b.time ?? b.ts) - Number(a.time ?? a.ts))[0];
    const friend = (await getFriends().catch(() => [])).find(f => f.pid === cid);
    if (m) chatState.last = { pid: cid, from: friend ? friend.name : m.name || '', body: m.body, ts: Number(m.time ?? m.ts) };
  }
}

// ---------- presence: which screen the game is on ----------
// The player's own presence is local (no request to Riot) and says whether the game is in the menus,
// agent select or a match, and whether the party is searching. Newer clients nest these fields.
async function myPresence(puuid) {
  const r = await local('GET', '/chat/v4/presences');
  const p = r?.presences?.find(x => x.puuid === puuid && x.product === 'valorant');
  if (!p?.private) return null;
  try { return JSON.parse(Buffer.from(p.private, 'base64').toString('utf8')); } catch { return null; }
}

function phaseOf(pr) {
  const loop = pr.matchPresenceData?.sessionLoopState ?? pr.sessionLoopState;
  const party = pr.partyPresenceData?.partyState ?? pr.partyState;
  const flow = pr.matchPresenceData?.provisioningFlow ?? pr.provisioningFlow;
  if (loop === 'PREGAME') return 'Pregame';
  if (loop === 'INGAME') return flow === 'ShootingRange' ? 'Range' : 'InGame';
  if (loop !== 'MENUS') return 'Loading';
  if (party === 'MATCHMAKING') return 'Matchmaking';
  if (party === 'MATCHMADE_GAME_STARTING') return 'MatchFound';
  return 'Lobby';
}

// ---------- party and queue ----------
const QUEUES = new Set(['competitive', 'unrated', 'swiftplay', 'spikerush', 'deathmatch', 'ggteam', 'hurm']);
const partyCache = { at: 0, data: null, started: 0, stored: 0, forgot: 0 };
// After a party action, whatever was read before it is out of date, reads still on their way included.
const forgetParty = () => { partyCache.data = null; partyCache.stored = partyCache.started; partyCache.forgot++; };

async function getParty(fresh = false) {
  if (!fresh && partyCache.data && Date.now() - partyCache.at < 5000) return partyCache.data;
  const mine = ++partyCache.started;
  const s = await getSession();
  const me = await glz('GET', `/parties/v1/players/${s.puuid}`);
  if (!me?.CurrentPartyID) throw fail('Grupo não encontrado — abra o menu do Valorant', 409);
  const party = await glz('GET', `/parties/v1/parties/${me.CurrentPartyID}`);
  // invites this player received to other parties travel on the player, not on the party
  party.receivedInvites = (me.Invites || []).filter(i => i?.PartyID && i.PartyID !== party.ID);
  // reads can overlap (see readLobby): one that comes back late never replaces a newer one
  if (mine > partyCache.stored) { partyCache.stored = mine; Object.assign(partyCache, { at: Date.now(), data: party }); }
  return party;
}

// Riot IDs ("Name#TAG") by puuid. Friends fill it for free; anyone else is asked once to the name service.
const names = new Map();
async function resolveNames(puuids) {
  const missing = [...new Set(puuids)].filter(p => p && !names.has(p));
  if (missing.length) {
    const r = await remote('PUT', 'pd', '/name-service/v2/players', missing).catch(() => null);
    for (const n of r || []) names.set(n.Subject, { name: n.GameName || '', tag: n.TagLine || '' });
  }
  return puuids.map(p => names.get(p) || { name: '', tag: '' });
}

async function summarizeParty(party, puuid) {
  const members = party.Members || [];
  const me = members.find(m => m.Subject === puuid);
  const since = Date.parse(party.QueueEntryTime);
  const ids = members.map(m => m.Subject);
  const inviters = party.receivedInvites.map(i => i.InvitedBySubject);
  const [memberNames, inviterNames] = await Promise.all([resolveNames(ids), resolveNames(inviters)]);
  return {
    queueId: party.MatchmakingData?.QueueID || '',
    eligible: (party.EligibleQueues || []).filter(q => QUEUES.has(q)),
    isLeader: !!me?.IsOwner,
    members: members.length || 1,
    custom: party.State === 'CUSTOM_GAME_SETUP',
    open: party.Accessibility === 'OPEN',
    // "0001-01-01T00:00:00Z" when not searching
    queuedSince: since > 0 ? since : 0,
    people: members.map((m, i) => ({
      puuid: m.Subject, ...memberNames[i], isMe: m.Subject === puuid, isLeader: !!m.IsOwner, ready: !!m.IsReady,
      card: m.PlayerIdentity?.PlayerCardID || '',
    })),
    invites: party.receivedInvites.map((inv, i) => ({ partyId: inv.PartyID, from: inviterNames[i] })),
  };
}

async function partyAction(method, suffix, body, { leaderOnly = true } = {}) {
  const party = await getParty(true);
  const s = await getSession();
  if (leaderOnly && !(party.Members || []).find(m => m.Subject === s.puuid)?.IsOwner) throw fail('Só o líder do grupo pode fazer isso', 409);
  try {
    await glz(method, `/parties/v1/parties/${party.ID}${suffix}`, body);
  } catch (e) { await logFailure(`party ${suffix}`, e); throw e; }
  forgetParty();
}

// Invites go by Riot ID ("Name#TAG"), like the game's own invite box; a friend tapped on the phone
// is turned into their Riot ID first.
async function invite({ riotId, puuid }) {
  let name, tag;
  if (puuid) {
    const f = (await getFriends()).find(x => x.puuid === puuid);
    if (!f) throw fail('Amigo não encontrado', 404);
    ({ name, tag } = f);
  } else {
    [name, tag] = String(riotId || '').trim().split('#');
  }
  if (!name || !tag) throw fail('Escreva o Riot ID completo, no formato Nome#TAG', 400);
  await partyAction('POST', `/invites/name/${encodeURIComponent(name.trim())}/tag/${encodeURIComponent(tag.trim())}`, undefined, { leaderOnly: false });
  return { invited: `${name}#${tag}` };
}

async function kick(puuid) {
  const party = await getParty(true);
  const s = await getSession();
  if (!(party.Members || []).find(m => m.Subject === s.puuid)?.IsOwner) throw fail('Só o líder do grupo pode remover alguém', 409);
  if (puuid === s.puuid || !(party.Members || []).some(m => m.Subject === puuid)) throw fail('Esse jogador não está no seu grupo', 400);
  try { await glz('DELETE', `/parties/v1/players/${puuid}`); } catch (e) { await logFailure('kick', e); throw e; }
  forgetParty();
  return { ok: true };
}

async function joinParty(partyId) {
  const party = await getParty(true);
  if (!party.receivedInvites.some(i => i.PartyID === partyId)) throw fail('Esse convite não existe mais', 409);
  const s = await getSession();
  try { await glz('POST', `/parties/v1/players/${s.puuid}/joinparty/${partyId}`); } catch (e) { await logFailure('join party', e); throw e; }
  forgetParty();
  return { ok: true };
}

// The Range ("Campo de treinamento") is a solo experience started for the player, not the party.
// The same call also starts the tutorial and replays, so the body says which one; without a body
// Riot answers "JSON decode failure". `module` is only used by some modes and is empty for the Range.
async function startRange() {
  const party = await getParty(true);
  if ((party.Members || []).length > 1) throw fail('O Campo de treinamento só abre com você sozinho no grupo', 409);
  const s = await getSession();
  const body = { gameType: 'ShootingRange', module: '' };
  try { await glz('POST', `/parties/v1/players/${s.puuid}/startsoloexperience`, body); } catch (e) { await logFailure('start range', e); throw e; }
  forgetParty();
  return { ok: true };
}

// ---------- agent select ----------
// Everyone picks at the same time, so there are no turns as in League; what the phone tap is tied
// to is the match: a tap meant for one agent select never lands on the next one.
let pregameId = { puuid: null, matchId: null };

// Fair play: picking opens only once agent select has loaded on the PC, plus a few seconds, as long
// as a player sitting at the PC would need to see the screen. The phone can then never be faster
// than a person at the PC, which is what makes instalockers unfair. "Loaded" is the first time the
// game's own presence says agent select and Riot's server says the selection is running.
// The wait is 10% of the selection time, between 2 and 5 s: 5 s in an 80 s select, less in the short
// selects of modes like Deathmatch.
let pregameSeen = { matchId: null, at: 0, grace: 5000 };
function markPregameSeen(match) {
  if (match.PregameState !== 'character_select_active' || pregameSeen.matchId === match.ID) return;
  const grace = Math.min(5000, Math.max(2000, (match.PhaseTimeRemainingNS || 0) / 1e6 * 0.1));
  pregameSeen = { matchId: match.ID, at: Date.now(), grace };
}
const unlockAt = matchId => (pregameSeen.matchId === matchId ? pregameSeen.at + pregameSeen.grace : Infinity);

async function currentPregame() {
  const s = await getSession();
  const r = await glz('GET', `/pregame/v1/players/${s.puuid}`).catch(e => { if (e.status === 404) return null; throw e; });
  pregameId = { puuid: s.puuid, matchId: r?.MatchID || null };
  return pregameId.matchId;
}

async function readPregame(matchId) {
  return glz('GET', `/pregame/v1/matches/${matchId}`);
}

function summarizePregame(match, puuid, cat) {
  const players = match.AllyTeam?.Players || [];
  const me = players.find(p => p.Subject === puuid) || {};
  const readAt = Date.now();
  const map = cat?.maps?.[match.MapID];
  return {
    matchId: match.ID,
    unlockAt: unlockAt(match.ID),
    state: match.PregameState || '',
    deadline: readAt + Math.max(0, (match.PhaseTimeRemainingNS || 0) / 1e6),
    queueId: match.QueueID || '',
    map: map ? { id: map.id, name: map.name } : null,
    selected: me.CharacterID || '',
    locked: me.CharacterSelectionState === 'locked',
    allies: players.map(p => ({
      agentId: p.CharacterID || '', locked: p.CharacterSelectionState === 'locked', isMe: p.Subject === puuid,
    })),
    enemyLocked: match.EnemyTeamLockCount || 0,
    enemySize: match.EnemyTeamSize || 0,
    // an ally's hover doesn't block an agent, only their lock does
    unavailable: players.filter(p => p.Subject !== puuid && p.CharacterSelectionState === 'locked' && p.CharacterID).map(p => p.CharacterID),
  };
}

async function myPregameSlot(matchId) {
  const current = await currentPregame();
  if (!current) throw fail('Você não está na seleção de agentes', 409);
  if (matchId && current !== matchId) throw fail('A seleção de agentes mudou — confira a tela e tente de novo', 409);
  const s = await getSession();
  const match = await readPregame(current);
  markPregameSeen(match);
  return { match, me: (match.AllyTeam?.Players || []).find(p => p.Subject === s.puuid) || {} };
}

function checkUnlocked(matchId) {
  const wait = unlockAt(matchId) - Date.now();
  if (wait > 0) throw fail(wait === Infinity ? 'A seleção ainda não abriu no PC' : `A seleção libera em ${Math.ceil(wait / 1000)} s`, 409);
}

// Keep the last failure on disk so problems in real games can be diagnosed afterwards.
async function logFailure(step, err) {
  if (!ui) console.log(`${step} falhou: ${err.status || ''} ${err.message}`);
  const match = pregameId.matchId ? await readPregame(pregameId.matchId).catch(() => null) : null;
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'debug-last-error.json'),
      JSON.stringify({ time: new Date().toISOString(), step, status: err.status, riotCode: err.riotCode, message: err.message, pregame: match }, null, 2));
  } catch {}
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Hover an agent. Only reported as done once Riot's server shows it on this player.
async function hover(agentId, matchId) {
  if (!UUID.test(agentId)) throw fail('Agente desconhecido', 400);
  const { match, me } = await myPregameSlot(matchId);
  checkUnlocked(match.ID);
  if (me.CharacterSelectionState === 'locked') throw fail('Já travado — o agente não foi trocado', 409);
  try {
    await glz('POST', `/pregame/v1/matches/${match.ID}/select/${agentId}`);
  } catch (e) { await logFailure(`select ${agentId}`, e); throw e; }
  for (const end = Date.now() + 3000; Date.now() < end; await sleep(250)) {
    const { me: after } = await myPregameSlot(match.ID);
    if (after.CharacterID?.toLowerCase() === agentId.toLowerCase()) return { agentId };
  }
  throw fail('O jogo não aceitou a escolha — tente de novo', 502);
}

// Lock in. "Travado ✓" only reaches the phone after the server has been re-read and shows the lock.
async function doLockIn(agentId, matchId) {
  const { match, me } = await myPregameSlot(matchId);
  checkUnlocked(match.ID);
  agentId ||= me.CharacterID;
  if (!agentId || !UUID.test(agentId)) throw fail('Escolha um agente primeiro', 400);
  if (me.CharacterSelectionState === 'locked') {
    if (me.CharacterID?.toLowerCase() === agentId.toLowerCase()) return { agentId, type: 'lock' };
    throw fail('Você já travou outro agente', 409);
  }
  let lastError = null;
  try {
    await glz('POST', `/pregame/v1/matches/${match.ID}/lock/${agentId}`);
  } catch (e) { lastError = e; await logFailure(`lock ${agentId}`, e); }
  for (const end = Date.now() + (lastError ? 800 : 3000); Date.now() < end; await sleep(250)) {
    const { me: after } = await myPregameSlot(match.ID);
    if (after.CharacterSelectionState === 'locked') return { agentId: after.CharacterID, type: 'lock' };
  }
  throw fail(lastError ? `NÃO travou — o jogo disse: ${lastError.message}` : 'NÃO travou — o jogo não aceitou', 502);
}

// One hover or lock at a time, so two quick taps never race each other; a newer hover replaces an older one.
let actionQueue = Promise.resolve();
let hoverSeq = 0;
function lockIn(agentId, matchId) {
  const run = actionQueue.then(() => doLockIn(agentId, matchId));
  actionQueue = run.catch(() => {});
  return run;
}
function queueHover(agentId, matchId) {
  const mine = ++hoverSeq;
  const run = actionQueue.then(() => (mine === hoverSeq ? hover(agentId, matchId) : { superseded: true }));
  actionQueue = run.catch(() => {});
  return run;
}

// ---------- state loop ----------
let state = { connected: false, reason: 'riot' };
let stateAt = Date.now();
let refreshSeq = 0, appliedSeq = 0;
// Refreshes can overlap (the loop plus one after each phone action); never let an older one
// overwrite newer data.
const applyState = (s, seq) => { if (seq < appliedSeq) return; appliedSeq = seq; state = s; stateAt = Date.now(); };
let player = null;
let pregameReadAt = 0;
let gameAnswered = false;
let missedScans = 0;

// Riot's servers (party, names) sometimes take seconds to answer. The loop waits for them only this
// long: a slower answer is used on the next loop, so the game's phase still reaches the phone every
// second instead of looking like a lost connection. After a phone action it waits in full, so the
// phone sees the result of what it just did.
const REMOTE_WAIT_MS = 600;
const lobbyRead = { seq: 0, applied: 0, running: null, forgot: 0, summary: null };
function readLobby(puuid, fresh) {
  // one read on its way is enough, unless the party changed after it left (a phone action forgot it)
  if (lobbyRead.running && !fresh && lobbyRead.forgot === partyCache.forgot) return lobbyRead.running;
  const seq = ++lobbyRead.seq;
  lobbyRead.forgot = partyCache.forgot;
  const run = getParty(fresh)
    .then(party => summarizeParty(party, puuid))
    .then(lobby => {
      if (seq < lobbyRead.applied) return;
      lobbyRead.applied = seq;
      lobbyRead.summary = lobby;
      // shown as soon as it arrives: a loop that started earlier must not hide it until the next one
      if (state.phase === 'Lobby' || state.phase === 'Matchmaking') state = { ...state, lobby };
    }, () => {})
    .finally(() => { if (lobbyRead.running === run) lobbyRead.running = null; });
  lobbyRead.running = run;
  return run;
}

async function refresh(waitFull = false) {
  const seq = ++refreshSeq;
  const setState = s => applyState(s, seq);
  const wait = promise => waitFull ? promise : Promise.race([promise, sleep(REMOTE_WAIT_MS)]);
  if (!riot) {
    riot = findRiotClient();
    if (!riot) { missedScans++; setState({ connected: false, reason: 'riot' }); return; }
    missedScans = 0; session = null; player = null; ownedCache.list = null; lobbyRead.summary = null;
  }

  let s, presence;
  try {
    s = await getSession();
    presence = await myPresence(s.puuid);
  } catch (e) {
    if (!e.status || e.status === 401 || e.status === 403) {
      // refused or a stale lockfile: the Riot Client is gone
      riot = null; session = null;
      if (gameAnswered) console.log('Valorant fechou.');
      gameAnswered = false;
      setState({ connected: false, reason: 'riot' });
    } else {
      if (gameAnswered && e.code === 'NO_GAME') console.log('Valorant fechou.');
      if (e.code === 'NO_GAME') { gameAnswered = false; session = null; }
      setState({ connected: false, reason: e.code === 'NO_LOGIN' ? 'login' : 'game' });
    }
    return;
  }
  if (!gameAnswered) { gameAnswered = true; console.log('Conectado ao Valorant.'); }

  if (!player) {
    const c = await tryLocal('/chat/v1/session');
    player = c?.game_name ? `${c.game_name}#${c.game_tag}` : null;
  }

  // No presence: the game is starting up or was just closed; re-read the launch arguments next time,
  // which also tells a closed game apart.
  if (!presence) session = null;
  const phase = presence ? phaseOf(presence) : 'Loading';
  const next = { connected: true, phase, player };

  if (phase === 'Lobby' || phase === 'Matchmaking') {
    // Coming back from a match, the party seen before it is no longer the truth: show none until the new one is read.
    if (state.phase !== 'Lobby' && state.phase !== 'Matchmaking') lobbyRead.summary = null;
    // The party is only re-read every 5 s (and right after a phone action), not on every loop.
    await wait(readLobby(s.puuid, phase !== state.phase));
  } else if (phase === 'Pregame') {
    try {
      const matchId = pregameId.puuid === s.puuid && pregameId.matchId ? pregameId.matchId : await currentPregame();
      // Riot's server is asked every 2 s; the phone's countdown ticks on its own in between.
      if (matchId && state.pregame?.matchId === matchId && Date.now() - pregameReadAt < 2000) {
        next.pregame = state.pregame;
      } else if (matchId) {
        const match = await readPregame(matchId);
        pregameReadAt = Date.now();
        markPregameSeen(match);
        const pg = summarizePregame(match, s.puuid, await getCatalog().catch(() => null));
        pg.available = await ownedAgents().catch(() => null);
        next.pregame = pg;
      }
    } catch (e) {
      if (e.status === 404) pregameId.matchId = null; // that agent select is over
      // one slow or refused read keeps the last picture; the phone says Riot is late after 5 s
      else if (state.pregame) return;
    }
  }
  // leaving agent select: the next one must load on the PC again before picking opens
  if (phase !== 'Pregame') { pregameId.matchId = null; pregameSeen = { matchId: null, at: 0, grace: 5000 }; }

  // Private messages, in any phase (a friend can write during a match too).
  await wait(refreshChat().catch(() => {}));
  next.chat = { unread: chatState.unread, last: chatState.last };

  // the newest party there is, even one that arrived while this loop was waiting on something else
  if ((phase === 'Lobby' || phase === 'Matchmaking') && lobbyRead.summary) next.lobby = lobbyRead.summary;
  setState(next);
}

(async function loop() {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('demorou demais')), 20000); });
  try { await Promise.race([refresh(), guard]); } catch (e) { console.log(`Falha ao atualizar: ${e.message}`); }
  clearTimeout(timer);
  // While the Riot Client is closed: look every 3 s for the first ~20 s, then every 10 s.
  setTimeout(loop, !riot ? (missedScans > 6 ? 10000 : 3000) : 1000);
})();

// ---------- phone-facing HTTP server ----------
const api = {
  'GET /api/state': () => {
    const now = Date.now();
    const s = { ...state, version: VERSION, stateAgeMs: now - stateAt, serverTime: now };
    if (s.pregame) {
      const wait = unlockAt(s.pregame.matchId) - now;
      // unlockInMs: 0 = open, -1 = agent select hasn't loaded on the PC yet
      s.pregame = { ...s.pregame, timeLeftMs: Math.max(0, s.pregame.deadline - now), unlockInMs: wait === Infinity ? -1 : Math.max(0, wait) };
      delete s.pregame.unlockAt;
    }
    return s;
  },
  'GET /api/agents': () => getCatalog().then(c => c.agents),
  'POST /api/queue': ({ queueId }) => {
    if (!QUEUES.has(queueId)) throw fail('Modo desconhecido', 400);
    return partyAction('POST', '/queue', { queueID: queueId });
  },
  'POST /api/queue/start': () => partyAction('POST', '/matchmaking/join'),
  'POST /api/queue/stop': () => partyAction('POST', '/matchmaking/leave'),
  'POST /api/hover': ({ agentId, matchId }) => queueHover(String(agentId || ''), String(matchId || '')),
  'POST /api/lock': ({ agentId, matchId }) => lockIn(String(agentId || ''), String(matchId || '')),
  'GET /api/loadout': () => getLoadout(),
  'GET /api/skins': ({ weapon }) => getSkins(weapon),
  'POST /api/skin': ({ weaponId, skinId, chromaId }) => setSkin(weaponId, skinId, chromaId),
  'POST /api/party/invite': ({ riotId, puuid }) => invite({ riotId, puuid }),
  'POST /api/party/kick': ({ puuid }) => kick(String(puuid || '')),
  'POST /api/party/open': ({ open }) => partyAction('POST', '/accessibility', { accessibility: open ? 'OPEN' : 'CLOSED' }),
  'POST /api/party/join': ({ partyId }) => joinParty(String(partyId || '')),
  'POST /api/range': () => startRange(),
  'GET /api/friends': () => getFriends(true).then(list => list.filter(f => f.online).map(f => ({ ...f, unread: chatState.unreadBy[f.pid] || 0 }))),
  'GET /api/chat': ({ pid }) => getMessages(pid),
  'POST /api/chat': ({ pid, message }) => sendMessage(String(pid || ''), message),
};

const ACTION_NAMES = {
  '/api/queue': 'trocar modo', '/api/queue/start': 'entrar na fila', '/api/queue/stop': 'sair da fila',
  '/api/hover': 'escolher agente', '/api/lock': 'travar', '/api/skin': 'trocar skin',
  '/api/party/invite': 'convidar', '/api/party/kick': 'remover do grupo', '/api/party/open': 'abrir/fechar o grupo',
  '/api/party/join': 'entrar no grupo', '/api/range': 'abrir o Campo de treinamento', '/api/chat': 'mensagem',
};

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
};
const FONTS = ['teko-latin-600-normal', 'teko-latin-700-normal', 'inter-latin-400-normal', 'inter-latin-500-normal', 'inter-latin-600-normal', 'inter-latin-700-normal',
  'ibm-plex-mono-latin-400-normal', 'ibm-plex-mono-latin-500-normal', 'ibm-plex-mono-latin-600-normal'];
for (const f of FONTS) STATIC[`/fonts/${f}.woff2`] = [`fonts/${f}.woff2`, 'font/woff2'];

// Agent icons and map art, proxied from valorant-api.com's image host and kept in memory, so the
// phone loads them from the PC like everything else (and fast, after the first time).
const MEDIA = {
  icon: id => [`https://media.valorant-api.com/agents/${id}/displayicon.png`],
  map: id => [`https://media.valorant-api.com/maps/${id}/listviewicon.png`],
  // some chromas only have a small icon instead of the full render
  skin: id => [`https://media.valorant-api.com/weaponskinchromas/${id}/fullrender.png`, `https://media.valorant-api.com/weaponskinchromas/${id}/displayicon.png`],
  card: id => [`https://media.valorant-api.com/playercards/${id}/smallart.png`],
};
const mediaCache = new Map();

function send(res, status, body, type = 'application/json') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(type === 'application/json' ? JSON.stringify(body) : body);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

const keyFails = new Map(); // ip -> wrong pairing codes in a row
function keyOk(req) {
  const given = Buffer.from(String(req.headers['x-key'] || ''));
  const want = Buffer.from(config.key);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 1e4) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
  });
}

function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map(i => i.address)
    .sort((a, b) => Number(!/^(192\.168|10\.|172\.)/.test(a)) - Number(!/^(192\.168|10\.|172\.)/.test(b)))
    .map(ip => `http://${ip}:${port}/#k=${config.key}`);
}

// The last phone that polled, for the status shown in the console window.
let phone = { ip: null, lastSeen: 0 };

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (STATIC[pathname] && req.method === 'GET') {
      const [file, type] = STATIC[pathname];
      if (type === 'font/woff2') { // fonts never change within a version: let the phone cache them
        const buf = readPublic(file);
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=604800' });
        return res.end(buf);
      }
      return send(res, 200, readPublic(file), type);
    }

    // Pairing page with a QR code — only shown on this PC.
    if (pathname === '/pair' && req.method === 'GET') {
      if (!isLocal(req)) return send(res, 403, 'Abra esta página no PC que está rodando o Valorant Remote.', 'text/plain; charset=utf-8');
      const codes = await Promise.all(lanUrls().map(async url => ({
        url, svg: await QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'L' }),
      })));
      const page = readPublic('pair.html').toString('utf8')
        .replace('__CODES__', JSON.stringify(codes).replace(/</g, '\\u003c'));
      return send(res, 200, page, 'text/html; charset=utf-8');
    }

    // Live status for the PC's QR/status page (this PC only).
    // Host check stops a web page in a PC browser from reaching this through DNS rebinding.
    if (pathname === '/local-status' && req.method === 'GET' && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '')) {
      if (!isLocal(req)) return send(res, 403, { error: 'Só neste PC' });
      return send(res, 200, {
        version: VERSION, update, key: config.key, urls: lanUrls(),
        game: { connected: !!state.connected, reason: state.reason || '', phase: state.phase || '', player: state.player || '' },
        phone: { connected: Date.now() - phone.lastSeen < 6000, ever: !!phone.ip || !!config.everPaired, ip: phone.ip },
      });
    }

    // The phone's alert sounds: an audio file of the player's own choice in the "sons" folder next to
    // the settings, if there is one (the app ships no sound of its own; without a file the phone
    // makes its own tone or speaks).
    const sound = /^\/sound\/(partida-encontrada|selecao-de-agente)$/.exec(pathname);
    if (sound && req.method === 'GET') {
      const dir = path.join(DATA_DIR, 'sons');
      const types = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4' };
      const file = Object.keys(types).map(ext => path.join(dir, sound[1] + ext)).find(f => fs.existsSync(f));
      if (!file) return send(res, 404, { error: 'sem som personalizado' });
      const buf = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)], 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      return res.end(buf);
    }

    // Agent icons, map art, skin pictures and player cards (no key needed — <img> can't send headers).
    const media = /^\/(icon|map|skin|card)\/([0-9a-f-]{36})$/i.exec(pathname);
    if (media && req.method === 'GET') {
      const [, kind, id] = media;
      if (!UUID.test(id)) return send(res, 400, { error: 'id inválido' });
      let buf = mediaCache.get(`${kind}/${id}`);
      if (!buf) {
        for (const url of MEDIA[kind](id.toLowerCase())) {
          const r = await fetch(url, { signal: AbortSignal.timeout(8000) }).catch(() => null);
          if (r?.ok) { buf = Buffer.from(await r.arrayBuffer()); break; }
        }
        if (!buf) return send(res, 404, { error: 'sem imagem' });
        if (mediaCache.size < 600) mediaCache.set(`${kind}/${id}`, buf);
      }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }

    const handler = api[`${req.method} ${pathname}`];
    if (!handler) return send(res, 404, { error: 'Não encontrado' });
    const ip = req.socket.remoteAddress;
    const fails = keyFails.get(ip);
    if (fails && fails.count >= 10 && Date.now() < fails.until) return send(res, 429, { error: 'Muitos códigos errados — espere um minuto' });
    if (!keyOk(req)) {
      const f = keyFails.get(ip) || { count: 0, until: 0 };
      f.count++; if (f.count >= 10) f.until = Date.now() + 60000;
      keyFails.set(ip, f);
      if (keyFails.size > 1000) keyFails.clear();
      return send(res, 401, { error: 'Código de pareamento errado ou ausente' });
    }
    keyFails.delete(ip);
    if (!isLocal(req)) {
      phone = { ip: req.socket.remoteAddress.replace('::ffff:', ''), lastSeen: Date.now() };
      if (!config.everPaired) { config.everPaired = true; saveConfig(); }
    }
    const body = req.method === 'POST' ? await readBody(req) : Object.fromEntries(new URL(req.url, 'http://x').searchParams);
    const result = await handler(body);
    if (req.method === 'POST' && pathname !== '/api/hover') {
      const agent = result?.agentId && catalog?.agents.find(a => a.id.toLowerCase() === result.agentId.toLowerCase())?.name;
      const what = agent || (result?.skin ? `${result.weapon}: ${result.skin}` : result?.invited || (result?.to ? `para ${result.to}` : ''));
      console.log(`Celular: ${ACTION_NAMES[pathname]}${what ? ` ${what}` : ''} ✓`);
    }
    if (req.method === 'POST') { pregameReadAt = 0; await refresh(true).catch(() => {}); } // so the phone's next poll sees the result
    return send(res, 200, result ?? { ok: true });
  } catch (e) {
    if (pathname.startsWith('/api/') && req.method === 'POST') console.log(`Celular: ${ACTION_NAMES[pathname] || pathname} falhou — ${e.message}`);
    return send(res, e.status && e.status < 600 ? e.status : 500, { error: e.message });
  }
});

// ---------- starting up ----------
function listenOn(p) {
  return new Promise((resolve, reject) => {
    const onError = e => { server.off('listening', onListening); reject(e); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(p, '0.0.0.0');
  });
}

// Is the program on this port another Valorant Remote (any version)? Every version serves this title.
function isValorantRemoteOn(p) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: p, path: '/', timeout: 1500 }, res => {
      let body = '';
      res.on('data', c => { if (body.length < 4000) body += c; });
      res.on('end', () => resolve(body.includes('<title>Valorant Remote</title>')));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

// The process listening on a port, as { pid, name }. Matches netstat's address columns
// (a listening socket's remote address is 0.0.0.0:0 or [::]:0), not its translated state word.
function portOwner(p) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('netstat', ['-ano'], { windowsHide: true, timeout: 5000 }, (_e, out = '') => {
      const re = new RegExp(`^\\s*TCP\\s+\\S+:${p}\\s+(?:0\\.0\\.0\\.0:0|\\[::\\]:0)\\s+\\S+\\s+(\\d+)\\s*$`, 'i');
      const pid = Number(out.split(/\r?\n/).map(l => re.exec(l)?.[1]).find(Boolean));
      if (!pid) return resolve(null);
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (_e2, o2 = '') => {
        resolve({ pid, name: /^"([^"]+)"/.exec(o2.trim())?.[1] || 'outro programa' });
      });
    });
  });
}

async function start() {
  const wanted = port;
  // The window recorded as running (possibly on another port, or an older version after an update).
  await closeRecordedInstance();
  try { return await listenOn(port); } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }

  if (await isValorantRemoteOn(port)) {
    // An older Valorant Remote window: close it and take its place, so a paired phone keeps working.
    const owner = await portOwner(port);
    if (owner && owner.pid !== process.pid) {
      try { process.kill(owner.pid); } catch {}
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        try {
          await listenOn(port);
          console.log('Fechei a outra janela do Valorant Remote e assumi o lugar dela.');
          return;
        } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
      }
    }
    console.log(`Outro Valorant Remote na porta ${port} não pôde ser fechado (rodando como admin?).`);
  } else {
    const owner = await portOwner(port);
    console.log(`A porta ${port} está em uso por ${owner?.name || 'outro programa'} — deixei ele em paz.`);
  }

  // Never close someone else's program: move to the next free port instead.
  for (let p = wanted + 1; p <= wanted + 20; p++) {
    try {
      await listenOn(p);
      port = p;
      console.log(`Usando a porta ${p} — escaneie o QR code novo no celular.`);
      return;
    } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error(`As portas ${wanted}–${wanted + 20} estão todas em uso.`);
}

// Closes the Valorant Remote recorded in instance.json, after checking that the recorded process
// really is Valorant Remote (Windows reuses process ids).
async function closeRecordedInstance() {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(INSTANCE_PATH, 'utf8')); } catch { return; }
  if (!rec?.pid || rec.pid === process.pid) return;
  try { process.kill(rec.pid, 0); } catch { return; } // not running any more
  if (!(await isValorantRemoteOn(rec.port))) return;
  if ((await portOwner(rec.port))?.pid !== rec.pid) return;
  try { process.kill(rec.pid); } catch { return; }
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try { process.kill(rec.pid, 0); } catch {
      console.log(rec.version && rec.version !== VERSION
        ? `Fechei o Valorant Remote ${rec.version} e assumi o lugar dele.`
        : 'Fechei a outra janela do Valorant Remote e assumi o lugar dela.');
      return;
    }
  }
}

function recordInstance() {
  try { fs.writeFileSync(INSTANCE_PATH, JSON.stringify({ pid: process.pid, port, version: VERSION })); } catch {}
  process.on('exit', () => {
    try { if (JSON.parse(fs.readFileSync(INSTANCE_PATH, 'utf8')).pid === process.pid) fs.rmSync(INSTANCE_PATH); } catch {}
  });
}

// ---------- self-update (the exe only) ----------
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
// Restarting takes a few seconds, so never do it while a queue or agent select could be missed.
const SAFE_TO_RESTART = new Set(['Lobby', 'InGame', 'Range', 'Loading']);
let update = { status: process.env.VALORANT_REMOTE_NO_UPDATE || !updater.REPO ? 'off' : 'checking' };
let updateBusy = false;

async function checkForUpdates() {
  if (updateBusy || update.status === 'off' || update.status === 'ready' || update.status === 'installing') return;
  updateBusy = true;
  try {
    const info = await updater.checkForUpdate(VERSION);
    if (!info) { update = { status: 'latest' }; return; }
    if (!sea) {
      if (update.version !== info.version) console.log(`A versão ${info.version} está disponível — baixe no GitHub.`);
      update = { status: 'available', version: info.version };
      return;
    }
    update = { status: 'downloading', version: info.version };
    console.log(`Baixando a atualização ${info.version}…`);
    const staged = await updater.downloadUpdate(info, process.execPath);
    update = { status: 'ready', version: info.version, staged };
    console.log(`Atualização ${info.version} baixada e verificada.`);
    installWhenSafe();
  } catch (e) {
    update = { status: 'failed' };
    console.log(`Falha ao procurar atualização: ${e.message}`);
  } finally {
    updateBusy = false;
  }
}

function installWhenSafe() {
  let told = false;
  const timer = setInterval(() => {
    if (state.connected && !SAFE_TO_RESTART.has(state.phase)) {
      if (!told) { told = true; console.log('A atualização instala depois desta fila / seleção de agentes.'); }
      return;
    }
    clearInterval(timer);
    installUpdate();
  }, 2000);
}

function installUpdate() {
  const exe = process.execPath;
  try {
    updater.applyUpdate(update.staged, exe);
  } catch (e) {
    update = { status: 'failed' };
    return console.log(`A atualização não pôde ser instalada (${e.message}) — mantendo a ${VERSION}.`);
  }
  update = { ...update, status: 'installing' };
  console.log(`Iniciando o Valorant Remote ${update.version}…`);
  // The new version takes over from this one (see closeRecordedInstance). This one keeps
  // serving until then, and puts the old exe back if the new one never shows up.
  const target = update.version;
  let rolledBack = false;
  const rollback = () => {
    if (rolledBack) return; rolledBack = true;
    try {
      fs.renameSync(exe, exe + '.failed');
      fs.renameSync(exe + '.old', exe);
      fs.rmSync(exe + '.failed', { force: true });
    } catch {}
    update = { status: 'failed' };
    console.log(`A atualização ${target} não iniciou — continuo na ${VERSION}.`);
  };
  const child = BACKGROUND
    ? spawn(exe, ['--background'], { detached: true, windowsHide: true, stdio: 'ignore' }) // straight back into the tray
    : spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${exe}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', rollback); // e.g. antivirus blocked the new exe
  child.unref();
  setTimeout(rollback, 60000).unref();
}

start().then(onListening).catch(e => fatal(e.message));

function onListening() {
  recordInstance();
  if (sea) updater.cleanupOld(process.execPath);
  setTimeout(checkForUpdates, 5000);
  setInterval(checkForUpdates, UPDATE_EVERY_MS).unref();
  getCatalog().catch(e => console.log(e.message)); // warm up, so the agent grid is ready before agent select
  if (ui) {
    const tick = () => ui.update({
      urls: lanUrls(),
      key: config.key,
      version: VERSION,
      update,
      game: { connected: !!state.connected, phase: state.phase, player: state.player },
      phone: { connected: Date.now() - phone.lastSeen < 6000, ever: !!phone.ip, ip: phone.ip },
    });
    tick();
    setInterval(tick, 500);
  } else if (!BACKGROUND) { // not a terminal, so no live screen: a plain banner
    console.log('\n  O Valorant Remote está rodando.\n');
    console.log('  No celular (mesmo Wi-Fi), abra:');
    for (const u of lanUrls()) console.log(`    ${u}`);
    console.log(`\n  Código de pareamento: ${config.key}`);
    console.log(`  QR code para escanear: http://localhost:${port}/pair\n`);
  }
  if (BACKGROUND) startTray();
  // Opened by the player (the shortcut passes --open) or first run: show the window right away.
  if (process.argv.includes('--open') || (BACKGROUND && !config.everPaired)) openPairPage();
}

// The PC page opens as a window of its own (Edge's app mode, which ships with Windows), so it looks
// like an app and doesn't get lost among the browser's tabs. Without Edge, a normal browser tab.
function openPairPage() {
  const url = `http://localhost:${port}/pair`;
  if (process.platform !== 'win32') return exec(`open "${url}"`);
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
    .map(dir => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(f => fs.existsSync(f));
  if (!edge) return exec(`start "" "${url}"`);
  spawn(edge, [`--app=${url}`, '--window-size=1120,760'], { detached: true, stdio: 'ignore' }).unref();
}

function startTray() {
  const iconPath = path.join(DATA_DIR, 'tray.ico');
  try { fs.writeFileSync(iconPath, sea ? Buffer.from(sea.getAsset('icon.ico')) : fs.readFileSync(path.join(__dirname, 'assets', 'icon.ico'))); } catch {}
  const statusPath = path.join(DATA_DIR, 'tray-status.txt');
  const writeStatus = () => {
    const game = state.connected ? 'Valorant ✓' : 'Valorant fechado';
    const phoneOk = Date.now() - phone.lastSeen < 6000 ? 'Celular ✓' : 'Celular desconectado';
    try { fs.writeFileSync(statusPath, `Valorant Remote · ${game} · ${phoneOk}`); } catch {}
  };
  writeStatus();
  setInterval(writeStatus, 2000).unref();
  tray.startTray({ iconPath, statusPath, onShow: openPairPage, onQuit: () => process.exit(0) });
}
