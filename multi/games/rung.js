'use strict';
// RUNG (Court Piece / Rang) — 4 players, two partnerships (partners sit opposite: seats 0&2 vs 1&3), 52 cards.
// Deal 5 cards each; the player to the dealer's right looks at them and names the Rung (trump); the remaining
// 8 cards each are then dealt and the caller leads. Follow suit if you can; otherwise trump or discard.
// Highest trump wins a trick, else the highest card of the suit led. First team to 7 of the 13 tricks wins the deal
// (1 point; a "Court" — the first seven tricks without the opponents taking one — earns a bonus point).
// The losing team deals next. First team to the match target wins.
// DOUBLE SIR (setting): tricks are not taken straight away. Their cards stay in a pile in the middle; a player who wins
// two tricks in a row (the second being trick 3 or later) collects the whole pile for their team, and needs a fresh
// two-trick streak to collect again. Whoever wins the 13th trick takes whatever pile is left. A team scores a deal
// once it has COLLECTED 7 tricks.
const crypto = require('crypto');
const { later, setEvent, num } = require('../net');
const { rank, suit, newDeck, shuffle, sortHand, SYM } = require('../cards');

const cfg = {
  TURN_MS: num(process.env.TURN_MS, 30000),
  SETTLE_MS: num(process.env.SETTLE_MS, 1600),
  DEAL_MS: num(process.env.DEAL_MS, 4200),
  BOT_MS: Math.max(1, num(process.env.BOT_MS, 2500)),
};
const SUIT_NAME = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
const DIR = -1;                                               // play passes anti-clockwise (to the right), as in the usual Pakistani arrangement
const byId = (room, id) => room.players.find(p => p.id === id);
const teamOf = (room, p) => room.players.indexOf(p) % 2;
const seatFrom = (room, from, steps) => room.players[(room.players.indexOf(from) + DIR * steps + 40) % 4];

/* ───────── rules helpers ───────── */
function legalCards(g, p) {
  const t = g.trick;
  if (!t || !t.plays.length) return p.hand.slice();
  const follow = p.hand.filter(c => suit(c) === t.leadSuit);
  return follow.length ? follow : p.hand.slice();
}
function trickWinner(g) {
  const { leadSuit, plays } = g.trick;
  let best = plays[0];
  const beats = (a, b) => {                                     // does card a beat the current best b?
    const ta = suit(a) === g.trump, tb = suit(b) === g.trump;
    if (ta !== tb) return ta;
    if (suit(a) !== suit(b)) return false;                      // off-suit, non-trump: never wins
    return rank(a) > rank(b);
  };
  for (const pl of plays.slice(1)) if (beats(pl.card, best.card)) best = pl;
  return best.pid;
}

/* ───────── computer play (also used for timeouts) ───────── */
function bestTrump(hand) {
  const score = { S: 0, H: 0, D: 0, C: 0 };
  for (const c of hand) score[suit(c)] += 3 + (rank(c) >= 11 ? rank(c) - 8 : 0);
  return Object.keys(score).sort((a, b) => score[b] - score[a] || (a < b ? -1 : 1))[0];
}
function aiPlay(room, p) {
  const g = room.g, legal = legalCards(g, p), t = g.trick, tr = g.trump;
  const low = a => a.reduce((b, c) => (rank(c) < rank(b) ? c : b));
  const high = a => a.reduce((b, c) => (rank(c) > rank(b) ? c : b));
  if (!t.plays.length) {
    const aces = legal.filter(c => suit(c) !== tr && rank(c) === 14);
    if (aces.length) return aces[0];
    const side = legal.filter(c => suit(c) !== tr);
    const pool = side.length ? side : legal;
    const bySuit = {}; pool.forEach(c => { (bySuit[suit(c)] = bySuit[suit(c)] || []).push(c); });
    const longest = Object.values(bySuit).sort((a, b) => b.length - a.length)[0];
    return side.length ? low(longest) : high(legal);
  }
  const cur = t.plays.find(pl => pl.pid === trickWinner(g)), mine = room.players.indexOf(p);
  const partnerWinning = room.players.indexOf(byId(room, cur.pid)) % 2 === mine % 2;
  const last = t.plays.length === 3;
  const winners = legal.filter(c => {
    const saved = g.trick.plays; g.trick.plays = saved.concat({ pid: p.id, card: c });
    const w = trickWinner(g) === p.id; g.trick.plays = saved; return w;
  });
  const following = legal.some(c => suit(c) === t.leadSuit) && suit(legal[0]) === t.leadSuit;
  if (partnerWinning && (last || rank(cur.card) >= 12 || suit(cur.card) === tr)) return low(legal.filter(c => suit(c) !== tr).length ? legal.filter(c => suit(c) !== tr) : legal);
  if (winners.length) return low(winners);                       // win as cheaply as possible
  if (!following) { const side = legal.filter(c => suit(c) !== tr); if (side.length) return low(side); }
  return low(legal);
}

