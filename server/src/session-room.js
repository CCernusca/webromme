// SessionRoom: one Durable Object instance per session code.
//
// Responsibilities:
//   - session registry entry (exists / phase) for exactly one session code
//   - player seats (name, secret token) and the host role
//   - WebSocket connections (Hibernation API) and broadcasting state
//   - persistence of the authoritative session state in Durable Object storage
//   - cleanup of abandoned sessions via alarms
//
// Game rules are delegated to ./game.js.
//
// Because Cloudflare routes every request for the same Durable Object id to
// the same single-threaded instance, all mutations of one session are
// serialized: there are no races between players of the same session.

import { DurableObject } from "cloudflare:workers";
import {
  PROTOCOL_VERSION,
  Phase,
  ClientMsg,
  ServerMsg,
  ErrorCode,
  ErrorText,
  CloseCode,
  CloseReason,
  DEFAULT_SETTINGS,
  MAX_PLAYERS,
  MAX_MESSAGE_BYTES,
  PING,
  PONG,
  sanitizeName,
  checkSettingsShape,
  checkStartConditions,
} from "../../client/js/protocol.js";
import * as Game from "./game.js";

const STORAGE_KEY = "session";

/** A socket must authenticate within this time. */
export const AUTH_TIMEOUT_MS = 10_000;
/** A seat in the lobby is kept this long for a disconnected (non-host) player. */
export const LOBBY_GRACE_MS = 60_000;
/** A session without any connected player is deleted after this time. */
export const ABANDON_AFTER_MS = 10 * 60_000;
/** Hard upper bound for the lifetime of a session. */
export const MAX_SESSION_AGE_MS = 24 * 60 * 60_000;
/** Sweep interval while something is pending (unauthenticated socket, grace period, ...). */
const SWEEP_INTERVAL_MS = 15_000;

