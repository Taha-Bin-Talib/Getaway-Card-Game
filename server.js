'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const multi = require('./multi/rooms');            // Bluff + Jack Thief rooms (own protocol, own socket path)

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const num = (v, d) => (v !== undefined && v !== '' && !isNaN(+v) ? +v : d);
const SETTLE_MS = num(process.env.SETTLE_MS, 1800);        // how long a finished trick stays on the table
const FORFEIT_MS = num(process.env.SETTLE_MS, 3400);       // ...and the throw-in-your-cards finish
const THULLA_MS = num(process.env.SETTLE_MS, 2600);        // ...and a Thulla (pick-up) trick
const CONSENT_MS = num(process.env.CONSENT_MS, 15000);     // how long the asked player has to answer a hand request
const TURN_MS = num(process.env.TURN_MS, 30000);           // time to make your move before the server plays for you
const REQUEST_MAX_CARDS = 5;                                // a hand can only be requested from a player holding FEWER than this many cards
const BOT_MS = Math.max(1, num(process.env.BOT_MS, 4000)); // auto-play delay for disconnected players
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
};

/* ---------- card helpers ---------- */
const SUITS = ['S', 'H', 'D', 'C'];
const MIN_PLAYERS = 3, MAX_PLAYERS = 8, MAX_SPECTATORS = 2;
const rank = c => parseInt(c, 10);
const suit = c => c.slice(-1);
const RN = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
const label = c => (RN[rank(c)] || rank(c)) + SYM[suit(c)];
const sortHand = h => h.sort((a, b) => SUITS.indexOf(suit(a)) - SUITS.indexOf(suit(b)) || rank(b) - rank(a));

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function newDeck() {
  const d = [];
  for (const s of SUITS) for (let r = 2; r <= 14; r++) d.push(r + s);
  return shuffle(d);
}

/* ---------- rooms ---------- */
const rooms = new Map();
const uid = () => crypto.randomBytes(8).toString('hex');
function roomCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join(''); } while (rooms.has(c));
  return c;
}
function makeRoom() {
  return {
    code: roomCode(), players: [], hostId: null, settings: { requestMode: 'elimination' },
    phase: 'lobby', stage: 'lobby', trick: null, trickNo: 0, discarded: 0, loserId: null,
    seq: 0, event: null, outCounter: 0, lastActive: Date.now(), chat: [],
    turn: null, consent: null, pick: null, settle: null, lastTrick: null, fxSeq: 0,
    timer: null, gen: 0, duelSeen: false, turnUntil: 0,
  };
}
const { solve } = require('./duel');
const byId = (room, id) => room.players.find(p => p.id === id);
const seatOf = (room, p) => room.players.indexOf(p);
const nonOut = room => room.players.filter(p => !p.out);

function activeFrom(room, startSeat) {
  const n = room.players.length, out = [];
  for (let i = 0; i < n; i++) {
    const p = room.players[(startSeat + i) % n];
    if (p.hand.length > 0) out.push(p);
  }
  return out;
}
function nextActiveAfter(room, p) {
  const n = room.players.length, s = seatOf(room, p);
  for (let i = 1; i < n; i++) {
    const q = room.players[(s + i) % n];
    if (q.hand.length > 0) return q;
  }
  return null;
}
function setEvent(room, type, text) { room.event = { seq: ++room.seq, type, text }; }

/* Run fn after ms (or right now when ms <= 0). Only one pending timer per room;
   the timer is tied to the current game so a stale one can never fire in a new game. */
function later(room, ms, fn) {
  clearTimeout(room.timer); room.timer = null;
  if (ms <= 0) return fn();
  const gen = room.gen;
  room.timer = setTimeout(() => {
    room.timer = null;
    if (room.gen !== gen || room.phase !== 'playing') return;
    try { fn(); } catch (e) { console.error(e); }
    broadcast(room);
  }, ms);
}

/* ---------- game flow ---------- */
function startGame(room) {
  clearTimeout(room.timer); room.timer = null; room.gen++;
  room.phase = 'playing'; room.stage = 'turn';
  for (let i = room.players.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [room.players[i], room.players[j]] = [room.players[j], room.players[i]]; }   // new random seating every game
  room.loserId = null; room.discarded = 0; room.trickNo = 0; room.outCounter = 0;
  room.consent = null; room.pick = null; room.settle = null; room.lastTrick = null; room.fxSeq = 0; room.duelSeen = false; room.forfeit = null;
  room.players.forEach(p => { p.hand = []; p.out = false; p.place = 0; p.reveal = null; p.requestedThisTurn = false; });
  const deck = newDeck();
  deck.forEach((c, i) => room.players[i % room.players.length].hand.push(c));
  room.players.forEach(p => sortHand(p.hand));
  const leader = room.players.find(p => p.hand.includes('14S'));
  setEvent(room, 'start', `${leader.name} opens with A♠`);
  newTrick(room, leader, true);
  playCard(room, leader, '14S');
}

