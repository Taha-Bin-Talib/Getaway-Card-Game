/* Jack of All — sound effects, synthesised with the Web Audio API (no audio files) + a mute button beside Leave. */
(function () {
  var KEY = 'joa-muted', ctx = null, master = null, muted = false, btn = null;
  try { muted = localStorage.getItem(KEY) === '1'; } catch (e) {}

  function audio() {
    if (ctx) return ctx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC(); master = ctx.createGain(); master.gain.value = 0.5; master.connect(ctx.destination); } catch (e) { ctx = null; }
    return ctx;
  }
  function unlock() { var c = audio(); if (c && c.state === 'suspended') c.resume(); }
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) { window.addEventListener(ev, unlock, { passive: true }); });

  /* building blocks */
  function tone(f, t0, dur, o) {
    o = o || {};
    var c = ctx, osc = c.createOscillator(), g = c.createGain();
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(f, t0);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t0 + dur);
    var v = o.vol == null ? 0.3 : o.vol;
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(v, t0 + (o.atk || 0.008));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g); g.connect(master); osc.start(t0); osc.stop(t0 + dur + 0.05);
  }
  function noise(t0, dur, o) {
    o = o || {};
    var c = ctx, n = Math.max(1, Math.floor(c.sampleRate * dur)), buf = c.createBuffer(1, n, c.sampleRate), d = buf.getChannelData(0);
    for (var i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, o.decay || 3);
    var src = c.createBufferSource(); src.buffer = buf;
    var f = c.createBiquadFilter(); f.type = o.filter || 'bandpass'; f.frequency.value = o.freq || 2500; f.Q.value = o.q || 0.8;
    var g = c.createGain(); g.gain.value = o.vol == null ? 0.35 : o.vol;
    src.connect(f); f.connect(g); g.connect(master); src.start(t0);
  }

  var SOUNDS = {
    card:    function (t) { noise(t, 0.07, { freq: 3200, q: 0.7, vol: 0.4 }); tone(180, t, 0.06, { type: 'triangle', vol: 0.12, to: 90 }); },
    deal:    function (t) { for (var i = 0; i < 4; i++) noise(t + i * 0.07, 0.05, { freq: 3500, vol: 0.3 }); },
    turn:    function (t) { tone(660, t, 0.14, { vol: 0.16 }); tone(990, t + 0.09, 0.2, { vol: 0.14 }); },
    pick:    function (t) { noise(t, 0.09, { freq: 1800, vol: 0.3 }); tone(420, t, 0.12, { type: 'triangle', vol: 0.14, to: 640 }); },
    thulla:  function (t) { tone(140, t, 0.32, { type: 'sawtooth', vol: 0.3, to: 45 }); noise(t, 0.2, { freq: 600, vol: 0.5, decay: 2 }); tone(300, t + 0.02, 0.18, { type: 'square', vol: 0.08, to: 120 }); },
    duel:    function (t) { tone(220, t, 0.18, { type: 'sawtooth', vol: 0.18 }); tone(330, t + 0.16, 0.18, { type: 'sawtooth', vol: 0.18 }); tone(440, t + 0.32, 0.34, { type: 'sawtooth', vol: 0.2 }); },
    call:    function (t) { noise(t, 0.1, { freq: 900, vol: 0.5, decay: 2 }); tone(520, t, 0.14, { type: 'square', vol: 0.18 }); tone(390, t + 0.12, 0.3, { type: 'square', vol: 0.18 }); },
    forfeit: function (t) { for (var i = 0; i < 4; i++) { noise(t + i * 0.17, 0.09, { freq: 3000, vol: 0.4 }); tone(200, t + i * 0.17, 0.08, { type: 'triangle', vol: 0.14, to: 100 }); } },
    win:     function (t) { [523, 659, 784, 1047].forEach(function (f, i) { tone(f, t + i * 0.12, 0.34, { type: 'triangle', vol: 0.22 }); }); },
    lose:    function (t) { [392, 349, 311, 262].forEach(function (f, i) { tone(f, t + i * 0.2, 0.42, { type: 'triangle', vol: 0.22 }); }); },
    over:    function (t) { tone(330, t, 0.3, { type: 'triangle', vol: 0.2 }); tone(247, t + 0.25, 0.5, { type: 'triangle', vol: 0.2 }); }
  };

  function play(name) {
    if (muted) return;
    var fn = SOUNDS[name], c = audio();
    if (!fn || !c || c.state !== 'running') return;       // the browser only allows sound after a tap — until then stay silent
    try { fn(c.currentTime + 0.01); } catch (e) {}
  }

  /* game-state feed: turns server events and turn changes into sounds (the first state after joining is silent) */
  var seeded = false, lastSeq = null, wasMyTurn = false, wasOver = false;
  var EVENT_SOUND = { thulla: 'thulla', duel: 'duel', pick: 'pick', forfeit: 'forfeit', claim: 'card', call: 'call', draw: 'pick', start: 'deal', trump: 'duel', trick: 'pick', court: 'win', deal: 'turn' };
  function feed(s) {
    var seq = s.event ? s.event.seq : null;
    if (!seeded) { seeded = true; lastSeq = seq; wasMyTurn = !!s.myTurn; wasOver = !!s.over; return; }
    if (s.event && seq !== lastSeq) { lastSeq = seq; var n = EVENT_SOUND[s.event.type]; if (n) play(n); }
    if (s.over && !wasOver) play(s.spec ? 'over' : s.lost ? 'lose' : 'win');
    else if (s.myTurn && !wasMyTurn && !s.over && !s.spec) play('turn');
    wasMyTurn = !!s.myTurn; wasOver = !!s.over;
  }
  function reset() { seeded = false; }

  /* mute button, placed right beside Leave */
  var ON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>';
  var OFF = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>';
  function paint() { if (!btn) return; btn.innerHTML = muted ? OFF : ON; btn.setAttribute('aria-pressed', muted ? 'true' : 'false'); btn.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound'); btn.title = muted ? 'Sound off' : 'Sound on'; btn.classList.toggle('off', muted); }
  function setMuted(m) { muted = !!m; try { localStorage.setItem(KEY, muted ? '1' : '0'); } catch (e) {} paint(); }
  function mount() {
    var leave = document.getElementById('leaveGame') || document.querySelector('.gbtns [data-leave]');
    if (!leave || document.getElementById('muteBtn')) return;
    btn = document.createElement('button');
    btn.id = 'muteBtn'; btn.type = 'button'; btn.className = leave.className.replace(/\bhidden\b/, '') + ' mute';
    btn.onclick = function () { unlock(); setMuted(!muted); if (!muted) play('turn'); };
    leave.parentNode.insertBefore(btn, leave); paint();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();

  window.SFX = { play: play, feed: feed, reset: reset, setMuted: setMuted, isMuted: function () { return muted; } };
})();
