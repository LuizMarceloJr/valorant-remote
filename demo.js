// Demo mode: a fake Riot Client and fake Riot servers, so you can try the phone app without Valorant.
// `node demo.js` starts the fake and Valorant Remote together. Agent names and icons still come from
// valorant-api.com, like in a real game, so the PC needs internet for those.
'use strict';
const http = require('http');

const MOCK_PORT = 5998;
const ME = '11111111-2222-3333-4444-555555555555';
const PARTY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const MATCH = 'ffffffff-0000-1111-2222-333333333333';
// Real agent ids: Jett, Omen, Sova and Killjoy for the teammates; the account "owns" a few more
// than the starter agents, so the rest show up greyed out.
const A = {
  jett: 'add6443a-41bd-e414-f6ad-e58d267f4e95', omen: '8e253930-4c05-31dd-1b6c-968525494517',
  sova: '320b2a48-4d9b-a075-30f1-1f93a9b638fa', killjoy: '1e58de9c-4950-5125-93e9-a0aee9f98746',
  reyna: 'a3bfb853-43b2-7238-a4f1-ad90e9e46bcc', raze: 'f94c3b30-42be-e959-889c-5aa313dba261',
  cypher: '117ed9e3-49f3-6512-3ccf-0cada7e3823b', viper: '707eab51-4836-f488-046a-cda6bf494859',
};
const OWNED = [A.omen, A.killjoy, A.reyna, A.raze, A.cypher, A.viper];

// DEMO_FAST=1 shortens every timer, for screenshots.
const T = process.env.DEMO_FAST === '1'
  ? { queue: 3000, found: 2000, select: 45000, game: 8000, range: 12000 }
  : { queue: 6000, found: 3000, select: 80000, game: 20000, range: 30000 };
// DEMO_SLOW_MS=1800 makes Riot's servers (party, agent select) answer that late, as they sometimes do
// in real games, to see what the phone shows then.
const SLOW_MS = Number(process.env.DEMO_SLOW_MS) || 0;

let phase = 'MENUS', partyState = 'DEFAULT', queueId = 'unrated', queuedAt = 0, foundAt = 0, pregame = null, gameEnd = 0;
let flow = 'Matchmaking'; // 'ShootingRange' while in the Range

// Friends: one in Valorant, one in League, one offline. Messages to the Valorant friend get an answer.
const REGION = 'br1';
const F = [
  { puuid: '22222222-0000-0000-0000-000000000001', name: 'Parceiro', tag: 'BR1', product: 'valorant', card: '9fb348bc-41a0-91ad-8a3e-818035c4e561' },
  { puuid: '22222222-0000-0000-0000-000000000002', name: 'Amiga do LoL', tag: 'LOL', product: 'league_of_legends' },
  { puuid: '22222222-0000-0000-0000-000000000003', name: 'Sumido', tag: 'OFF', product: null },
  { puuid: '22222222-0000-0000-0000-000000000004', name: 'Convidador', tag: 'GG', product: 'valorant' },
];
const pid = puuid => `${puuid}@${REGION}.pvp.net`;
const MY_PID = pid(ME);
let members = [{ Subject: ME, IsOwner: true, IsReady: true, PlayerIdentity: { PlayerCardID: '9fb348bc-41a0-91ad-8a3e-818035c4e561' } }];
let accessibility = 'CLOSED';
// an invite waiting for this player, from "Convidador"
let receivedInvites = [{ ID: 'inv-1', PartyID: 'bbbbbbbb-0000-0000-0000-000000000009', InvitedBySubject: F[3].puuid }];
let partyId = PARTY;
const messages = []; // { id, cid, pid, body, time, read }
let msgSeq = 1;
function addMessage(cid, from, body) {
  messages.push({ id: `m${msgSeq++}`, cid, pid: from, name: from === MY_PID ? 'Jogador' : F.find(f => pid(f.puuid) === from)?.name, body, time: String(Date.now()), read: from === MY_PID, type: 'chat' });
}
addMessage(pid(F[0].puuid), pid(F[0].puuid), 'bora jogar?');

