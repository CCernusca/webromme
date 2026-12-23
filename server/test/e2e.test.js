// End-to-end tests against a running server (`npm run dev`, default
// http://localhost:8787; override with WEBROMME_SERVER). Uses Node's built-in
// fetch and WebSocket (Node >= 22).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  ClientMsg,
  CloseCode,
  CloseReason,
  ErrorCode,
  GameAction,
  Phase,
  ServerMsg,
  generateSessionCode,
} from "../../client/js/protocol.js";

const BASE = process.env.WEBROMME_SERVER ?? "http://localhost:8787";

async function post(path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const clients = new Set();
// Close every socket at the end, so a failed assertion cannot keep the test
// process alive.
after(() => clients.forEach((c) => c.ws.close()));

/** Minimal client: queues incoming messages and lets tests await them. */
class Client {
  constructor(code) {
    clients.add(this);
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/sessions/${code}/ws`);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.closed = new Promise((resolve) => this.ws.addEventListener("close", (e) => resolve(e.code)));
    this.ws.addEventListener("message", (e) => {
      if (e.data === "pong") return this.push({ type: "pong" });
      this.push(JSON.parse(e.data));
    });
  }
  push(msg) {
    this.messages.push(msg);
    for (const w of [...this.waiters]) w();
  }
  send(type, payload = {}) {
    this.ws.send(JSON.stringify({ type, ...payload }));
  }
  /** Resolves with (and consumes) the first queued message matching pred. */
  next(pred, timeout = 3000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const i = this.messages.findIndex(pred);
        if (i === -1) return false;
        const [msg] = this.messages.splice(i, 1);
        this.waiters = this.waiters.filter((w) => w !== check);
        clearTimeout(timer);
        resolve(msg);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== check);
        reject(new Error(`timeout; got ${JSON.stringify(this.messages)}`));
      }, timeout);
      if (!check()) this.waiters.push(check);
    });
  }
  type(t, extra = () => true) {
    return this.next((m) => m.type === t && extra(m));
  }
  close() {
    this.ws.close();
  }
}

async function connect(code, token) {
  const c = new Client(code);
  await c.opened;
  c.send(ClientMsg.AUTH, { token });
  const welcome = await c.type(ServerMsg.WELCOME);
  return { c, welcome };
}

test("health", async () => {
  const res = await fetch(`${BASE}/api/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test("create, collide, join, sync settings, start, play", async () => {
  const code = generateSessionCode();
  const host = await post(`/api/sessions/${code}`, { name: "Host" });
  assert.equal(host.status, 201);
  assert.ok(host.body.token && host.body.playerId);

  const dup = await post(`/api/sessions/${code}`, { name: "Other" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, ErrorCode.SESSION_EXISTS);

  const { c: h, welcome } = await connect(code, host.body.token);
  assert.equal(welcome.you, host.body.playerId);
  assert.equal(welcome.session.phase, Phase.LOBBY);
  assert.equal(welcome.session.hostId, host.body.playerId);
  assert.ok(!JSON.stringify(welcome).includes(host.body.token), "token must never be broadcast");

  // Not enough players yet.
  h.send(ClientMsg.START);
  assert.equal((await h.type(ServerMsg.ERROR)).code, ErrorCode.NOT_ENOUGH_PLAYERS);

  const guest = await post(`/api/sessions/${code}/players`, { name: "Host" });
  assert.equal(guest.status, 201);
  // The host sees the new player (with a de-duplicated name).
  const joined = await h.type(ServerMsg.SESSION, (m) => m.session.players.length === 2);
  assert.equal(joined.session.players[1].name, "Host (2)");

  const { c: g } = await connect(code, guest.body.token);
  await h.type(ServerMsg.SESSION, (m) => m.session.players.every((p) => p.connected));

  // Only the host may change settings.
  g.send(ClientMsg.SETTINGS, { settings: { decks: 1, handSize: 7 } });
  assert.equal((await g.type(ServerMsg.ERROR)).code, ErrorCode.NOT_HOST);

  h.send(ClientMsg.SETTINGS, { settings: { decks: 9, handSize: 7 } });
  assert.equal((await h.type(ServerMsg.ERROR)).code, ErrorCode.INVALID_SETTINGS);

  h.send(ClientMsg.SETTINGS, { settings: { decks: 1, handSize: 26 } });
  const synced = await g.type(ServerMsg.SESSION, (m) => m.session.settings.handSize === 26);
  assert.deepEqual(synced.session.settings, { decks: 1, handSize: 26 });

  // 1 deck, 2 players x 26 = 52 -> no stack left.
  h.send(ClientMsg.START);
  assert.equal((await h.type(ServerMsg.ERROR)).code, ErrorCode.SETTINGS_DO_NOT_WORK_OUT);

  h.send(ClientMsg.SETTINGS, { settings: { decks: 2, handSize: 13 } });
  await h.type(ServerMsg.SESSION, (m) => m.session.settings.decks === 2);

  g.send(ClientMsg.START);
  assert.equal((await g.type(ServerMsg.ERROR)).code, ErrorCode.NOT_HOST);

  h.send(ClientMsg.START);
  const started = await g.type(ServerMsg.SESSION, (m) => m.session.phase === Phase.PLAYING);
  const hostId = host.body.playerId;
  const guestId = guest.body.playerId;
  assert.equal(started.session.game.currentPlayerId, hostId);
  assert.deepEqual(started.session.game.turnOrder, [hostId, guestId]);
  assert.equal(started.session.game.stackCount, 104 - 26);
  assert.deepEqual(started.session.game.handCounts, { [hostId]: 13, [guestId]: 13 });
  assert.deepEqual(started.session.game.table, []);
  // Private views: own hand only; the working table only for the current player.
  const guestView = (await g.type(ServerMsg.GAME)).game;
  assert.equal(guestView.hand.length, 13);
  assert.equal(guestView.table, undefined);
  const hostView = (await h.type(ServerMsg.GAME)).game;
  assert.equal(hostView.hand.length, 13);
  assert.deepEqual(hostView.table, []);
  assert.ok(!JSON.stringify(started).includes('"hands"'), "hands are never public");

  // Running sessions cannot be joined.
  const late = await post(`/api/sessions/${code}/players`, { name: "Late" });
  assert.equal(late.status, 409);
  assert.equal(late.body.error, ErrorCode.SESSION_PLAYING);

  g.send(ClientMsg.ACTION, { action: { type: GameAction.DRAW } });
  assert.equal((await g.type(ServerMsg.ERROR)).code, ErrorCode.NOT_YOUR_TURN);
  h.send(ClientMsg.ACTION, { action: { type: "bogus" }, ref: 7 });
  const bad = await h.type(ServerMsg.ERROR);
  assert.equal(bad.code, ErrorCode.BAD_ACTION);
  assert.equal(bad.ref, 7);

  // Host draws and ends the turn.
  h.send(ClientMsg.ACTION, { action: { type: GameAction.DRAW } });
  const drawn = await g.type(ServerMsg.SESSION, (m) => m.session.game?.stackCount === 77);
  assert.equal(drawn.session.game.handCounts[hostId], 14);
  assert.equal((await h.type(ServerMsg.GAME, (m) => m.game.hand.length === 14)).game.drawnCard !== null, true);
  h.send(ClientMsg.ACTION, { action: { type: GameAction.DRAW } });
  assert.equal((await h.type(ServerMsg.ERROR)).code, ErrorCode.ALREADY_DRAWN);
  h.send(ClientMsg.ACTION, { action: { type: GameAction.END_TURN } });
  await g.type(ServerMsg.SESSION, (m) => m.session.game?.currentPlayerId === guestId);

  // Guest must play or draw; a single card is no valid meld; restore undoes it.
  g.send(ClientMsg.ACTION, { action: { type: GameAction.END_TURN } });
  assert.equal((await g.type(ServerMsg.ERROR)).code, ErrorCode.MUST_PLAY_OR_DRAW);
  const myHand = (await g.type(ServerMsg.GAME, (m) => m.game.table !== undefined)).game.hand;
  g.send(ClientMsg.ACTION, { action: { type: GameAction.PLAY, cardId: myHand[0], x: 200, y: 100 } });
  const working = await g.type(ServerMsg.GAME, (m) => m.game.table?.length === 1);
  assert.equal(working.game.hand.length, 12);
  assert.equal(working.game.playedCount, 1);
  // The host still sees the committed table and 13 cards for the guest.
  const committed = await h.type(ServerMsg.SESSION, (m) => m.session.rev === working.rev);
  assert.deepEqual(committed.session.game.table, []);
  assert.equal(committed.session.game.handCounts[guestId], 13);
  g.send(ClientMsg.ACTION, { action: { type: GameAction.END_TURN } });
  assert.equal((await g.type(ServerMsg.ERROR)).code, ErrorCode.TABLE_INVALID);
  g.send(ClientMsg.ACTION, { action: { type: GameAction.RESTORE } });
  const restored = await g.type(ServerMsg.GAME, (m) => m.game.table?.length === 0);
  assert.equal(restored.game.hand.length, 13);

  // Keep-alive is answered by the runtime.
  h.ws.send("ping");
  await h.type("pong");

  // Reconnect: a second connection with the same token replaces the first.
  const { c: g2 } = await connect(code, guest.body.token);
  assert.equal(await g.closed, CloseCode.REPLACED);

  // A player leaving a 2-player game ends the session.
  g2.send(ClientMsg.LEAVE);
  const closed = await h.type(ServerMsg.CLOSED);
  assert.equal(closed.reason, CloseReason.ABANDONED);
  assert.equal(await h.closed, CloseCode.SESSION_CLOSED);

  // The code is free again.
  const again = await post(`/api/sessions/${code}/players`, { name: "X" });
  assert.equal(again.body.error, ErrorCode.SESSION_NOT_FOUND);
});

test("host leaving the lobby closes the session", async () => {
  const code = generateSessionCode();
  const host = await post(`/api/sessions/${code}`, { name: "H" });
  const guest = await post(`/api/sessions/${code}/players`, { name: "G" });
  const { c: h } = await connect(code, host.body.token);
  const { c: g } = await connect(code, guest.body.token);
  h.send(ClientMsg.LEAVE);
  assert.equal((await g.type(ServerMsg.CLOSED)).reason, CloseReason.HOST_LEFT);
  assert.equal(await g.closed, CloseCode.SESSION_CLOSED);
});

test("guest leaving the lobby is removed", async () => {
  const code = generateSessionCode();
  const host = await post(`/api/sessions/${code}`, { name: "H" });
  const guest = await post(`/api/sessions/${code}/players`, { name: "G" });
  const { c: h } = await connect(code, host.body.token);
  const { c: g } = await connect(code, guest.body.token);
  g.send(ClientMsg.LEAVE);
  await h.type(ServerMsg.SESSION, (m) => m.session.players.length === 1);
  assert.equal(await g.closed, CloseCode.LEFT);
  h.send(ClientMsg.LEAVE);
  await h.closed;
});

test("invalid requests", async () => {
  assert.equal((await post(`/api/sessions/abc`, { name: "H" })).body.error, ErrorCode.INVALID_CODE);
  const code = generateSessionCode();
  assert.equal((await post(`/api/sessions/${code}`, { name: " " })).body.error, ErrorCode.INVALID_NAME);
  assert.equal((await post(`/api/sessions/${code}/players`, { name: "G" })).body.error, ErrorCode.SESSION_NOT_FOUND);

  const evil = await post(`/api/sessions/${code}`, { name: "H" }, { Origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(evil.body.error, ErrorCode.FORBIDDEN_ORIGIN);

  // WebSocket to a session that does not exist: terminal close.
  const ghost = new Client(code);
  assert.equal(await ghost.closed, CloseCode.SESSION_CLOSED);

  // Wrong token.
  await post(`/api/sessions/${code}`, { name: "H" });
  const bad = new Client(code);
  await bad.opened;
  bad.send(ClientMsg.SETTINGS, { settings: { decks: 1, handSize: 1 } });
  assert.equal((await bad.type(ServerMsg.ERROR)).code, ErrorCode.NOT_AUTHENTICATED);
  bad.send(ClientMsg.AUTH, { token: "nope" });
  assert.equal((await bad.type(ServerMsg.ERROR)).code, ErrorCode.INVALID_TOKEN);
  assert.equal(await bad.closed, CloseCode.INVALID_TOKEN);
});