function newTrick(room, leader, first = false) {
  room.trickNo++;
  const order = activeFrom(room, seatOf(room, leader)).map(p => p.id);
  room.trick = { first, leadSuit: null, plays: [], order, pos: 0 };
  setTurn(room, order[0]);
}

function setTurn(room, pid) {
  room.stage = 'turn';
  room.turn = pid;
  room.consent = null; room.pick = null; room.settle = null;
  const p = byId(room, pid);
  if (p) p.requestedThisTurn = false;          // one hand request per turn
  room.turnUntil = Date.now() + TURN_MS;       // 30-second move timer
  scheduleBot(room);
}

function legalCards(room, p) {
  if (room.phase !== 'playing' || room.stage !== 'turn' || room.turn !== p.id) return [];
  const t = room.trick;
  if (t.plays.length === 0) return t.first ? p.hand.filter(c => c === '14S') : p.hand.slice();
  const same = p.hand.filter(c => suit(c) === t.leadSuit);
  if (same.length) return same;
  return t.first ? p.hand.filter(c => rank(c) < 10) : p.hand.slice();   // first round, no spade: any card below 10
}

function playCard(room, p, cardId) {
  const t = room.trick;
  p.hand.splice(p.hand.indexOf(cardId), 1);
  p.reveal = null;
  const isLead = t.plays.length === 0;
  const off = !isLead && suit(cardId) !== t.leadSuit;
  if (isLead) t.leadSuit = suit(cardId);
  t.plays.push({ pid: p.id, card: cardId });
  room.turn = null;
  if (off && !t.first) return resolveThulla(room, p, cardId);   // the first round can never be a Thulla
  advance(room, p);
}

function advance(room, mover) {
  const t = room.trick;
  t.pos++;
  // first round: no-spade players throw a card below 10 (or pass if they have none)
  while (t.pos < t.order.length && t.first) {
    const q = byId(room, t.order[t.pos]);
    if (q.hand.some(c => suit(c) === t.leadSuit || rank(c) < 10)) break;   // can follow with a spade, or throw a card below 10
    t.pos++;                                                                // otherwise passes
  }
  if (t.pos >= t.order.length) return resolveNormal(room);
  setTurn(room, t.order[t.pos]);
}

function highest(room) {
  const t = room.trick;
  let best = null;
  for (const pl of t.plays) if (suit(pl.card) === t.leadSuit && (!best || rank(pl.card) > rank(best.card))) best = pl;
  return best;
}

/* ---- trick resolution (the finished trick stays on the table for a moment) ---- */
function resolveThulla(room, thrower, card) {
  const t = room.trick;
  const best = highest(room);
  const taker = byId(room, best.pid);
  const plays = t.plays.slice();
  const text = `THULLA! ${taker.name} picks up ${plays.length} cards`;
  room.stage = 'settle'; room.turn = null; room.consent = null;
  room.settle = { kind: 'thulla', toId: taker.id, bestPid: taker.id, text };
  setEvent(room, 'thulla', text);
  later(room, THULLA_MS, () => {
    taker.hand.push(...plays.map(x => x.card));
    sortHand(taker.hand);
    room.lastTrick = { id: ++room.fxSeq, kind: 'thulla', toId: taker.id, plays };
    room.settle = null;
    finishTrick(room, taker);
  });
}

function resolveNormal(room) {
  const t = room.trick;
  const best = highest(room);
  const winner = byId(room, best.pid);
  const plays = t.plays.slice();
  room.stage = 'settle'; room.turn = null; room.consent = null;
  room.settle = { kind: 'discard', toId: null, bestPid: winner.id, text: `${winner.name} wins the trick` };
  if (t.first) setEvent(room, 'info', 'First round safe — cards discarded');
  later(room, SETTLE_MS, () => {
    room.discarded += plays.length;
    room.lastTrick = { id: ++room.fxSeq, kind: 'discard', toId: null, plays };
    room.settle = null;
    afterDiscard(room, winner);
  });
}

/* The winner of a discarded trick normally leads next.
   FINAL DUEL (exactly two players still in the game): if a player's LAST card wins the trick,
   they are not safe — they must blindly pick one card from the other player's hand and lead it.
   If their last card LOSES the trick, they are out/safe and the game ends. */