function newPregame() {
  const now = Date.now();
  const ally = (Subject, lockAt, agent) => ({ Subject, CharacterID: '', CharacterSelectionState: '', lockAt, agent });
  pregame = {
    start: now,
    players: [
      ally('ally-1', 6000, A.jett), ally('ally-2', 14000, A.omen), ally(ME), ally('ally-3', 24000, A.sova), ally('ally-4', 38000, A.killjoy),
    ],
    enemyLocks: [9000, 17000, 30000, 44000, 60000],
  };
}

function advance() {
  const now = Date.now();
  if (partyState === 'MATCHMAKING' && now - queuedAt > T.queue) { partyState = 'MATCHMADE_GAME_STARTING'; foundAt = now; }
  if (partyState === 'MATCHMADE_GAME_STARTING' && now - foundAt > T.found) { partyState = 'DEFAULT'; phase = 'PREGAME'; newPregame(); }
  if (phase === 'PREGAME') {
    const t = now - pregame.start;
    for (const p of pregame.players) {
      if (p.agent && t > p.lockAt - 3000 && !p.CharacterID) { p.CharacterID = p.agent; p.CharacterSelectionState = 'selected'; }
      if (p.agent && t > p.lockAt) p.CharacterSelectionState = 'locked';
    }
    const me = pregame.players.find(p => p.Subject === ME);
    if (t > T.select) {
      if (me.CharacterSelectionState !== 'locked') { phase = 'MENUS'; pregame = null; console.log('[demo] o tempo acabou sem travar — partida cancelada'); return; }
      phase = 'INGAME'; gameEnd = now + T.game; pregame = null;
    }
  }
  if (phase === 'INGAME' && now > gameEnd) { phase = 'MENUS'; flow = 'Matchmaking'; }
}

function pregameJson() {
  const t = Date.now() - pregame.start;
  // Like the real servers: a selection shows up a moment after it was accepted.
  const players = pregame.players.map(p => p.Subject === ME && Date.now() < (p.showAt || 0) ? { ...p, CharacterID: p.shownAgent } : p);
  return {
    ID: MATCH, Version: Date.now(), PregameState: 'character_select_active', MapID: '/Game/Maps/Ascent/Ascent', QueueID: queueId,
    AllyTeam: { TeamID: 'Blue', Players: players.map(({ Subject, CharacterID, CharacterSelectionState }) => ({ Subject, CharacterID, CharacterSelectionState, PregamePlayerState: 'joined' })) },
    EnemyTeam: null, EnemyTeamSize: 5, EnemyTeamLockCount: pregame.enemyLocks.filter(x => t > x).length,
    PhaseTimeRemainingNS: Math.max(0, T.select - t) * 1e6,
  };
}

function presence() {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64');
  const priv = {
    isValid: true,
    matchPresenceData: { sessionLoopState: phase, provisioningFlow: flow, matchMap: '', queueId },
    partyPresenceData: { partyId, isPartyOwner: members.find(x => x.Subject === ME)?.IsOwner, partyState, partySize: members.length },
  };
  const friend = f => ({
    puuid: f.puuid, pid: pid(f.puuid), product: f.product, state: 'chat', game_name: f.name, game_tag: f.tag,
    private: f.product === 'valorant' ? b64({ isValid: true, matchPresenceData: { sessionLoopState: 'MENUS' } }) : '',
  });
  return { presences: [{ puuid: ME, product: 'valorant', state: 'chat', private: b64(priv) }, ...F.filter(f => f.product).map(friend)] };
}

