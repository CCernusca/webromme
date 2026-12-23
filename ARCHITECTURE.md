# WebRomme – Architecture

This document describes the technical implementation of WebRomme. Concept, rules and usage are described in [README.md](README.md).

**Status:** session setup and state synchronization are implemented. The game mechanics (shuffling, dealing, melds, move validation, turn end) are not implemented yet; they plug into the game module described in [Game module](#game-module-the-seam-for-the-game-mechanics).

## Table of contents

1. [Overview](#overview)
2. [Repository layout](#repository-layout)
3. [Shared protocol module](#shared-protocol-module)
4. [Server](#server)
   1. [Worker: routing, CORS, origin check](#worker-routing-cors-origin-check)
   2. [SessionRoom Durable Object](#sessionroom-durable-object)
   3. [Session state model](#session-state-model)
   4. [Player seats and tokens](#player-seats-and-tokens)
   5. [WebSockets with the Hibernation API](#websockets-with-the-hibernation-api)
   6. [Synchronization model](#synchronization-model)
   7. [Lifecycle, timeouts and cleanup (alarms)](#lifecycle-timeouts-and-cleanup-alarms)
   8. [Game module: the seam for the game mechanics](#game-module-the-seam-for-the-game-mechanics)
5. [Client](#client)
6. [Protocol reference](#protocol-reference)
7. [Algorithms](#algorithms)
8. [Security considerations](#security-considerations)
9. [Testing](#testing)
10. [Setup guide](#setup-guide)

---

## Overview

```
 Browser (GitHub Pages, static)                Cloudflare
┌──────────────────────────────┐   HTTPS   ┌──────────────────────────────────────┐
│ index.html + ES modules      │ ───────▶  │ Worker (src/index.js)                │
│  main.js   UI / rendering    │  POST     │  routing, CORS, origin check,        │
│  net.js    HTTP + WebSocket  │           │  session code validation             │
│  protocol.js (shared)        │   WSS     │        │ idFromName(code)            │
│                              │ ◀──────▶  │        ▼                             │
└──────────────────────────────┘           │ SessionRoom Durable Object           │
                                           │  (one instance per session code)     │
                                           │  seats, host, phase, settings,       │
                                           │  WebSockets, broadcast, alarms       │
                                           │        │                             │
                                           │        ├─ game.js (rules, pure fns)  │
                                           │        └─ storage (SQLite-backed)    │
                                           └──────────────────────────────────────┘
```

- The **client** is a set of static files without a build step, so GitHub Pages can serve them as they are. It never changes shared state itself: it sends requests and renders the snapshots the server broadcasts.
- The **server** is a Cloudflare Worker with one **Durable Object** class, `SessionRoom`. Every session code is mapped to exactly one Durable Object instance. That instance is the **authoritative** holder of the session state and the only place where it changes.

Why Durable Objects: a Durable Object is a single-threaded instance with its own storage. Cloudflare routes all requests for the same id to the same instance, worldwide. So every session gets a natural point of serialization (no races between players, no locks, no external database), and its WebSocket connections all terminate in the same place, which makes broadcasting a loop over local sockets.

## Repository layout

```
client/                      static web app (deployed to GitHub Pages)
  index.html                 all screens: main, join, lobby, game (placeholder)
  css/style.css              styles (light/dark via prefers-color-scheme)
  js/protocol.js             SHARED: codes, limits, validation, message/error/close codes
  js/config.js               server URL resolution
  js/net.js                  HTTP API calls, SessionConnection (WebSocket + reconnect)
  js/main.js                 UI controller and rendering
server/                      Cloudflare Worker
  wrangler.jsonc             Worker + Durable Object config, migrations, vars
  package.json               scripts: dev, deploy, test, test:e2e
  src/index.js               Worker entry: routing, CORS, origin check
  src/session-room.js        SessionRoom Durable Object
  src/game.js                game module (turn order now; rules later)
  test/unit.test.js          unit tests (protocol, game module), plain Node
  test/e2e.test.js           end-to-end tests against a running server
.github/workflows/pages.yml  deploys client/ to GitHub Pages
```

## Shared protocol module

`client/js/protocol.js` is the single source of truth for everything client and server must agree on:

- session code alphabet, length, pattern, generator, normalizer
- limits (players, name length, decks, hand size, message size)
- settings validation (`checkSettingsShape`, `checkStartConditions`, `maxHandSize`)
- message types (`ClientMsg`, `ServerMsg`), `Phase`, `ErrorCode` + `ErrorText`, `CloseCode`, `CloseReason`

The browser loads it as a native ES module. The Worker imports it with a relative path (`../../client/js/protocol.js`); wrangler bundles the Worker with esbuild, so the file ends up in the Worker bundle. One file, no duplication, no shared package. The price: the module must be dependency-free and use only APIs that exist in both environments (Web Crypto `crypto.getRandomValues`, no DOM, no Node APIs).

The client uses the same validation functions as the server to show hints in the lobby (e.g. "not enough cards"). The server still re-validates every request; the client-side checks are only for the user experience.

## Server

### Worker: routing, CORS, origin check

`server/src/index.js` is the Worker entry point. It is stateless and only forwards requests:

| Method | Path | Effect | Success |
|--------|------|--------|---------|
| `GET` | `/api/health` | liveness check | `200 {ok, protocol}` |
| `POST` | `/api/sessions/:code` | create session, caller becomes host. Body `{name}` | `201 {playerId, token}` |
| `POST` | `/api/sessions/:code/players` | join a session in the lobby. Body `{name}` | `201 {playerId, token}` |
| `GET` | `/api/sessions/:code/ws` | WebSocket upgrade, passed to the Durable Object | `101` |

Processing steps:

1. **Origin check.** `ALLOWED_ORIGINS` (wrangler var, comma separated, `*` = all) lists the web origins that may use the API. A request with an `Origin` header that is not listed gets `403 FORBIDDEN_ORIGIN`. Requests without `Origin` (curl, tests) are allowed: CORS only protects browsers, and everything that changes state over the WebSocket still needs a player token.
2. **CORS.** For allowed origins the Worker answers `OPTIONS` preflights (`204`) and sets `Access-Control-Allow-Origin: <origin>` plus `Vary: Origin` on responses. The client sends `Content-Type: application/json`, which makes its POSTs "non-simple" requests that need a preflight.
3. **Code validation.** The code must match `^[2-9A-HJKMNP-Z]{6}$` *before* a Durable Object is addressed. Otherwise any string could create Durable Object instances.
4. **Addressing.** `env.SESSIONS.idFromName(code)` derives the Durable Object id from the code deterministically, so the session code *is* the registry key. No lookup table, no KV, no database.
5. **Dispatch.** Create/join use Durable Object **RPC** (`await room.create(code, name)`, `await room.join(name)`). They return `{playerId, token}` or `{error}`. The Worker maps error codes to HTTP status codes (`404 SESSION_NOT_FOUND`, `409 SESSION_EXISTS | SESSION_PLAYING | SESSION_FULL`, `400` for invalid input). The WebSocket upgrade is passed on with `room.fetch(request)`, because a `101` response with a `webSocket` can only be returned through `fetch`.
6. Request bodies are limited to 4 KiB.

### SessionRoom Durable Object

`server/src/session-room.js`. One instance per session code. It has these jobs:

- registry entry: does the session exist, and which phase is it in
- player seats (id, name, token hash) and the host role
- WebSocket connections and broadcasting
- persistence of the state in Durable Object storage
- timeouts and cleanup via alarms

All mutations of one session run in this single-threaded instance. Durable Objects also have *input gates*: while a storage operation is pending, no other event is delivered to the object. And they have *output gates*: outgoing messages are held back until the storage writes before them are confirmed. Together, handlers behave as if they were atomic, and a client never sees state that was later lost.

The class uses the **SQLite storage backend** (`new_sqlite_classes` in the migration), which is required for Durable Objects on the Workers Free plan. It only uses the key-value API (`storage.get/put/deleteAll`), which this backend also offers.

### Session state model

The whole session is a single JSON object stored under the key `session`:

```js
{
  code: "K7MQ2X",
  phase: "lobby" | "playing",
  createdAt: 1766448000000,      // ms epoch
  emptySince: 1766448000000 | null, // when the last player disconnected
  rev: 17,                        // revision, +1 on every change
  hostId: "uuid",
  settings: { decks: 2, handSize: 13 },
  players: [                      // join order = turn order (host first)
    { id: "uuid", name: "Anna", tokenHash: "hex sha-256", joinedAt, lastSeen }
  ],
  game: null | { ... }            // owned by game.js
}
```

Design decisions:

- **One object, one key.** Sessions are small (≤ 8 players), so a full rewrite on every change is cheap and simple, and it is always consistent: there are no partial updates across several keys.
- **In-memory mirror.** `this.session` is loaded in the constructor inside `ctx.blockConcurrencyWhile()`, so no event can run before the state is loaded. This matters because the constructor runs again after every hibernation or eviction.
- **Connection status is derived, not stored.** Whether a player is connected is computed from the open sockets (`ctx.getWebSockets()` plus their attachments). After a hibernation the sockets are still there, so it can never go out of sync.

### Player seats and tokens

Creating or joining over HTTP creates a **seat**: a player record with a random UUID (`crypto.randomUUID()`) and a **secret token** of 32 random bytes, base64url-encoded (256 bits). The token is returned to the client once.

- The server stores only `SHA-256(token)`. Anyone who reads the storage cannot impersonate players.
- The client authenticates every WebSocket with the token (see below) and keeps the seat in `sessionStorage`. A page reload therefore resumes the same seat; a new tab is a new player.
- Comparing hashes uses a constant-time loop (`timingSafeEqual`).
- Names are cleaned (`sanitizeName`: control characters removed, whitespace collapsed, 1–24 characters). Duplicate names within a session get a suffix: `Anna`, `Anna (2)`.
- At most 8 players (`MAX_PLAYERS`). Joining is only possible in the `lobby` phase (`SESSION_PLAYING` otherwise), as the flowchart requires.

### WebSockets with the Hibernation API

The Durable Object accepts sockets with `ctx.acceptWebSocket(ws)` instead of `ws.accept()`. With this **WebSocket Hibernation API**, the runtime can evict the object from memory while sockets stay open; an incoming message wakes it up again (the constructor runs, state is loaded, then `webSocketMessage` is called). Idle sessions, which is most of the time in a turn-based game, therefore cost no compute time.

Consequences for the implementation:

- **No in-memory per-socket state.** Each socket carries an *attachment* (`serializeAttachment({playerId, connectedAt})`, max. 2 KiB) that survives hibernation. `playerId: null` means "not authenticated yet".
- **No `setTimeout` for timeouts.** Timers do not survive hibernation, so all timeouts use alarms (see below).
- **Keep-alive without wake-up.** `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` makes the runtime answer the client's `ping` with `pong` without waking the object. The client pings every 25 s, which keeps proxies and NATs from dropping idle connections.

Connection flow:

1. `GET /api/sessions/:code/ws` → upgrade. If the session does not exist, the socket is still accepted, gets an `error SESSION_NOT_FOUND` and is closed with `4003`. Browsers cannot read the HTTP status of a failed upgrade, so rejecting the upgrade would look like a network error, and a client trying to resume an ended session would reconnect forever.
2. The client sends `{type: "auth", token}` as its **first message**. The token is not put in the URL, so it does not end up in access logs. Any other message before `auth` gets `NOT_AUTHENTICATED`. An invalid token gets `error INVALID_TOKEN` and close `4001`.
3. On success: the attachment is set to the player id, `welcome {you, session}` is sent (plus `game` if a game is running), and a new `session` snapshot is broadcast so everybody sees the player as connected.
4. **One socket per player.** If the same player already has a socket (second tab, or a reconnect before the old socket timed out), the old one is closed with `4002 REPLACED`.
5. Messages are limited to 64 KiB and must be JSON objects with a `type`.

### Synchronization model

WebRomme uses **server-authoritative state with snapshot broadcasting**:

1. A client sends an *intent* (`settings`, `start`, `action`, `leave`).
2. The Durable Object validates it against the current state (role, phase, rules). If it is rejected, only the sender gets `error {code, message, ref}`. `ref` echoes an optional request id from the client, so the error can be matched to the request that caused it.
3. If it is accepted, the state is changed, `rev` is incremented, and the state is persisted (`commit()`).
4. Every authenticated socket then gets
   - `session {session}`: the **public snapshot** (players with connection status, host, phase, settings, public game view), the same for everybody, and
   - `game {rev, game}`: the **private view** for that player (later: their hand). Only that player's socket receives it.

Why full snapshots instead of deltas or operation logs:

- The state is tiny (a few KB at most, even with the table), so snapshots are cheap.
- No ordering or merge logic is needed on the client: the newest snapshot simply replaces the old one. Lost or duplicated messages, and reconnects, need no special handling; `welcome` contains the full state.
- The private/public split is a property of the views (`publicView`, `privateView`) and not of individual events, so it is hard to leak a hand by mistake.

**Revisions.** `rev` grows strictly. The client ignores `session`/`game` messages with a lower `rev` than the last one it saw. Messages on one WebSocket arrive in order, so this only matters across reconnects; it keeps the protocol safe if ordering ever changes. The private `game` message is sent right after the `session` message of the same revision.

**Optimistic UI** (planned for the game table): during a turn, the current player's client will change its table locally for smooth drag-and-drop and only send intents for meaningful steps. The server's snapshot always wins.

### Lifecycle, timeouts and cleanup (alarms)

```
          POST create                      host: start (≥2 players, settings work out)
 (none) ──────────────▶ lobby ─────────────────────────────────────▶ playing
                          │                                             │
                          │ host leaves                                 │ <2 players left,
                          │ everybody gone 10 min                       │ everybody gone 10 min,
                          │ 24 h old                                    │ game over, 24 h old
                          ▼                                             ▼
                        closed: `closed {reason}` to all, sockets closed (4003),
                        storage.deleteAll() → the code is free again
```

Rules:

| Situation | Effect |
|-----------|--------|
| Non-host leaves (`leave`) in the lobby | seat removed, snapshot broadcast, socket closed `4004` |
| Host leaves in the lobby | session closed (`HOST_LEFT`): without the host the lobby cannot be configured or started |
| Player leaves during the game | removed from the turn order (`game.removePlayer`); if the host left, the next player in turn order becomes host; with fewer than 2 players left the session closes (`ABANDONED`) |
| Non-host disconnects in the lobby | seat kept for **60 s** (`LOBBY_GRACE_MS`) so a reload or a short network loss does not cost the seat; then removed |
| Host disconnects in the lobby / anybody disconnects during the game | seat kept; reconnecting with the token resumes it |
| No authenticated socket for **10 min** (`ABANDON_AFTER_MS`) | session closed (`ABANDONED`) |
| Socket does not authenticate within **10 s** (`AUTH_TIMEOUT_MS`) | socket closed `4005` |
| Session older than **24 h** (`MAX_SESSION_AGE_MS`) | session closed (`EXPIRED`) |

Implementation: one Durable Object **alarm** per session (`storage.setAlarm`) works as a sweep timer. Alarms survive hibernation and eviction, and Cloudflare retries them if the handler fails. `scheduleSweep()` sets the next alarm:

- **something pending** (unauthenticated sockets, nobody connected, or disconnected seats in the lobby) → in 15 s (`SWEEP_INTERVAL_MS`);
- **otherwise** → at the hard expiry time `createdAt + 24 h`.

So a timeout fires up to one sweep interval (15 s) late, e.g. an unauthenticated socket is closed after 10–25 s. The scheduler only moves an alarm earlier, or resets it to the expiry time when nothing is pending, so a burst of events does not cause a burst of storage writes. `alarm()` checks all rules in this order: expiry, auth timeouts, abandonment, lobby grace periods; then it schedules the next sweep.

Closing a session (`closeSession`) sends `closed {reason, ...}` to every socket, closes them with `4003`, deletes the alarm and calls `storage.deleteAll()`. A Durable Object without stored data costs nothing, and `create` with the same code works again, which is how "Remove session code from server" from the flowchart is implemented.

**Session codes on create.** The client generates the code (as in the flowchart) and `POST`s it. `create` fails with `SESSION_EXISTS` if the Durable Object already has a state; the client then generates a new code and tries again (up to 5 times). Because every Durable Object is single-threaded, two hosts that pick the same code at the same moment cannot both win: the second `create` sees the state of the first.

### Game module: the seam for the game mechanics

`server/src/game.js` holds the game rules as **pure functions over plain JSON**:

| Function | Purpose |
|----------|---------|
| `createGame({playerIds, hostId, settings})` | initial state. Now: turn order (host first, then join order), `currentIndex`, `turn`. Later: shuffled stack, dealt hands, empty table |
| `publicView(game)` | what everybody sees: turn order, current player, turn number (later: table, stack size, hand sizes) |
| `privateView(game, playerId)` | what only this player sees (later: their hand). Now `{}` |
| `applyAction(game, playerId, action)` | applies an intent; returns `{game, gameOver?}` or throws `GameError(code)`. Must **not mutate** its input, so a rejected action leaves the state untouched |
| `removePlayer(game, playerId)` | takes a leaving player out of the turn order and keeps the current player stable |

`SessionRoom` never looks inside `game`. It persists it, calls the views when broadcasting, and turns `GameError`s into `error` messages. Now `applyAction` checks the turn (`NOT_YOUR_TURN`) and otherwise answers `NOT_IMPLEMENTED`. Because the functions are pure, the game mechanics can be developed and unit-tested in plain Node without the Cloudflare runtime. If `applyAction` returns `gameOver: {winnerId}`, the session is closed with reason `GAME_OVER` and the winner id. This announces the winner and removes the code, as in the flowchart.

`removePlayer` keeps the current player stable: if the leaving player comes before the current one in turn order, `currentIndex` moves back by one. If the current player leaves, the next player in turn order (wrapping around) becomes current.

## Client

Plain HTML, CSS and native ES modules, no framework and no build step.

- **`config.js`**: resolves `SERVER_URL`. On `localhost`/`127.0.0.1` it is `http://localhost:8787` (wrangler dev), otherwise `PRODUCTION_SERVER_URL`. `?server=<url>` overrides it, which is useful for testing a deployed Worker from a local page.
- **`net.js`**
  - `hostSession(name)`: generates a code, `POST /api/sessions/:code`, retries with a new code on `SESSION_EXISTS`.
  - `joinSession(code, name)`: `POST /api/sessions/:code/players`.
  - `SessionConnection` (an `EventTarget`) wraps the WebSocket: it sends `auth` on open, pings every 25 s, ignores stale revisions, emits `status | welcome | session | game | error | closed`, and **reconnects automatically** with exponential backoff and full jitter (see [Algorithms](#algorithms)). Close codes `4001–4005` are terminal: no reconnect, a `closed` event instead.
- **`main.js`**: screens (`main`, `join`, `lobby`, `game`) are `<section data-screen>` elements that are hidden or shown. Rendering is a pure function of the last snapshot (`render()` → `renderLobby`/`renderGame`), so the UI always matches the server. The lobby shows the code (with a copy button), the players with connection status and host/you tags, and the settings: editable for the host, read-only for others. A setting is sent on `change`; a field the host is editing is not overwritten by incoming snapshots. The start button is disabled with the reason as a hint while `checkStartConditions` fails. The game screen is a placeholder that shows turn order and current player.
- **Persistence in the browser:** `sessionStorage["webromme.seat"] = {code, playerId, token}` (per tab, so a reload resumes the seat), `localStorage["webromme.name"]` (the last used name).
- **Escaping:** player names are untrusted input and are only inserted with `textContent` / text nodes, never with `innerHTML`.

## Protocol reference

All WebSocket messages are JSON objects with a `type` field. The only exceptions are the keep-alive strings `ping` / `pong`.

**Client → server**

| `type` | Payload | Allowed | Errors |
|--------|---------|---------|--------|
| `auth` | `{token}` | first message | `INVALID_TOKEN` (+ close 4001) |
| `settings` | `{settings: {decks, handSize}}` | host, lobby | `NOT_HOST`, `WRONG_PHASE`, `INVALID_SETTINGS` |
| `start` | `{}` | host, lobby | `NOT_HOST`, `WRONG_PHASE`, `NOT_ENOUGH_PLAYERS`, `SETTINGS_DO_NOT_WORK_OUT` |
| `action` | `{action}` | playing | `WRONG_PHASE`, `NOT_YOUR_TURN`, `NOT_IMPLEMENTED`, later rule errors |
| `leave` | `{}` | always | – |

Every message may carry `ref` (any JSON value); error replies echo it back.

**Server → client**

| `type` | Payload | When |
|--------|---------|------|
| `welcome` | `{you, session}` | after a successful `auth` |
| `session` | `{session}` | after every state change |
| `game` | `{rev, game}` | after every change during the game; private view |
| `error` | `{code, message, ref?}` | a request was rejected |
| `closed` | `{reason, winnerId?}` | the session ended (`HOST_LEFT`, `ABANDONED`, `EXPIRED`, `GAME_OVER`); the socket is closed next |

Public `session` object: `{protocol, code, phase, rev, hostId, settings, players: [{id, name, connected}], game: publicView | null}`. It never contains tokens or token hashes.

**Close codes:** `4001` invalid token · `4002` replaced by a newer connection · `4003` session closed / not found · `4004` left / removed · `4005` authentication timeout. Any other code (e.g. `1006` after a network loss) → the client reconnects.

## Algorithms

**Session code generation (rejection sampling).** Alphabet: `23456789ABCDEFGHJKMNPQRSTUVWXYZ`. That is 31 characters, without `0 O 1 I L`, which are easy to confuse when a code is read aloud or typed. Length 6 → 31⁶ ≈ 887 million codes. Random bytes come from `crypto.getRandomValues`. Mapping a byte with `byte % 31` would be biased (256 is not a multiple of 31, so the first 8 characters would be slightly more likely). Bytes ≥ 248 (= 256 − 256 mod 31) are therefore thrown away, and the rest are mapped with `% 31`, which gives a uniform distribution. On average 3 % of the bytes are thrown away; the generator draws 12 bytes per round and repeats until it has 6 characters. Collisions between live sessions are very unlikely (with 10,000 live sessions about 1 in 89,000 per new code) and are handled by the create–retry loop anyway.

**Reconnect: exponential backoff with full jitter.** Attempt *n* waits `random(0, min(10 s, 0.5 s · 2ⁿ⁻¹))`. The cap keeps a recovering client responsive; the jitter spreads out reconnects of many clients after a server restart (no "thundering herd"). The attempt counter is reset by a successful `welcome`, not by `open`, so a server that accepts sockets but rejects them right away still backs off.

**Start condition.** A game can start when there are 2–8 players and `decks · 52 − players · handSize ≥ 1`, i.e. after dealing there is at least one card left on the draw stack. `maxHandSize(decks, players) = min(30, ⌊(decks · 52 − 1) / players⌋)` gives the largest valid hand size; the lobby uses it as the input's `max`. Ranges: decks 1–4, hand size 1–30.

**Token check.** `SHA-256(token)` (Web Crypto) is compared with the stored hash using a constant-time XOR loop.

## Security considerations

- **Server authority.** Every change is validated on the server: role (host), phase, turn, setting ranges and start conditions. The client's checks are only for the user experience.
- **Seat tokens** are 256-bit random values. Only their hash is stored, they are never broadcast (an e2e test checks this), and they are sent in the first WebSocket message, not in the URL. Session codes are *not* secrets: knowing a code only lets you join a lobby, which is what the code is for.
- **Origin allow list** for browser requests (`ALLOWED_ORIGINS`). Set it to your GitHub Pages origin in production; do not leave `*`.
- **Input limits:** code pattern checked before addressing a Durable Object, bodies ≤ 4 KiB, WebSocket messages ≤ 64 KiB, names 1–24 characters without control characters, ≤ 8 players.
- **XSS:** names are rendered only as text.
- **Abuse / denial of service:** not implemented yet. Anybody can create sessions; each one costs one Durable Object with a small amount of storage and is deleted after 10 minutes without connections, or after 24 hours at most. If needed, add Cloudflare rate limiting rules on `POST /api/sessions/*`, or the Workers Rate Limiting binding.

## Testing

| Suite | Command (in `server/`) | Needs | Covers |
|-------|------------------------|-------|--------|
| Unit | `npm test` | Node ≥ 22 | code generator (validity, bias rejection, uniformity), normalizer, name cleaning, settings and start conditions, game module (turn order, turn check, `removePlayer`) |
| End-to-end | `npm run test:e2e` | running `npm run dev` | create, code collision, join, name de-duplication, auth, host-only checks, settings sync, start conditions, start, joining a running game is rejected, turn check, `NOT_IMPLEMENTED`, `ping`/`pong`, replacing a connection, leave → close, host leaving the lobby, guest leaving the lobby, invalid code/name/origin/token, WebSocket to a missing session |

`WEBROMME_SERVER=https://… npm run test:e2e` runs the end-to-end tests against a deployed Worker (requests without `Origin` are allowed). The timeouts (auth timeout, 60 s lobby grace period) have been checked by hand against `wrangler dev`; they are not part of the automated suite because they take more than a minute.

## Setup guide

### Requirements

- **Node.js ≥ 22** (for wrangler and the tests; the tests use the built-in `fetch`/`WebSocket`)
- A free **Cloudflare account** (Workers and Durable Objects on the Free plan)
- A **GitHub repository** with GitHub Pages enabled
- Any static file server for local development, e.g. Python (`python -m http.server`) or `npx serve`

### 1. Install

```sh
cd server
npm install
```

### 2. Run locally

Terminal 1 – server (Worker and Durable Objects run in the local `workerd` runtime; state is kept in `server/.wrangler/`):

```sh
cd server
npm run dev            # http://localhost:8787
```

Terminal 2 – client:

```sh
python -m http.server 8080 -d client     # or: npx serve client -l 8080
```

Open <http://localhost:8080> in two browser tabs (or two browsers): host in one, join with the code in the other. On `localhost` the client talks to `http://localhost:8787` automatically. `ALLOWED_ORIGINS` in `wrangler.jsonc` already allows `http://localhost:8080` and `http://127.0.0.1:8080`; if you use another port, add it there.

Tests:

```sh
cd server
npm test               # unit tests
npm run test:e2e       # with `npm run dev` running
```

### 3. Deploy the server to Cloudflare

```sh
cd server
npx wrangler login     # opens the browser once
npm run deploy
```

wrangler prints the Worker URL, e.g. `https://webromme-server.<your-subdomain>.workers.dev`. The first deploy also applies the Durable Object migration `v1` (creates the `SessionRoom` class with SQLite storage).

Set the allowed origin to your GitHub Pages site, either in `wrangler.jsonc`:

```jsonc
"vars": { "ALLOWED_ORIGINS": "https://<github-user>.github.io,http://localhost:8080,http://127.0.0.1:8080" }
```

and deploy again, or in the Cloudflare dashboard (Workers → webromme-server → Settings → Variables). The origin is scheme + host only, without a path, even if the site is served from `/webromme/`.

Check it: `curl https://webromme-server.<your-subdomain>.workers.dev/api/health` → `{"ok":true,"protocol":1}`.

### 4. Deploy the client to GitHub Pages

1. Set `PRODUCTION_SERVER_URL` in `client/js/config.js` to your Worker URL and commit it.
2. In the GitHub repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Push to `main`. The workflow `.github/workflows/pages.yml` uploads `client/` as the Pages artifact and deploys it (it runs on changes under `client/`, or manually via *Actions → Deploy client to GitHub Pages → Run workflow*).
4. The site is available at `https://<github-user>.github.io/<repository>/`. All paths in the client are relative, so the sub-path works without configuration.

### 5. Operations

- **Logs:** `npx wrangler tail` (live), or Workers Observability in the dashboard (`observability.enabled` is on).
- **Protocol changes:** client and server are deployed separately. When the message format changes incompatibly, increase `PROTOCOL_VERSION`. The server sends it in every `session` object, so a mismatch can be detected.
- **Durable Object class changes** (rename, delete) need a new entry in `migrations` in `wrangler.jsonc`; see the Cloudflare documentation on Durable Object migrations.
- **Costs:** one Durable Object per active session. Thanks to hibernation, idle sessions use no compute time; storage is deleted when a session ends.

### Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| "Could not reach the server." | wrong `PRODUCTION_SERVER_URL`, Worker not deployed, or a CORS preflight rejected: check `ALLOWED_ORIGINS` (exact origin, no trailing slash) |
| `403 FORBIDDEN_ORIGIN` | page origin missing in `ALLOWED_ORIGINS` |
| Lobby hangs on "Connecting…" / "Reconnecting…" | WebSocket blocked (proxy) or wrong server URL; the browser's network tab shows the `/ws` request |
| "Your seat in this session is no longer valid." | the session was closed or the seat expired (lobby grace period); host or join again |
| Deploy error about Durable Objects on the Free plan | the migration must use `new_sqlite_classes` (as configured) |