function afterDiscard(room, winner) {
  const live = nonOut(room);
  if (live.length === 2) {
    const empty = live.filter(p => p.hand.length === 0);
    if (empty.length === 1 && empty[0] === winner) {
      const other = live.find(p => p !== winner);
      if (checkForfeit(room, winner, other, true)) return;
      return startPick(room, winner, other);
    }
  }
  const leader = winner.hand.length > 0 ? winner : nextActiveAfter(room, winner);
  finishTrick(room, leader);
}

/* FINAL DUEL: if one player can no longer win in ANY line of play, the game is decided. That player throws all
   their cards on the table and is the Bhabhi (the client plays the throw-in animation during this short pause). */
function checkForfeit(room, lead, other, pick) {
  if (room.noForfeit || !lead || !other) return false;
  if (lead.hand.length + other.hand.length > 10 || (!pick && (!lead.hand.length || !other.hand.length))) return false;
  const hands = [lead.hand, other.hand], r = solve(hands, 0, pick);
  if (r.doomed === null) return false;
  const loser = r.doomed === 0 ? lead : other;
  const text = `${loser.name} can’t win any more — throws in their cards!`;
  room.stage = 'settle'; room.turn = null; room.consent = null; room.pick = null;
  room.settle = { kind: 'forfeit', toId: null, bestPid: null, loserId: loser.id, text };
  room.forfeit = { pid: loser.id, cards: sortHand(loser.hand.slice()) };
  setEvent(room, 'forfeit', text);
  later(room, FORFEIT_MS, () => {
    room.settle = null;
    room.players.forEach(q => { if (q !== loser) markOut(room, q); });     // the other player is safe
    endGame(room, loser);
  });
  return true;
}

function startPick(room, picker, other) {
  room.trickNo++;
  room.trick = { first: false, leadSuit: null, plays: [], order: [picker.id, other.id], pos: 0 };
  room.stage = 'pick'; room.turn = picker.id; room.consent = null;
  room.pick = { pid: picker.id, fromId: other.id, perm: shuffle(other.hand.map((_, i) => i)) };
  room.turnUntil = Date.now() + TURN_MS;
  setEvent(room, 'duel', `⚔ ${picker.name}'s last card won — picks a card from ${other.name}`);
  scheduleBot(room);
}

function doPick(room, p, i) {
  const pk = room.pick;
  if (room.phase !== 'playing' || room.stage !== 'pick' || !pk || pk.pid !== p.id) return 'You can’t pick a card right now.';
  if (!Number.isInteger(i) || i < 0 || i >= pk.perm.length) return 'Pick one of the cards.';
  const other = byId(room, pk.fromId);
  clearTimeout(room.timer); room.timer = null;
  const card = other.hand.splice(pk.perm[i], 1)[0];   // blind pick (random permutation hides hand order)
  p.hand.push(card);
  room.pick = null;
  setEvent(room, 'pick', `${p.name} picked a card from ${other.name}`);
  if (other.hand.length === 0) {                       // took their very last card: they are safe, picker is stuck with it
    markOuts(room);
    return endGame(room, p);
  }
  room.stage = 'turn';
  playCard(room, p, card);                             // ...and deals it straight away
  return null;
}

function markOut(room, p) { if (!p.out) { p.out = true; p.place = ++room.outCounter; } }
function markOuts(room) { for (const p of room.players) if (p.hand.length === 0) markOut(room, p); }

function finishTrick(room, leader) {
  markOuts(room);
  const active = room.players.filter(p => p.hand.length > 0);
  if (active.length <= 1 || !leader || leader.hand.length === 0) return endGame(room, active[0] || null);
  if (nonOut(room).length === 2 && checkForfeit(room, leader, room.players.find(p => !p.out && p !== leader), false)) return;
  if (!room.duelSeen && nonOut(room).length === 2) {
    room.duelSeen = true;
    setEvent(room, 'duel', '⚔ Final duel — two players left!');
  }
  newTrick(room, leader, false);
}

function endGame(room, loser) {
  room.phase = 'over'; room.stage = 'over';
  room.turn = null; room.consent = null; room.pick = null; room.settle = null;
  room.loserId = loser ? loser.id : null;
  clearTimeout(room.timer); room.timer = null;
  if (loser) setEvent(room, 'over', `${loser.name} is the Bhabhi!`);
  else setEvent(room, 'over', 'Nobody is the Bhabhi — draw!');
}