// The fake collection: every weapon starts with its standard skin, and the account owns the first three
// other skins of each weapon (all levels and variants). Built from valorant-api.com's weapon list on
// first use, so the ids are real and the phone shows real pictures.
let collection = null;
async function getCollection() {
  if (collection) return collection;
  const r = await (await fetch('https://valorant-api.com/v1/weapons', { signal: AbortSignal.timeout(10000) })).json();
  const levels = [], chromas = [], guns = [];
  for (const w of r.data) {
    const std = w.skins.find(s => s.uuid === w.defaultSkinUuid);
    guns.push({ ID: w.uuid, SkinID: std.uuid, SkinLevelID: std.levels[0].uuid, ChromaID: std.chromas[0].uuid, Attachments: [] });
    for (const s of w.skins.filter(s => s.uuid !== w.defaultSkinUuid && s.levels.length && s.chromas.length).slice(0, 3)) {
      levels.push(...s.levels.map(l => l.uuid));
      chromas.push(...s.chromas.slice(1).map(c => c.uuid));
    }
  }
  collection = { levels, chromas, standard: guns.map(g => g.SkinLevelID), loadout: { Subject: ME, Version: 1, Guns: guns, Sprays: [], Identity: {}, Incognito: false } };
  return collection;
}

const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const notFound = res => json(res, 404, { httpStatus: 404, errorCode: 'RESOURCE_NOT_FOUND', message: 'not found' });