/* ───────── teams ─────────
   Players may choose a side in the waiting room (p.team 0/1). Seats alternate between the teams (partners sit opposite),
   so a team's two players take seats 0&2 or 1&3. Anyone who did not choose fills the team that has room. */
function arrange(room) {
  const sh = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const T = [[], []];
  room.players.forEach(p => { if (p.team === 0 || p.team === 1) T[p.team].push(p); });
  sh(room.players.filter(p => p.team !== 0 && p.team !== 1)).forEach(p => { (T[0].length < 2 && (T[1].length >= 2 || Math.random() < 0.5) ? T[0] : T[1]).push(p); });
  const first = Math.random() < 0.5 ? 0 : 1, A = sh(T[first]), B = sh(T[1 - first]);
  room.players = [A[0], B[0], A[1], B[1]];
  room.players.forEach((p, i) => { p.team = i % 2 === first ? first : 1 - first; });
}

/* ───────── flow ───────── */
function start(room) {
  clearTimeout(room.timer); room.timer = null; room.gen++;
  room.phase = 'playing';
  room.players.forEach(p => { p.hand = []; p.out = false; p.place = 0; });
  room.g = { stage: 'trump', turn: null, seq: 0, event: null, trump: null, trick: null, tricks: [0, 0], wins: [], score: [0, 0],
    target: parseInt(room.settings.target, 10) || 5, court: room.settings.court !== 'off', doubleSir: room.settings.variant === 'doublesir', trickNo: 0, pile: 0, streak: { pid: null, n: 0 }, dealer: crypto.randomInt(4), dealNo: 0,
    callerId: null, rest: [], res: null, winnerTeam: null, turnUntil: 0 };
  newDeal(room);
}

function newDeal(room) {
  const g = room.g;
  g.dealNo++; g.trump = null; g.trick = null; g.tricks = [0, 0]; g.wins = []; g.res = null; g.trickNo = 0; g.pile = 0; g.streak = { pid: null, n: 0 };
  const deck = newDeck();
  room.players.forEach(p => { p.hand = sortHand(deck.splice(0, 5)); });
  g.rest = deck;                                                // 32 cards still to deal, server-side only
  const dealer = room.players[g.dealer], caller = seatFrom(room, dealer, 1);
  g.callerId = caller.id; g.stage = 'trump'; g.turn = caller.id; g.turnUntil = Date.now() + cfg.TURN_MS;
  setEvent(room, 'start', `${dealer.name} dealt — ${caller.name} names the Rung`);
  scheduleBot(room);
}

function chooseTrump(room, p, s) {
  const g = room.g;
  if (g.stage !== 'trump' || g.callerId !== p.id) return 'It is not your turn to choose the Rung.';
  if (!SUIT_NAME[s]) return 'Pick a suit.';
  clearTimeout(room.timer); room.timer = null;
  g.trump = s;
  room.players.forEach(q => { q.hand = sortHand(q.hand.concat(g.rest.splice(0, 8))); });
  setEvent(room, 'trump', `${p.name} made ${SUIT_NAME[s]} ${SYM[s]} the Rung`);
  startTrick(room, p);
  return null;
}