/* ---- hand requests: BEFORE you deal your card, and the asked player must agree ---- */
function canRequest(room, p) {
  if (room.phase !== 'playing' || room.stage !== 'turn' || room.turn !== p.id) return null;
  if (p.requestedThisTurn || room.settings.requestMode === 'off') return null;
  const t = room.trick;
  if (t.first || p.hand.length === 0 || nonOut(room).length <= 2) return null;   // not in the opening trick / final duel
  const target = byId(room, t.order[t.pos + 1]);                                   // next player, who hasn't played yet
  if (!target || target === p || target.hand.length === 0) return null;
  if (target.hand.length >= REQUEST_MAX_CARDS) return null;                        // only players with fewer than 5 cards can be asked
  return target;
}

function doRequest(room, p) {
  const target = canRequest(room, p);
  if (!target) return 'You cannot request a hand right now.';
  p.requestedThisTurn = true;
  if (!target.connected) {
    setEvent(room, 'request', `${target.name} is away — request declined`);
    return null;                                          // still your turn, just play
  }
  room.stage = 'consent'; room.turn = null;
  room.consent = { pid: p.id, targetId: target.id, until: Date.now() + CONSENT_MS };
  setEvent(room, 'request', `${p.name} asks ${target.name} for their hand…`);
  later(room, CONSENT_MS, () => resolveConsent(room, false));   // no answer = no
  return null;
}

function doRespond(room, p, accept) {
  if (room.phase !== 'playing' || room.stage !== 'consent' || !room.consent || room.consent.targetId !== p.id) {
    return 'Nobody is asking for your hand right now.';
  }
  resolveConsent(room, !!accept);
  return null;
}

function resolveConsent(room, accept) {
  clearTimeout(room.timer); room.timer = null;
  if (room.stage !== 'consent' || !room.consent) return;
  const p = byId(room, room.consent.pid), target = byId(room, room.consent.targetId), t = room.trick;
  room.consent = null;
  if (!accept) {
    setEvent(room, 'request', `${target.name} refused ${p.name}'s request`);
  } else if (room.settings.requestMode === 'reveal') {
    p.reveal = { name: target.name, hand: sortHand(target.hand.slice()) };
    setEvent(room, 'request', `${target.name} showed their hand to ${p.name}`);
  } else {
    const n = target.hand.length;
    p.hand.push(...target.hand);
    sortHand(p.hand);
    target.hand = [];
    t.order.splice(t.order.indexOf(target.id), 1);
    markOut(room, target);
    setEvent(room, 'request', `${target.name} gave ${n} cards to ${p.name}!`);
  }
  room.stage = 'turn'; room.turn = p.id;                  // back to the requester: now they must play a card
  scheduleBot(room);
}

/* Move timer: a connected player who doesn't move within TURN_MS gets their HIGHEST legal card played
   (highest card of the suit being followed; highest card overall when leading). Disconnected players are
   auto-played quickly (random legal card) so the table never stalls. Duel picks time out randomly. */
function scheduleBot(room) {
  if (room.phase !== 'playing') return;
  if (room.stage !== 'turn' && room.stage !== 'pick') return;   // other stages already run on their own timer
  clearTimeout(room.timer); room.timer = null;
  const p = byId(room, room.turn);
  if (!p) return;
  const stage = room.stage, turn = room.turn, gen = room.gen;
  const remaining = Math.max(0, room.turnUntil - Date.now());
  const wait = p.connected ? remaining : Math.min(remaining, BOT_MS);
  later(room, Math.max(1, wait), () => {
    if (room.gen !== gen || room.stage !== stage || room.turn !== turn) return;
    const due = Date.now() >= room.turnUntil - 5;
    if (p.connected && !due) return scheduleBot(room);          // player is back / not due yet
    if (stage === 'pick') {
      if (p.connected) setEvent(room, 'info', `${p.name} ran out of time — a card was picked for them`);
      return void doPick(room, p, crypto.randomInt(room.pick.perm.length));
    }
    const legal = legalCards(room, p);
    if (!legal.length) return;
    if (p.connected) {
      const card = legal.reduce((a, b) => (rank(b) > rank(a) ? b : a));
      setEvent(room, 'info', `${p.name} ran out of time — highest card played`);
      playCard(room, p, card);
    } else {
      playCard(room, p, legal[crypto.randomInt(legal.length)]);
    }
  });
}

