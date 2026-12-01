# Jack of All — online card games

Real-time multiplayer card games for friends: Bhabhi Thulla (3–8 players), Bluff (3–10) and Jack Thief (2–10). Node.js + WebSockets, no database, no build step.

## Site pages
- `/` home page (Play button, the three games, how it works) · `/play` the live Bhabhi Thulla game, `/play/bluff` and `/play/jack-thief` the other two games (same room-code flow; served over a second socket, `/ws/games`, by `multi/`). The Play buttons open a pop-up (`public/site.js`) that asks which game (with an about/features/controls text section under the table)
- `/games/bhabhi-thulla`, `/games/bluff`, `/games/jack-thief` long-form rules & strategy guides · `/blog` updates · `/about` · `/privacy`
- Static HTML in `public/` with shared `site.css`; extensionless URLs are served by `server.js`. Old invite links `/?room=CODE` are forwarded to `/play?room=CODE`.

## Run locally
```
npm install
npm start          # http://localhost:3000
```
Open it in several browser tabs/devices, create a room, share the 4-letter code (or the invite link).

## Put it online (free options)
Any host that runs Node and supports WebSockets works (Render, Railway, Fly.io, a VPS).

**Render:** push this folder to GitHub → New → Web Service → Build command `npm install` → Start command `npm start`. Done; you get an https URL.
The app uses the `PORT` environment variable automatically and serves its own `wss://` over https.

Health check URL: `/healthz`. (Note: Vercel/Netlify static/serverless hosting will NOT work — they don't keep WebSocket servers running.)

## Rules implemented
- 52 cards, shuffled with a crypto RNG, dealt round-robin (unequal hands allowed). Aces high.
- Everyone sits round an oval table (you at the bottom, play runs **clockwise**). Played cards are dealt onto the table in front of each seat; a finished trick sweeps into the discard pile, or to the player who picks it up after a Thulla.
- A♠ holder opens. Must follow suit; no suit = Thulla; highest card of the led suit picks up the whole pile and leads.
- First-round protection: the opening trick can't be a Thulla. A player with no spade may throw **any card lower than 10** (if they have none, they pass). The whole trick is discarded.
- **Move timer:** 30 seconds per move. If it runs out the server plays your **highest legal card** (highest card of the suit being followed, or your highest card if you're leading; a duel pick is chosen at random). The countdown shows on your seat.
- Normal tricks: highest card of the led suit wins, cards are discarded, winner leads (next player if the winner is out).
- Players are out once their hand is empty after a trick resolves. Last player with cards is the Bhabhi. If everyone gets out together it's a draw.
- **Hand request (host picks the mode in the lobby) — BEFORE you deal your card, and the other player must agree:**
  - On your turn, before you play a card, you may request the next player's hand (once per turn).
  - The asked player gets a prompt: **give it away / keep it** (no answer in 15 s = keep it). If they refuse, you just play your turn.
  - *Elimination & transfer*: if they agree, they hand over every card and are out.
  - *Reveal only*: if they agree, you privately see their hand; it stays with them.
  - *Off*: no requests.
  - Limits: the next player must hold **fewer than 5 cards**; not in the opening trick, only the next player (who hasn't played yet this trick), and not in the final duel.
- **Final duel (exactly two players left):** a player's *last card* decides things.
  - Last card **smaller** than the opponent's (loses the trick) → that player is safe and the game ends; the other is the Bhabhi.
  - Last card **bigger** (wins the trick) → they are not safe: they blindly pick one card from the opponent's hand and must play it (lead it). This repeats until someone's last card loses, or someone is emptied by a pick.
  - Picking the opponent's very last card puts the opponent out and leaves the picker holding it (picker is the Bhabhi). If both players dump their last card in the same trick it's a draw. Thulla (no suit) works as normal in the duel.
- No card log: the table, the status line and short pop-up messages show what happened.
- Disconnected players are auto-played by the server after 4 s (including duel picks); if the host leaves after the game, another connected player becomes host so "Play again" still works and can rejoin by reopening the page.

## Timing (env vars, mostly for tests)
`TURN_MS` (move timer, default 30000), `SETTLE_MS` (finished trick stays on the table, default 1800 / 2600 for a Thulla), `CONSENT_MS` (time the asked player has to answer a hand request, default 15000), `BOT_MS` (auto-play delay, default 4000).

## Test
- `npm run test:rules` — deterministic rule checks (hand requests and consent, final duel branches). No server needed.
- `PORT=3111 SETTLE_MS=0 node server.js &` then `PORT=3111 npm test` — 60 bot games across all player counts and modes.

## Chat & reactions
Tap the 💬 button in a room to chat (last 60 messages kept, 120 chars each) or send a quick reaction (😂 😢 😉 😡 😮 👏 🔥 👍) that floats up on everyone's screen.

## Bluff and Jack Thief
Engines live in `multi/games/` (shared with the Jack of All app) and run through `multi/rooms.js` on the WebSocket path `/ws/games`; Thulla keeps its original protocol on `/`. Clients: `public/play/bluff.html`, `public/play/jack-thief.html` + `public/multi.js`.