function startTrick(room, leader) {
  const g = room.g;
  g.trick = { leadSuit: null, plays: [], order: [0, 1, 2, 3].map(i => seatFrom(room, leader, i).id), winner: null };
  g.stage = 'turn'; g.turn = leader.id; g.turnUntil = Date.now() + cfg.TURN_MS;
  scheduleBot(room);
}

function playCard(room, p, card) {
  const g = room.g, t = g.trick;
  if (g.stage !== 'turn' || g.turn !== p.id) return 'It is not your turn.';
  if (typeof card !== 'string' || !p.hand.includes(card)) return 'That card is not in your hand.';
  if (!legalCards(g, p).includes(card)) return `You must follow suit — play a ${SUIT_NAME[t.leadSuit]} card.`;
  clearTimeout(room.timer); room.timer = null;
  p.hand.splice(p.hand.indexOf(card), 1);
  if (!t.plays.length) t.leadSuit = suit(card);
  t.plays.push({ pid: p.id, card });
  if (t.plays.length < 4) {
    g.turn = t.order[t.plays.length]; g.turnUntil = Date.now() + cfg.TURN_MS;
    scheduleBot(room);
    return null;
  }
  const winner = byId(room, trickWinner(g)), team = teamOf(room, winner);
  t.winner = winner.id; g.stage = 'settle'; g.turn = null; g.trickNo++;
  if (!g.doubleSir) {
    g.tricks[team]++; g.wins.push(team);
    setEvent(room, 'trick', `${winner.name} takes the trick`);
  } else {
    g.pile++;
    g.streak = g.streak.pid === winner.id ? { pid: winner.id, n: g.streak.n + 1 } : { pid: winner.id, n: 1 };
    if ((g.streak.n >= 2 && g.trickNo >= 3) || g.trickNo >= 13) {       // two in a row (or the last trick): collect the pile
      const n = g.pile; g.tricks[team] += n; g.pile = 0; g.streak = { pid: null, n: 0 }; t.collected = n;
      setEvent(room, 'collect', `${winner.name} collects the pile — ${n} trick${n === 1 ? '' : 's'} for their team`);
    } else {
      setEvent(room, 'trick', g.streak.n === 1 ? `${winner.name} wins the trick — the pile grows to ${g.pile}. Win the next one too to collect it` : `${winner.name} wins the trick — the pile grows to ${g.pile}`);
    }
  }
  later(room, cfg.SETTLE_MS, () => {
    const w = g.tricks[0] >= 7 ? 0 : g.tricks[1] >= 7 ? 1 : null;
    if (w !== null) return endDeal(room, w);
    g.trick = null; startTrick(room, winner);
  });
  return null;
}

function endDeal(room, team) {
  const g = room.g;
  const court = g.court && g.tricks[1 - team] === 0;                 // the opponents never took a trick (classic: the first seven in a row)
  const pts = court ? 2 : 1;
  g.score[team] += pts;
  g.res = { team, court, pts, tricks: g.tricks.slice() };
  g.stage = 'deal'; g.turn = null; g.trick = null;
  const names = [0, 2].map(i => room.players[(team + i) % 4].name).join(' & ');
  setEvent(room, court ? 'court' : 'deal', court ? `COURT! ${names} took seven tricks to none` : `${names} won the deal ${g.tricks[team]}–${g.tricks[1 - team]}`);
  if (g.score[team] >= g.target) return later(room, cfg.DEAL_MS, () => finish(room, team));
  later(room, cfg.DEAL_MS, () => {                              // the losing team deals next
    const cur = room.players[g.dealer];
    if (teamOf(room, cur) === team) g.dealer = room.players.indexOf(seatFrom(room, cur, 1));
    newDeal(room);
  });
}

function finish(room, team) {
  const g = room.g;
  clearTimeout(room.timer); room.timer = null;
  room.phase = 'over'; g.stage = 'over'; g.turn = null; g.winnerTeam = team;
  const names = [0, 2].map(i => room.players[(team + i) % 4].name).join(' & ');
  setEvent(room, 'over', `${names} win the match ${g.score[team]}–${g.score[1 - team]}`);
}