/* ---------- views ---------- */
function view(room, p) {
  const t = room.trick;
  const playing = room.phase === 'playing';
  const consent = playing && room.stage === 'consent' ? room.consent : null;
  const pick = playing && room.stage === 'pick' ? room.pick : null;
  const target = canRequest(room, p);
  return {
    code: room.code, phase: room.phase, stage: room.stage, hostId: room.hostId, settings: room.settings,
    turn: playing && room.stage === 'turn' ? room.turn : null, trickNo: room.trickNo, discarded: room.discarded,
    leadSuit: playing && t ? t.leadSuit : null, firstTrick: playing && t ? t.first : false,
    plays: playing && t ? t.plays : [], loserId: room.loserId,
    settle: playing ? room.settle : null,
    forfeit: playing && room.settle && room.settle.kind === 'forfeit' ? room.forfeit : null,
    consent: consent ? { pid: consent.pid, targetId: consent.targetId, ms: Math.max(0, consent.until - Date.now()) } : null,
    pick: pick ? { pid: pick.pid, fromId: pick.fromId, n: pick.perm.length } : null,
    timer: playing && (room.stage === 'turn' || room.stage === 'pick') && room.turn ? { pid: room.turn, ms: Math.max(0, room.turnUntil - Date.now()) } : null,
    duel: playing && nonOut(room).length === 2,
    lastTrick: room.lastTrick,
    event: room.event,
    players: room.players.map(q => ({ id: q.id, name: q.name, count: q.hand.length, connected: q.connected, out: !!q.out, place: q.place || 0 })),
    spectators: (room.spectators || []).map(q => ({ id: q.id, name: q.name })),
    you: {
      spectator: !!p.spectator, join: p.spectator ? joinMode(room, p) : null,
      id: p.id, hand: p.hand, legal: legalCards(room, p), reveal: p.reveal,
      canRequest: !!target, requestTarget: target ? target.name : null,
      mustPick: !!(pick && pick.pid === p.id),
      mustAnswer: !!(consent && consent.targetId === p.id),
    },
  };
}
function send(ws, o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players) if (p.ws) send(p.ws, { t: 'state', s: view(room, p) });
  for (const sp of room.spectators || []) if (sp.ws) send(sp.ws, { t: 'state', s: view(room, sp) });
}
const everyone = room => [...room.players, ...(room.spectators || [])];

/* ---------- spectators: watch without seeing anyone's cards; at most MAX_SPECTATORS per room ---------- */
function joinMode(room, sp) {          // what the spectator's "Join table" button may do right now
  if (room.phase === 'lobby') return room.players.length < MAX_PLAYERS ? 'now' : 'full';
  if (room.phase === 'over') return sp.queued ? 'queued' : 'queue';
  return 'wait';
}
function addSpectator(room, ws, name) {
  const sp = { id: uid(), token: uid() + uid(), name: cleanName(name, room), ws, connected: true, spectator: true, hand: [], out: false, place: 0, reveal: null, queued: false };
  (room.spectators = room.spectators || []).push(sp);
  ws.ctx = { room, p: sp };
  send(ws, { t: 'joined', code: room.code, token: sp.token, spectator: true });
  send(ws, { t: 'chatlog', log: room.chat });
  return sp;
}
function dropSpectator(room, sp) {
  clearTimeout(sp.dropT);
  room.spectators = (room.spectators || []).filter(q => q !== sp);
}
function promoteSpectator(room, sp) {  // spectator takes a free seat: becomes a normal player with a fresh token
  dropSpectator(room, sp);
  const ws = sp.ws;
  const p = { id: uid(), token: uid() + uid(), name: sp.name, ws, connected: !!ws, hand: [], out: false, place: 0, reveal: null, requestedThisTurn: false };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  if (ws) { ws.ctx = { room, p }; send(ws, { t: 'joined', code: room.code, token: p.token }); }
  return p;
}
function closeRoom(room) {
  clearTimeout(room.timer);
  for (const sp of room.spectators || []) { clearTimeout(sp.dropT); if (sp.ws) { send(sp.ws, { t: 'closed' }); sp.ws.ctx = null; } }
  room.spectators = [];
  rooms.delete(room.code);
}

/* ---------- connection handling ---------- */
const cleanName = (n, room) => {
  let base = String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Player';
  let name = base, i = 2;
  while (room && everyone(room).some(p => p.name.toLowerCase() === name.toLowerCase())) name = `${base} ${i++}`;
  return name;
};

function addPlayer(room, ws, name) {
  const p = { id: uid(), token: uid() + uid(), name: cleanName(name, room), ws, connected: true, hand: [], out: false, place: 0, reveal: null, requestedThisTurn: false };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  ws.ctx = { room, p };
  send(ws, { t: 'joined', code: room.code, token: p.token });
  send(ws, { t: 'chatlog', log: room.chat });
  return p;
}

