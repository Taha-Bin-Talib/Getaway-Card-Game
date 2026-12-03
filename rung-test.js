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

t('double sir: tricks pile up; two wins in a row (from trick 3) collect the whole pile', () => {
  const room = mk({ variant: 'doublesir' }); rung.start(room); clearTimeout(room.timer);
  const g = room.g; g.trump = 'H'; g.stage = 'turn';
  const hands = [['2C', '14D', '14S'], ['14C', '2D', '5S'], ['4C', '4D', '4S'], ['3C', '3D', '3S']];
  room.players.forEach((p, i) => { p.hand = hands[i].slice(); });
  g.trick = { leadSuit: null, plays: [], order: ['p0', 'p3', 'p2', 'p1'], winner: null }; g.turn = 'p0';
  const play = (i, c) => { clearTimeout(room.timer); assert.strictEqual(rung.action(room, room.players[i], { a: 'play', card: c }), null); };
  // trick 1: p1 wins (A♣); trick 2: p0 wins (A♦); trick 3: p0 wins again (A♠) → collects 3 tricks
  play(0, '2C'); play(3, '3C'); play(2, '4C'); play(1, '14C');
  assert.strictEqual(g.pile, 1); assert.deepStrictEqual(g.tricks, [0, 0]); assert.strictEqual(g.turn, 'p1');
  play(1, '2D'); play(0, '14D'); play(3, '3D'); play(2, '4D');
  assert.strictEqual(g.pile, 2); assert.deepStrictEqual(g.tricks, [0, 0]); assert.strictEqual(g.streak.n, 1); assert.strictEqual(g.turn, 'p0');
  play(0, '14S'); play(3, '3S'); play(2, '4S'); play(1, '5S');
  assert.strictEqual(g.pile, 0); assert.deepStrictEqual(g.tricks, [3, 0]); assert.strictEqual(g.streak.n, 0);
  clearTimeout(room.timer); room.gen++;
});
t('double sir: two wins in a row at tricks 1–2 do not collect', () => {
  const room = mk({ variant: 'doublesir' }); rung.start(room); clearTimeout(room.timer);
  const g = room.g; g.trump = 'H'; g.stage = 'turn'; g.streak = { pid: 'p0', n: 1 }; g.trickNo = 1; g.pile = 1;
  // simulate the resolution of trick 2 won by p0 again: trickNo becomes 2 → no collection
  const hands = [['14C'], ['2C'], ['3C'], ['4C']];
  room.players.forEach((p, i) => { p.hand = hands[i].slice(); });
  g.trick = { leadSuit: null, plays: [], order: ['p0', 'p3', 'p2', 'p1'], winner: null }; g.turn = 'p0';
  const play = (i, c) => { clearTimeout(room.timer); rung.action(room, room.players[i], { a: 'play', card: c }); };
  play(0, '14C'); play(3, '4C'); play(2, '3C'); play(1, '2C');
  assert.strictEqual(g.pile, 2); assert.deepStrictEqual(g.tricks, [0, 0]);
  clearTimeout(room.timer); room.gen++;
});

// full matches
let deals = 0, courts = 0;
(async () => {
  for (let m = 0; m < 25; m++) {
    const room = mk({ target: ['3', '5', '7'][m % 3], court: m % 5 === 4 ? 'off' : 'bonus', variant: m % 2 ? 'doublesir' : 'classic' });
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
      assert.ok(g.tricks[0] + g.tricks[1] + g.pile <= 13 && (g.doubleSir ? g.tricks[0] + g.tricks[1] + g.pile === g.trickNo : g.tricks[0] <= 7 && g.tricks[1] <= 7));
      if (g.res && !seen.has(g.dealNo)) { seen.add(g.dealNo); deals++; if (g.res.court) courts++; assert.strictEqual(g.res.pts, g.res.court ? 2 : 1); if (g.res.court) { assert.strictEqual(g.res.tricks[1 - g.res.team], 0); assert.strictEqual(room.settings.court, 'bonus'); } }
    }
    assert.strictEqual(room.phase, 'over', 'match did not finish');
    const g = room.g; assert.ok(g.score[g.winnerTeam] >= g.target && g.score[1 - g.winnerTeam] < g.target + 1 + 1);
  }
  console.log(`rung ok: ${n} rule checks, 25 matches (half Double Sir), ${deals} deals, ${courts} courts`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
// team choice: chosen sides are honoured, partners sit opposite, leftovers fill open seats
{
  const rg = require('./multi/games/rung');
  for (let k = 0; k < 200; k++) {
    const pl = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id, hand: [] }));
    const picks = [[0, 0, 1, 1], [0, null, null, 1], [null, null, null, null], [1, null, 1, null]][k % 4];
    pl.forEach((p, i) => { p.team = picks[i]; });
    const room = { players: pl.slice() }; rg.arrange(room);
    assert.strictEqual(room.players.length, 4);
    const ti = id => room.players.findIndex(p => p.id === id) % 2;
    picks.forEach((t, i) => { if (t !== null) room.players.forEach(p => {}); });
    ['a', 'b', 'c', 'd'].forEach((id, i) => { if (picks[i] !== null) picks.forEach((t2, j) => { if (t2 === picks[i]) assert.strictEqual(ti(id), ti(['a', 'b', 'c', 'd'][j])); else if (t2 !== null) assert.notStrictEqual(ti(id), ti(['a', 'b', 'c', 'd'][j])); }); });
    assert.strictEqual(room.players.filter((p, i) => i % 2 === 0).length, 2);
  }
  console.log('team arrangement ok');
}
