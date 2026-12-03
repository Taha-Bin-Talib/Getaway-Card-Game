// Rung rules + full simulated matches (all four seats played by the computer fallback).
process.env.BOT_MS = '1'; process.env.SETTLE_MS = '0'; process.env.DEAL_MS = '1'; process.env.TURN_MS = '60000';
const assert = require('assert');
const rung = require('./multi/games/rung');
const { rank, suit } = require('./multi/cards');
let n = 0; const t = (name, fn) => { fn(); n++; };
const mk = settings => ({ players: [0, 1, 2, 3].map(i => ({ id: 'p' + i, name: 'P' + i, connected: false, hand: [], token: 't' + i })), spectators: [], settings: Object.assign(rung.defaults(), settings), gen: 0, phase: 'lobby', timer: null, g: null, engine: rung, game: 'rung' });

// trick winner (the example from the rulebook: Hearts are the rung, 10♣ led, A♣, 3♥, K♣ → the 3♥ wins)
t('trump beats a higher card of the suit led', () => {
  const g = { trump: 'H', trick: { leadSuit: 'C', plays: [{ pid: 'a', card: '10C' }, { pid: 'b', card: '14C' }, { pid: 'c', card: '3H' }, { pid: 'd', card: '13C' }] } };
  assert.strictEqual(rung._t.trickWinner(g), 'c');
});
t('highest trump wins; no trump → highest of the led suit; off-suit never wins', () => {
  assert.strictEqual(rung._t.trickWinner({ trump: 'S', trick: { leadSuit: 'C', plays: [{ pid: 'a', card: '9C' }, { pid: 'b', card: '2S' }, { pid: 'c', card: '5S' }, { pid: 'd', card: '14D' }] } }), 'c');
  assert.strictEqual(rung._t.trickWinner({ trump: 'S', trick: { leadSuit: 'C', plays: [{ pid: 'a', card: '9C' }, { pid: 'b', card: '14D' }, { pid: 'c', card: '12C' }, { pid: 'd', card: '3H' }] } }), 'c');
});
t('follow suit is enforced, and trumping or discarding is allowed only when void', () => {
  const room = mk(); rung.start(room); clearTimeout(room.timer);
  const g = room.g; g.trump = 'H'; g.stage = 'turn';
  room.players[0].hand = ['5C', '9D']; room.players[1].hand = ['7C', '2H']; room.players[2].hand = ['3S', '2H']; room.players[3].hand = ['4S'];
  g.trick = { leadSuit: null, plays: [], order: ['p0', 'p1', 'p2', 'p3'], winner: null }; g.turn = 'p0';
  assert.strictEqual(rung.action(room, room.players[0], { a: 'play', card: '5C' }), null);
  clearTimeout(room.timer);
  assert.ok(rung.action(room, room.players[1], { a: 'play', card: '2H' }), 'p1 holds a club and must follow');
  assert.strictEqual(rung.action(room, room.players[1], { a: 'play', card: '7C' }), null);
  clearTimeout(room.timer);
  assert.strictEqual(rung.action(room, room.players[2], { a: 'play', card: '2H' }), null);   // void in clubs: may trump
  clearTimeout(room.timer); room.gen++;
});
t('only the caller may name the rung, and only in the trump stage', () => {
  const room = mk(); rung.start(room); clearTimeout(room.timer);
  const g = room.g, caller = room.players.find(p => p.id === g.callerId), other = room.players.find(p => p !== caller);
  assert.strictEqual(g.stage, 'trump'); assert.strictEqual(caller.hand.length, 5);
  assert.ok(rung.action(room, other, { a: 'trump', suit: 'H' }));
  assert.ok(rung.action(room, caller, { a: 'trump', suit: 'X' }));
  assert.strictEqual(rung.action(room, caller, { a: 'trump', suit: 'H' }), null); clearTimeout(room.timer);
  assert.ok(room.players.every(p => p.hand.length === 13)); assert.strictEqual(g.turn, caller.id);
  const v = rung.view(room, other); assert.strictEqual(v.trump, 'H'); assert.strictEqual(JSON.stringify(v).includes(caller.hand[0]), v.you.hand.includes(caller.hand[0]) || JSON.stringify(v.trick).includes(caller.hand[0]));
});
t('a view never leaks other hands or the undealt cards', () => {
  const room = mk(); rung.start(room); clearTimeout(room.timer);
  const v = rung.view(room, room.players[0]), s = JSON.stringify(v);
  room.players[1].hand.forEach(c => assert.ok(!s.includes('"' + c + '"')));
  room.g.rest.forEach(c => assert.ok(!s.includes('"' + c + '"')));
});

// full matches
let deals = 0, courts = 0;
(async () => {
  for (let m = 0; m < 25; m++) {
    const room = mk({ target: ['3', '5', '7'][m % 3], court: m % 5 === 4 ? 'off' : 'bonus' });
    rung.start(room);
    const seen = new Set();
    let guard = 0;
    while (room.phase !== 'over' && guard++ < 3000) {
      await new Promise(r => setTimeout(r, 2));
      const g = room.g;
      if (g.stage === 'turn') {                                       // card conservation: hands + current trick + (played tricks) never duplicate
        const all = room.players.flatMap(p => p.hand).concat(g.trick ? g.trick.plays.map(x => x.card) : []);
        assert.strictEqual(new Set(all).size, all.length, 'duplicate card');
      }
      assert.ok(g.tricks[0] <= 7 && g.tricks[1] <= 7 && g.tricks[0] + g.tricks[1] <= 13);
      if (g.res && !seen.has(g.dealNo)) { seen.add(g.dealNo); deals++; if (g.res.court) courts++; assert.strictEqual(g.res.pts, g.res.court ? 2 : 1); if (g.res.court) { assert.strictEqual(g.res.tricks[1 - g.res.team], 0); assert.strictEqual(room.settings.court, 'bonus'); } }
    }
    assert.strictEqual(room.phase, 'over', 'match did not finish');
    const g = room.g; assert.ok(g.score[g.winnerTeam] >= g.target && g.score[1 - g.winnerTeam] < g.target + 1 + 1);
  }
  console.log(`rung ok: ${n} rule checks, 25 matches, ${deals} deals, ${courts} courts`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