function reassignHost(room) {                       // keep a connected host so "Play again" always works
  const h = byId(room, room.hostId);
  if (h && h.connected) return;
  const next = room.players.find(q => q.connected);
  if (next) room.hostId = next.id;
}

function removeFromLobby(room, p) {
  room.players = room.players.filter(q => q !== p);
  if (!room.players.length) { closeRoom(room); return; }
  if (room.hostId === p.id) room.hostId = room.players[0].id;
}

const REACTIONS = ['😂', '😢', '😉', '😡', '😮', '👏', '🔥', '👍'];
function chatLimited(p) {                           // max 1 chat/reaction per 600 ms per player
  const now = Date.now();
  if (p.lastChat && now - p.lastChat < 600) return true;
  p.lastChat = now; return false;
}

function handle(ws, m) {
  if ((m.t === 'join' || m.t === 'create') && ws.ctx && ws.ctx.room && rooms.get(ws.ctx.room.code) === ws.ctx.room) return;            // already seated: a double tap must not add a second player
  if (m.t === 'create') {
    const room = makeRoom();
    rooms.set(room.code, room);
    addPlayer(room, ws, m.name);
    return broadcast(room);
  }
  if (m.t === 'join') {
    const room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room) return send(ws, { t: 'error', m: 'Room not found. Check the code.' });
    if (room.phase !== 'lobby' || room.players.length >= MAX_PLAYERS) {           // can't sit down: watch instead
      if ((room.spectators || []).length >= MAX_SPECTATORS) return send(ws, { t: 'error', m: room.phase === 'lobby' ? 'The table is full and both spectator seats are taken.' : 'That game is in progress and both spectator seats are taken.' });
      addSpectator(room, ws, m.name);
      return broadcast(room);
    }
    addPlayer(room, ws, m.name);
    return broadcast(room);
  }
  if (m.t === 'rejoin') {
    const room = rooms.get(String(m.code || '').toUpperCase());
    const p = room && (room.players.find(q => q.token === m.token) || (room.spectators || []).find(q => q.token === m.token));
    if (!p) return send(ws, { t: 'rejoinFail' });
    if (p.ws && p.ws !== ws) { p.ws.ctx = null; try { p.ws.close(); } catch (e) {} }
    p.ws = ws; p.connected = true; ws.ctx = { room, p }; clearTimeout(p.dropT);
    send(ws, { t: 'joined', code: room.code, token: p.token, spectator: !!p.spectator });
    send(ws, { t: 'chatlog', log: room.chat });
    return broadcast(room);
  }
  if (!ws.ctx) return;
  const { room, p } = ws.ctx;
  const isHost = room.hostId === p.id;

  if (p.spectator) {                                  // spectators may only chat, react, take a seat or leave
    switch (m.t) {
      case 'chat': case 'react': break;               // handled below (shared with players)
      case 'joinTable': {
        const mode = joinMode(room, p);
        if (mode === 'now') { promoteSpectator(room, p); return broadcast(room); }
        if (mode === 'queue') { p.queued = true; return broadcast(room); }
        if (mode === 'queued') { p.queued = false; return broadcast(room); }
        return send(ws, { t: 'error', m: mode === 'full' ? 'The table is full.' : 'You can take a seat when this game ends.' });
      }
      case 'leave': ws.ctx = null; dropSpectator(room, p); return broadcast(room);
      default: return;
    }
  }

  switch (m.t) {
    case 'chat': {                                      // text chat (last 60 messages kept per room)
      const text = String(m.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
      if (!text || chatLimited(p)) return;
      const msg = { id: p.id, name: p.name, text, ts: Date.now() };
      room.chat.push(msg); if (room.chat.length > 60) room.chat.shift();
      room.lastActive = Date.now();
      for (const q of everyone(room)) if (q.ws) send(q.ws, { t: 'chat', m: msg });
      return;
    }
    case 'react': {                                     // quick emoji reaction (not stored)
      if (!REACTIONS.includes(m.e) || chatLimited(p)) return;
      for (const q of everyone(room)) if (q.ws) send(q.ws, { t: 'react', pid: p.id, name: p.name, e: m.e });
      return;
    }
    case 'settings':
      if (!isHost || room.phase !== 'lobby') return;
      if (['off', 'elimination', 'reveal'].includes(m.requestMode)) room.settings.requestMode = m.requestMode;
      return broadcast(room);
    case 'kick': {
      if (!isHost || room.phase !== 'lobby') return;
      const q = byId(room, m.id);
      if (!q || q === p) return;
      if (q.ws) { send(q.ws, { t: 'kicked' }); q.ws.ctx = null; }
      removeFromLobby(room, q);
      return broadcast(room);
    }
    case 'start':
      if (!isHost || room.phase !== 'lobby') return;
      if (room.players.length < MIN_PLAYERS) return send(ws, { t: 'error', m: `Need at least ${MIN_PLAYERS} players.` });
      startGame(room);
      return broadcast(room);
    case 'play': {
      if (room.phase !== 'playing' || room.stage !== 'turn' || room.turn !== p.id) return;
      const card = String(m.card);
      if (!legalCards(room, p).includes(card)) return send(ws, { t: 'error', m: 'You can’t play that card.' });
      playCard(room, p, card);
      return broadcast(room);
    }
    case 'request': {
      const err = doRequest(room, p);
      if (err) return send(ws, { t: 'error', m: err });
      return broadcast(room);
    }
    case 'respond': {                                   // asked player: give the hand away (true) or keep it
      const err = doRespond(room, p, m.accept === true);
      if (err) return send(ws, { t: 'error', m: err });
      return broadcast(room);
    }
    case 'pick': {
      const err = doPick(room, p, m.i);
      if (err) return send(ws, { t: 'error', m: err });
      return broadcast(room);
    }
    case 'rematch':
      if (!isHost || room.phase !== 'over') return;
      clearTimeout(room.timer); room.timer = null; room.gen++;
      room.phase = 'lobby'; room.stage = 'lobby'; room.trick = null; room.event = null; room.lastTrick = null;
      room.players = room.players.filter(q => q.connected);
      room.players.forEach(q => { q.hand = []; q.out = false; q.place = 0; q.reveal = null; });
      if (!room.players.some(q => q.id === room.hostId) && room.players.length) room.hostId = room.players[0].id;
      for (const sp of (room.spectators || []).filter(q => q.queued && q.connected)) { if (room.players.length < MAX_PLAYERS) promoteSpectator(room, sp); else sp.queued = false; }
      return broadcast(room);
    case 'leave': {
      ws.ctx = null;
      if (room.phase === 'lobby') { removeFromLobby(room, p); if (rooms.has(room.code)) broadcast(room); }
      else { p.connected = false; p.ws = null; reassignHost(room); scheduleBot(room); broadcast(room); }
      return;
    }
  }
}