http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', async () => {
    const p = new URL(req.url, 'http://x').pathname, m = req.method;
    if (SLOW_MS && /^\/(parties|pregame)\//.test(p)) await new Promise(r => setTimeout(r, SLOW_MS));
    advance();
    const body = raw ? JSON.parse(raw) : {};
    const route = `${m} ${p}`;
    let match;

    // the Riot Client on this PC
    if (route === 'GET /entitlements/v1/token') return json(res, 200, { accessToken: 'demo', token: 'demo', subject: ME });
    if (route === 'GET /chat/v1/session') return json(res, 200, { game_name: 'Jogador', game_tag: 'DEMO', puuid: ME, pid: MY_PID });
    if (route === 'GET /chat/v4/presences') return json(res, 200, presence());

    // friends and private chat (the Riot Client's own chat)
    if (route === 'GET /chat/v4/friends') return json(res, 200, { friends: F.map(f => ({ puuid: f.puuid, pid: pid(f.puuid), game_name: f.name, game_tag: f.tag, region: REGION })) });
    if (route === 'GET /chat/v6/messages') {
      const cid = new URL(req.url, 'http://x').searchParams.get('cid');
      return json(res, 200, { messages: messages.filter(x => !cid || x.cid === cid) });
    }
    if (route === 'POST /chat/v6/messages') {
      if (!body.cid || !body.message) return json(res, 400, { message: 'cid and message required' });
      addMessage(body.cid, MY_PID, body.message);
      const friend = F.find(f => pid(f.puuid) === body.cid && f.product);
      // an online friend answers a couple of seconds later, so the phone's new-message alert can be seen
      if (friend) setTimeout(() => addMessage(body.cid, body.cid, `(${friend.name}) recebi: "${body.message}"`), 2500);
      return json(res, 200, {});
    }
    if (route === 'GET /chat/v7/conversations') {
      const cids = [...new Set(messages.map(x => x.cid))];
      return json(res, 200, { conversations: cids.map(cid => ({ cid, type: 'chat', unread_count: messages.filter(x => x.cid === cid && !x.read).length })) });
    }
    if (route === 'POST /chat/v7/conversations/read') { for (const x of messages) if (x.cid === body.cid) x.read = true; return json(res, 204); }

    // player names
    if (route === 'PUT /name-service/v2/players') {
      const all = [{ puuid: ME, name: 'Jogador', tag: 'DEMO' }, ...F];
      return json(res, 200, (body || []).map(id => { const x = all.find(a => a.puuid === id); return { Subject: id, GameName: x?.name || '', TagLine: x?.tag || '', DisplayName: '' }; }));
    }
    if (route === 'GET /product-session/v1/external-sessions') return json(res, 200, {
      demo: { productId: 'valorant', launchConfiguration: { arguments: ['-ares-deployment=br', '-config-endpoint=https://shared.na.a.pvp.net'] } },
    });

    // Riot's servers: party and queue
    if (route === `GET /parties/v1/players/${ME}`) return json(res, 200, { Subject: ME, CurrentPartyID: partyId, Invites: receivedInvites });
    if (route === `GET /parties/v1/parties/${partyId}`) return json(res, 200, {
      ID: partyId, State: partyState, Members: members, Accessibility: accessibility,
      MatchmakingData: { QueueID: queueId }, QueueEntryTime: partyState === 'MATCHMAKING' ? new Date(queuedAt).toISOString() : '0001-01-01T00:00:00Z',
      EligibleQueues: ['competitive', 'unrated', 'swiftplay', 'spikerush', 'deathmatch', 'hurm', 'ggteam'],
    });
    const owner = members.find(x => x.Subject === ME)?.IsOwner;
    if (route === `POST /parties/v1/parties/${partyId}/queue`) { queueId = body.queueID; return json(res, 200, {}); }
    if (route === `POST /parties/v1/parties/${partyId}/matchmaking/join`) {
      if (phase !== 'MENUS') return json(res, 400, { errorCode: 'PARTY_NOT_IDLE', message: 'Party is not idle' });
      partyState = 'MATCHMAKING'; queuedAt = Date.now(); return json(res, 200, {});
    }
    if (route === `POST /parties/v1/parties/${partyId}/matchmaking/leave`) { if (partyState === 'MATCHMAKING') partyState = 'DEFAULT'; return json(res, 200, {}); }
    if (route === `POST /parties/v1/parties/${partyId}/accessibility`) {
      if (!owner) return json(res, 403, { errorCode: 'PARTY_NOT_OWNER', message: 'Not the owner' });
      accessibility = body.accessibility; return json(res, 200, {});
    }
    // invite by Riot ID: a friend who is in Valorant accepts two seconds later
    if ((match = new RegExp(`^/parties/v1/parties/${partyId}/invites/name/([^/]+)/tag/([^/]+)$`).exec(p)) && m === 'POST') {
      const [n, t] = [decodeURIComponent(match[1]), decodeURIComponent(match[2])];
      const f = F.find(x => x.name.toLowerCase() === n.toLowerCase() && x.tag.toLowerCase() === t.toLowerCase());
      if (!f) return json(res, 404, { errorCode: 'PLAYER_DOES_NOT_EXIST', message: 'Player does not exist' });
      if (f.product === 'valorant' && !members.some(x => x.Subject === f.puuid)) {
        setTimeout(() => members.push({ Subject: f.puuid, IsOwner: false, IsReady: true, PlayerIdentity: { PlayerCardID: f.card || '' } }), 2000);
      }
      return json(res, 200, {});
    }
    // kick (the leader removing someone)
    if ((match = /^\/parties\/v1\/players\/([0-9a-f-]{36})$/.exec(p)) && m === 'DELETE') {
      if (!owner) return json(res, 403, { errorCode: 'PARTY_NOT_OWNER', message: 'Not the owner' });
      members = members.filter(x => x.Subject !== match[1]); return json(res, 204);
    }
    // accept an invite: this player moves to the inviter's party, where the inviter leads
    if ((match = new RegExp(`^/parties/v1/players/${ME}/joinparty/([0-9a-f-]{36})$`).exec(p)) && m === 'POST') {
      const inv = receivedInvites.find(x => x.PartyID === match[1]);
      if (!inv) return json(res, 404, { errorCode: 'INVITE_NOT_FOUND', message: 'No such invite' });
      partyId = inv.PartyID; receivedInvites = [];
      members = [{ Subject: inv.InvitedBySubject, IsOwner: true, IsReady: true, PlayerIdentity: {} }, { Subject: ME, IsOwner: false, IsReady: true, PlayerIdentity: { PlayerCardID: '9fb348bc-41a0-91ad-8a3e-818035c4e561' } }];
      return json(res, 200, {});
    }
    // the Range
    if (route === `POST /parties/v1/players/${ME}/startsoloexperience`) {
      // like Riot's server: the body must say which solo experience, or the request is refused
      if (!raw) return json(res, 400, { errorCode: 'JSON_PARSE_ERROR', message: 'JSON decode failure' });
      if (body.gameType !== 'ShootingRange') return json(res, 400, { errorCode: 'BAD_PARAMETER', message: `gameType ${body.gameType}` });
      if (members.length > 1) return json(res, 400, { errorCode: 'PARTY_TOO_LARGE', message: 'Solo only' });
      phase = 'INGAME'; flow = 'ShootingRange'; gameEnd = Date.now() + T.range; return json(res, 200, {});
    }

    // owned agents
    if (route === `GET /store/v1/entitlements/${ME}/01bb38e1-da47-4e6a-9b3d-945fe4655707`) return json(res, 200, {
      ItemTypeID: '01bb38e1-da47-4e6a-9b3d-945fe4655707', Entitlements: OWNED.map(ItemID => ({ TypeID: '', ItemID })),
    });

    // skins: owned items and the loadout
    if (p.startsWith('/store/v1/entitlements/') || p.startsWith('/personalization/')) {
      let c;
      try { c = await getCollection(); } catch (e) { return json(res, 503, { message: `demo sem internet: ${e.message}` }); }
      if (route === `GET /store/v1/entitlements/${ME}/e7c63390-eda7-46e0-bb7a-a6abdacd2433`) return json(res, 200, { Entitlements: c.levels.map(ItemID => ({ ItemID })) });
      if (route === `GET /store/v1/entitlements/${ME}/3ad1b2b2-acdb-4524-852f-954a76ddae0a`) return json(res, 200, { Entitlements: c.chromas.map(ItemID => ({ ItemID })) });
      if (route === `GET /personalization/v3/players/${ME}/playerloadout`) return json(res, 200, c.loadout);
      if (route === `PUT /personalization/v3/players/${ME}/playerloadout`) {
        // like Riot's server: refuse anything not in the collection
        const bad = (body.Guns || []).find(g => !c.standard.includes(g.SkinLevelID) && !c.levels.includes(g.SkinLevelID));
        if (bad) return json(res, 400, { errorCode: 'INVALID_LOADOUT', message: 'Item not owned' });
        c.loadout = { ...body, Version: c.loadout.Version + 1 };
        return json(res, 200, c.loadout);
      }
    }

    // agent select
    if (route === `GET /pregame/v1/players/${ME}`) return pregame ? json(res, 200, { Subject: ME, MatchID: MATCH }) : notFound(res);
    if (!pregame) return notFound(res);
    if (route === `GET /pregame/v1/matches/${MATCH}`) return json(res, 200, pregameJson());
    if ((match = new RegExp(`^/pregame/v1/matches/${MATCH}/(select|lock)/([0-9a-f-]{36})$`).exec(p)) && m === 'POST') {
      const me = pregame.players.find(x => x.Subject === ME);
      const id = match[2];
      if (me.CharacterSelectionState === 'locked') return json(res, 400, { errorCode: 'PREGAME_PLAYER_ALREADY_LOCKED', message: 'Already locked' });
      if (pregame.players.some(x => x.Subject !== ME && x.CharacterSelectionState === 'locked' && x.CharacterID === id)) {
        return json(res, 409, { errorCode: 'CHARACTER_ALREADY_TAKEN', message: 'Agent already taken' });
      }
      if (match[1] === 'select') { me.shownAgent = me.CharacterID; me.showAt = Date.now() + 700; } else me.showAt = 0;
      me.CharacterID = id;
      me.CharacterSelectionState = match[1] === 'lock' ? 'locked' : 'selected';
      return json(res, 200, pregameJson());
    }
    json(res, 404, { message: `O demo não tem ${route}` });
  });
}).listen(MOCK_PORT, '127.0.0.1', () => {
  console.log(`[demo] Valorant falso rodando na porta ${MOCK_PORT}`);
  if (process.argv.includes('--mock-only')) return; // e.g. to test the built exe
  process.env.VALORANT_LOCAL_URL = process.env.VALORANT_REMOTE_URL = `http://127.0.0.1:${MOCK_PORT}`;
  require('./server');
});