function scheduleBot(room) {
  const g = room.g;
  if (room.phase !== 'playing' || (g.stage !== 'turn' && g.stage !== 'trump') || !g.turn) return;
  clearTimeout(room.timer); room.timer = null;
  const p = byId(room, g.turn);
  if (!p || !p.hand.length) return;
  const turn = g.turn, stage = g.stage, gen = room.gen, n = g.trick ? g.trick.plays.length : 0, deal = g.dealNo;
  const remaining = Math.max(0, g.turnUntil - Date.now());
  const wait = p.connected ? remaining : Math.min(remaining, cfg.BOT_MS);
  later(room, Math.max(1, wait), () => {
    if (room.gen !== gen || g.stage !== stage || g.turn !== turn || g.dealNo !== deal || (g.trick ? g.trick.plays.length : 0) !== n) return;
    if (p.connected && Date.now() < g.turnUntil - 5) return scheduleBot(room);
    if (p.connected) setEvent(room, 'info', `${p.name} ran out of time — played automatically`);
    if (stage === 'trump') return chooseTrump(room, p, bestTrump(p.hand));
    playCard(room, p, aiPlay(room, p));
  });
}

function action(room, p, m) {
  switch (m.a) {
    case 'trump': return chooseTrump(room, p, m.suit);
    case 'play': return playCard(room, p, m.card);
  }
  return 'Unknown action.';
}

function view(room, p) {
  const g = room.g, playing = room.phase === 'playing', ids = room.players.map(q => q.id);
  const mine = playing && g.turn === p.id && g.stage === 'turn';
  const team = ids.indexOf(p.id) >= 0 ? ids.indexOf(p.id) % 2 : null;
  return {
    phase: room.phase, stage: g.stage, turn: playing && (g.stage === 'turn' || g.stage === 'trump') ? g.turn : null,
    event: g.event, dealNo: g.dealNo, dealerId: room.players[g.dealer] && room.players[g.dealer].id, callerId: g.callerId,
    trump: g.trump, tricks: g.tricks, score: g.score, target: g.target, court: g.court, doubleSir: g.doubleSir, trickNo: g.trickNo, pile: g.pile, streak: g.streak,
    teams: [[ids[0], ids[2]], [ids[1], ids[3]]], team,
    trick: g.trick ? { leadSuit: g.trick.leadSuit, plays: g.trick.plays, winner: g.trick.winner, collected: g.trick.collected || 0 } : null,
    res: g.res, winnerTeam: g.winnerTeam,
    timer: playing && g.turn && (g.stage === 'turn' || g.stage === 'trump') ? { pid: g.turn, ms: Math.max(0, g.turnUntil - Date.now()) } : null,
    seats: room.players.map(q => ({ id: q.id, count: q.hand.length })),
    you: { hand: p.hand, choose: playing && g.stage === 'trump' && g.callerId === p.id, legal: mine ? legalCards(g, p) : [] },
  };
}

function onPresence(room) { if (room.phase === 'playing') scheduleBot(room); }
function reset(room) { clearTimeout(room.timer); room.timer = null; room.gen++; room.g = null; room.players.forEach(p => { p.hand = []; }); }

module.exports = {
  id: 'rung', name: 'Rung', min: 4, max: 4, teams: true, arrange,
  defaults: () => ({ variant: 'classic', target: '5', court: 'bonus' }),
  settings: [
    { key: 'variant', label: 'Variation', options: [{ value: 'classic', label: 'Classic — tricks taken at once' }, { value: 'doublesir', label: 'Double Sir — win two in a row to collect the pile' }] },
    { key: 'target', label: 'Match target (points)', options: [{ value: '3', label: '3 points' }, { value: '5', label: '5 points' }, { value: '7', label: '7 points' }, { value: '10', label: '10 points' }] },
    { key: 'court', label: 'Court (7 tricks to none)', options: [{ value: 'bonus', label: 'Bonus point' }, { value: 'off', label: 'No bonus' }] },
  ],
  start, action, view, onPresence, reset, cfg, _t: { aiPlay, trickWinner, legalCards, bestTrump },
};