/* ---------- http + ws ---------- */
const seo = require('./seo');
const zlib = require('zlib');
const GZIP = new Set(['.html', '.js', '.css', '.svg', '.txt', '.xml', '.ico']);
const cacheCtl = ext => ext === '.html' ? 'public, max-age=0, must-revalidate'
  : ext === '.css' || ext === '.js' ? 'public, max-age=0, must-revalidate' : 'public, max-age=604800';   // revalidated each visit (ETag -> 304), so new game pickers and fixes appear straight away
const BOOT_V = Date.now().toString(36);                       // new URL for every script/stylesheet on each deploy, so no browser can hold an old copy
const pageCache = new Map();                                  // enhanced html, keyed by host + file + mtime

function sendHttp(req, res, code, type, body, extra = {}) {
  const ext = extra.ext || '', headers = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding', ...extra.headers };
  if (extra.etag) { headers.ETag = extra.etag; if (req.headers['if-none-match'] === extra.etag) { res.writeHead(304, headers); return res.end(); } }
  if (GZIP.has(ext) && body.length > 800 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { body = zlib.gzipSync(body); headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(code, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
  let u;
  try { u = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (u === '/healthz') { res.writeHead(200); return res.end('ok'); }
  const base = seo.origin(req);
  if (u === '/robots.txt') return sendHttp(req, res, 200, MIME['.txt'], seo.robots(base), { ext: '.txt', headers: { 'Cache-Control': 'public, max-age=3600' } });
  if (u === '/sitemap.xml') return sendHttp(req, res, 200, 'application/xml; charset=utf-8', seo.sitemap(base), { ext: '.xml', headers: { 'Cache-Control': 'public, max-age=3600' } });
  if (/^\/google[0-9a-f]+\.html$/.test(u)) {                  // Search Console ownership file: served exactly as is, no redirect or tag injection
    return fs.readFile(path.join(PUB, u), (e, d) => e ? sendHttp(req, res, 404, 'text/plain', 'Not found') : sendHttp(req, res, 200, 'text/html; charset=utf-8', d, { headers: { 'Cache-Control': 'public, max-age=3600' } }));
  }
  // one URL per page: /index.html -> /, /about.html -> /about, /games/bluff/ -> /games/bluff
  if (u.endsWith('.html') || (u.length > 1 && u.endsWith('/'))) {
    const clean = u === '/index.html' ? '/' : u.replace(/\.html$/, '').replace(/\/+$/, '') || '/';
    res.writeHead(301, { Location: clean + (req.url.includes('?') ? '?' + req.url.split('?')[1] : '') }); return res.end();
  }
  if (u === '/') u = '/index.html';
  const clean = u === '/index.html' ? '/' : u.replace(/\.html$/, '');
  if (!path.extname(u)) u += '.html';                        // clean URLs: /play -> play.html, /games/bluff -> games/bluff.html
  const f = path.normalize(path.join(PUB, u));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.stat(f, (e, st) => {
    if (e || !st.isFile()) {
      return sendHttp(req, res, 404, 'text/html; charset=utf-8', '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Page not found | Jack of All</title><body style="font-family:Georgia,serif;background:#06402a;color:#fff;text-align:center;padding:60px 16px"><h1>Page not found</h1><p><a style="color:#f5c542" href="/">Back to Jack of All</a></p>', { ext: '.html' });
    }
    const ext = path.extname(f), etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}${ext === '.html' ? '-' + base.length : ''}"`;
    const type = MIME[ext] || 'application/octet-stream', headers = { 'Cache-Control': cacheCtl(ext) };
    fs.readFile(f, (err, d) => {
      if (err) { res.writeHead(500); return res.end(); }
      if (ext === '.html') {
        const key = base + '|' + f + '|' + st.mtimeMs;
        let html = pageCache.get(key);
        if (!html) { if (pageCache.size > 200) pageCache.clear(); html = seo.enhance(d.toString('utf8'), clean, base, st.mtimeMs).replace(/((?:src|href)="\/[^"?]+\.(?:js|css))"/g, '$1?v=' + BOOT_V + '"'); pageCache.set(key, html); }
        return sendHttp(req, res, 200, type, html, { ext, headers, etag: etag + '-' + require('crypto').createHash('md5').update(base).digest('hex').slice(0, 6) });
      }
      sendHttp(req, res, 200, type, d, { ext, headers, etag });
    });
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });          // Thulla (path /)
const wssMulti = new WebSocketServer({ noServer: true, maxPayload: 4096 });     // Bluff + Jack Thief (path /ws/games)
server.on('upgrade', (req, socket, head) => {
  const target = req.url.split('?')[0] === '/ws/games' ? wssMulti : wss;
  target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, req));
});
wssMulti.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', data => { let m; try { m = JSON.parse(data.toString()); } catch (e) { return; } try { multi.handle(ws, m); } catch (e) { console.error(e); } });
  ws.on('close', () => multi.disconnect(ws));
  ws.on('error', () => {});
});
setInterval(() => {                                   // drop dead sockets so players show as disconnected (and are auto-played)
  for (const ws of wssMulti.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) { /* ignore */ } }
  multi.sweep();
}, 15000).unref();
wss.on('connection', ws => {
  ws.isAlive = true; ws.ctx = null;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    try { handle(ws, m); } catch (e) { console.error(e); send(ws, { t: 'error', m: 'Server error.' }); }
  });
  ws.on('close', () => {
    const c = ws.ctx; if (!c) return;
    const { room, p } = c;
    if (p.ws !== ws) return;
    p.ws = null; p.connected = false;
    if (p.spectator) {                                  // short grace so a refresh can rejoin
      p.dropT = setTimeout(() => { if (!p.connected) { dropSpectator(room, p); broadcast(room); } }, 15000); p.dropT.unref && p.dropT.unref();
      return;
    }
    if (room.phase === 'lobby') { removeFromLobby(room, p); if (rooms.has(room.code)) broadcast(room); }
    else { reassignHost(room); scheduleBot(room); broadcast(room); }
  });
});

setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); });
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!room.players.some(p => p.connected) && now - room.lastActive > 30 * 60 * 1000) closeRoom(room);
  }
}, 30000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Thulla server running on http://localhost:${PORT}`));
} else {
  // loaded by the rule tests: expose internals, don't open a port
  module.exports = { server, REACTIONS, finishTrick, broadcast, handle, makeRoom, addPlayer, startGame, newTrick, playCard, doRequest, doRespond, doPick, view, rooms, sortHand };
}