export class SessionRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    /** @type {null | object} the authoritative session state, mirrored in storage */
    this.session = null;
    // Answer keep-alive pings without waking the object from hibernation.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // The constructor runs again after every hibernation/eviction. Load the
    // state before any event is delivered.
    ctx.blockConcurrencyWhile(async () => {
      this.session = (await ctx.storage.get(STORAGE_KEY)) ?? null;
    });
  }

  // -------------------------------------------------------------------------
  // RPC methods called by the Worker (HTTP API)
  // -------------------------------------------------------------------------

  /** Registers a new session with the calling player as host. */
  async create(code, name) {
    if (this.session) return { error: ErrorCode.SESSION_EXISTS };
    const cleanName = sanitizeName(name);
    if (!cleanName) return { error: ErrorCode.INVALID_NAME };

    const now = Date.now();
    const { player, token } = await newPlayer(cleanName, now);
    this.session = {
      code,
      phase: Phase.LOBBY,
      createdAt: now,
      emptySince: now, // nobody connected yet
      rev: 1,
      hostId: player.id,
      settings: { ...DEFAULT_SETTINGS },
      players: [player],
      game: null,
    };
    await this.save();
    await this.scheduleSweep();
    return { playerId: player.id, token };
  }

  /** Adds a player to a session that is still in the lobby. */
  async join(name) {
    const s = this.session;
    if (!s) return { error: ErrorCode.SESSION_NOT_FOUND };
    if (s.phase !== Phase.LOBBY) return { error: ErrorCode.SESSION_PLAYING };
    if (s.players.length >= MAX_PLAYERS) return { error: ErrorCode.SESSION_FULL };
    const cleanName = sanitizeName(name);
    if (!cleanName) return { error: ErrorCode.INVALID_NAME };

    const { player, token } = await newPlayer(uniqueName(cleanName, s.players), Date.now());
    s.players.push(player);
    await this.commit();
    await this.scheduleSweep();
    return { playerId: player.id, token };
  }

  // -------------------------------------------------------------------------
  // WebSocket upgrade (fetch from the Worker)
  // -------------------------------------------------------------------------

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse(426, { error: ErrorCode.BAD_REQUEST });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (!this.session) {
      // Browsers cannot read the status of a failed upgrade, so the socket is
      // accepted and closed with a terminal code instead. This stops clients
      // that try to resume an ended session from reconnecting forever.
      server.accept();
      sendError(server, ErrorCode.SESSION_NOT_FOUND);
      server.close(CloseCode.SESSION_CLOSED, ErrorCode.SESSION_NOT_FOUND);
      return new Response(null, { status: 101, webSocket: client });
    }

    // acceptWebSocket (instead of server.accept()) enables hibernation: the
    // object may be evicted from memory while sockets stay open.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ playerId: null, connectedAt: Date.now() });
    await this.scheduleSweep();
    return new Response(null, { status: 101, webSocket: client });
  }

  // -------------------------------------------------------------------------
  // WebSocket events (Hibernation API)
  // -------------------------------------------------------------------------

  async webSocketMessage(ws, raw) {
    if (!this.session) {
      ws.close(CloseCode.SESSION_CLOSED, "session closed");
      return;
    }
    const size = typeof raw === "string" ? raw.length : raw.byteLength;
    if (size > MAX_MESSAGE_BYTES) return sendError(ws, ErrorCode.BAD_REQUEST);

    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return sendError(ws, ErrorCode.BAD_REQUEST);
    }
    if (!msg || typeof msg.type !== "string") return sendError(ws, ErrorCode.BAD_REQUEST);

    const { playerId } = ws.deserializeAttachment() ?? {};
    if (msg.type === ClientMsg.AUTH) return this.onAuth(ws, msg);
    if (!playerId) return sendError(ws, ErrorCode.NOT_AUTHENTICATED, msg.ref);

    switch (msg.type) {
      case ClientMsg.SETTINGS:
        return this.onSettings(ws, playerId, msg);
      case ClientMsg.START:
        return this.onStart(ws, playerId, msg);
      case ClientMsg.ACTION:
        return this.onAction(ws, playerId, msg);
      case ClientMsg.LEAVE:
        return this.removePlayer(playerId, CloseCode.LEFT);
      default:
        return sendError(ws, ErrorCode.BAD_REQUEST, msg.ref);
    }
  }

  async webSocketClose(ws, _code, _reason, _wasClean) {
    await this.onDisconnect(ws);
  }

  async webSocketError(ws, _error) {
    await this.onDisconnect(ws);
  }

  // -------------------------------------------------------------------------
  // Message handlers
  // -------------------------------------------------------------------------

  async onAuth(ws, msg) {
    const s = this.session;
    const player = typeof msg.token === "string" ? await findPlayerByToken(s.players, msg.token) : null;
    if (!player) {
      sendError(ws, ErrorCode.INVALID_TOKEN, msg.ref);
      ws.close(CloseCode.INVALID_TOKEN, "invalid token");
      return;
    }
    // One socket per player: a new tab/device replaces the old connection.
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws && other.deserializeAttachment()?.playerId === player.id) {
        other.close(CloseCode.REPLACED, "replaced by a newer connection");
      }
    }
    ws.serializeAttachment({ playerId: player.id, connectedAt: Date.now() });
    s.emptySince = null;

    send(ws, { type: ServerMsg.WELCOME, you: player.id, session: this.publicSession() });
    if (s.game) send(ws, this.gameMessage(player.id));
    await this.commit(); // connection status changed for everybody else
  }

  async onSettings(ws, playerId, msg) {
    const s = this.session;
    if (playerId !== s.hostId) return sendError(ws, ErrorCode.NOT_HOST, msg.ref);
    if (s.phase !== Phase.LOBBY) return sendError(ws, ErrorCode.WRONG_PHASE, msg.ref);
    const settings = { decks: msg.settings?.decks, handSize: msg.settings?.handSize };
    const error = checkSettingsShape(settings);
    if (error) return sendError(ws, error, msg.ref);
    s.settings = settings;
    await this.commit();
  }

  async onStart(ws, playerId, msg) {
    const s = this.session;
    if (playerId !== s.hostId) return sendError(ws, ErrorCode.NOT_HOST, msg.ref);
    if (s.phase !== Phase.LOBBY) return sendError(ws, ErrorCode.WRONG_PHASE, msg.ref);
    const error = checkStartConditions(s.settings, s.players.length);
    if (error) return sendError(ws, error, msg.ref);

    s.phase = Phase.PLAYING;
    s.game = Game.createGame({
      playerIds: s.players.map((p) => p.id),
      hostId: s.hostId,
      settings: s.settings,
    });
    await this.commit();
  }

  async onAction(ws, playerId, msg) {
    const s = this.session;
    if (s.phase !== Phase.PLAYING) return sendError(ws, ErrorCode.WRONG_PHASE, msg.ref);
    let result;
    try {
      result = Game.applyAction(s.game, playerId, msg.action);
    } catch (err) {
      if (err instanceof Game.GameError) return sendError(ws, err.code, msg.ref);
      console.error("game action failed", err);
      return sendError(ws, ErrorCode.INTERNAL, msg.ref);
    }
    s.game = result.game;
    await this.commit();
    // The final table was broadcast by commit(); then the winner is announced
    // and the session code is removed (flowchart: end of game).
    if (result.gameOver) await this.closeSession(CloseReason.GAME_OVER, { winnerIds: result.gameOver.winnerIds });
  }

  async onDisconnect(ws) {
    const { playerId } = ws.deserializeAttachment() ?? {};
    const s = this.session;
    if (!s || !playerId) return;
    const player = s.players.find((p) => p.id === playerId);
    if (!player) return;
    player.lastSeen = Date.now();
    if (this.connectedPlayerIds(ws).size === 0) s.emptySince = Date.now();
    await this.commit(ws);
    await this.scheduleSweep();
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  /** Removes a player for good (explicit leave or expired lobby seat). */
  async removePlayer(playerId, closeCode) {
    const s = this.session;
    if (!s) return;
    if (s.phase === Phase.LOBBY && playerId === s.hostId) {
      // Without the host the lobby cannot be configured or started.
      return this.closeSession(CloseReason.HOST_LEFT);
    }
    s.players = s.players.filter((p) => p.id !== playerId);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.deserializeAttachment()?.playerId === playerId) ws.close(closeCode, "left");
    }
    if (s.phase === Phase.PLAYING) {
      s.game = Game.removePlayer(s.game, playerId);
      if (s.players.length < 2) return this.closeSession(CloseReason.ABANDONED);
      if (playerId === s.hostId) s.hostId = s.game.turnOrder[0];
    }
    await this.commit();
  }

  /**
   * Ends the session: notifies everybody, closes all sockets and deletes all
   * storage. The session code is free again afterwards.
   */
  async closeSession(reason, extra = {}) {
    const message = JSON.stringify({ type: ServerMsg.CLOSED, reason, ...extra });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
        ws.close(CloseCode.SESSION_CLOSED, reason);
      } catch {
        // socket already gone
      }
    }
    this.session = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /**
   * Alarm: periodic housekeeping. Alarms survive hibernation and eviction, so
   * all timeouts are implemented here instead of with setTimeout.
   */
  async alarm() {
    const s = this.session;
    if (!s) return;
    const now = Date.now();

    if (now - s.createdAt >= MAX_SESSION_AGE_MS) return this.closeSession(CloseReason.EXPIRED);

    // Close sockets that never authenticated.
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() ?? { playerId: null, connectedAt: 0 };
      if (!att.playerId && now - att.connectedAt >= AUTH_TIMEOUT_MS) {
        ws.close(CloseCode.AUTH_TIMEOUT, "authentication timeout");
      }
    }

    const connected = this.connectedPlayerIds();
    if (connected.size === 0 && s.emptySince && now - s.emptySince >= ABANDON_AFTER_MS) {
      return this.closeSession(CloseReason.ABANDONED);
    }

    // Free lobby seats of players who did not come back in time.
    if (s.phase === Phase.LOBBY) {
      const expired = s.players.filter(
        (p) => p.id !== s.hostId && !connected.has(p.id) && now - p.lastSeen >= LOBBY_GRACE_MS,
      );
      for (const p of expired) await this.removePlayer(p.id, CloseCode.LEFT);
    }

    await this.scheduleSweep();
  }

  /**
   * Schedules the next alarm: soon if something is pending, otherwise at the
   * hard expiry time of the session.
   */
  async scheduleSweep() {
    const s = this.session;
    if (!s) return;
    const now = Date.now();
    const connected = this.connectedPlayerIds();
    const sockets = this.ctx.getWebSockets();
    const pending =
      sockets.some((ws) => !ws.deserializeAttachment()?.playerId) ||
      connected.size === 0 ||
      (s.phase === Phase.LOBBY && s.players.some((p) => !connected.has(p.id)));
    const next = pending ? now + SWEEP_INTERVAL_MS : s.createdAt + MAX_SESSION_AGE_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next || (!pending && current !== next)) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  // -------------------------------------------------------------------------
  // State, persistence and broadcasting
  // -------------------------------------------------------------------------

  async save() {
    await this.ctx.storage.put(STORAGE_KEY, this.session);
  }

  /**
   * Commits a state change: bumps the revision, persists the state and sends
   * the new state to every connected player.
   *
   * @param {WebSocket} [closing] a socket that is closing and must be skipped
   */
  async commit(closing) {
    const s = this.session;
    s.rev += 1;
    await this.save();
    const sessionMessage = JSON.stringify({ type: ServerMsg.SESSION, session: this.publicSession(closing) });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === closing) continue;
      const playerId = ws.deserializeAttachment()?.playerId;
      if (!playerId) continue;
      trySend(ws, sessionMessage);
      if (s.game) trySend(ws, JSON.stringify(this.gameMessage(playerId)));
    }
  }

  /** Ids of players that currently have an authenticated socket. */
  connectedPlayerIds(except) {
    const ids = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const playerId = ws.deserializeAttachment()?.playerId;
      if (playerId) ids.add(playerId);
    }
    return ids;
  }

  /** The session state every player may see. Never contains tokens. */
  publicSession(except) {
    const s = this.session;
    const connected = this.connectedPlayerIds(except);
    return {
      protocol: PROTOCOL_VERSION,
      code: s.code,
      phase: s.phase,
      rev: s.rev,
      hostId: s.hostId,
      settings: s.settings,
      players: s.players.map((p) => ({ id: p.id, name: p.name, connected: connected.has(p.id) })),
      game: s.game ? Game.publicView(s.game) : null,
    };
  }

  /** The private part of the game state for one player. */
  gameMessage(playerId) {
    return { type: ServerMsg.GAME, rev: this.session.rev, game: Game.privateView(this.session.game, playerId) };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function send(ws, message) {
  ws.send(JSON.stringify(message));
}

function trySend(ws, text) {
  try {
    ws.send(text);
  } catch {
    // The socket closed between getWebSockets() and send(); its close event
    // will update the state.
  }
}

function sendError(ws, code, ref) {
  trySend(ws, JSON.stringify({ type: ServerMsg.ERROR, code, message: ErrorText[code] ?? code, ref }));
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Creates a player record and its secret token. Only the token's hash is stored. */
async function newPlayer(name, now) {
  const token = randomBase64Url(32);
  return {
    token,
    player: { id: crypto.randomUUID(), name, tokenHash: await sha256(token), joinedAt: now, lastSeen: now },
  };
}

async function findPlayerByToken(players, token) {
  const hash = await sha256(token);
  return players.find((p) => timingSafeEqual(p.tokenHash, hash)) ?? null;
}

/** Appends " (2)", " (3)", ... if the name is already taken in this session. */
function uniqueName(name, players) {
  const taken = new Set(players.map((p) => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name} (${i})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function randomBase64Url(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
