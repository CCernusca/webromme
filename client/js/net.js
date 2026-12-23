// Networking: HTTP API calls and the WebSocket session connection.

import { SERVER_URL } from "./config.js";
import {
  ClientMsg,
  ServerMsg,
  ErrorCode,
  PING,
  PONG,
  TERMINAL_CLOSE_CODES,
  generateSessionCode,
} from "./protocol.js";

export class ApiError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(`${SERVER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError("NETWORK");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error ?? ErrorCode.INTERNAL);
  return data;
}

/**
 * Hosts a new session: generates a code, registers it, and on a collision
 * (SESSION_EXISTS) tries again with a fresh code.
 *
 * @returns {Promise<{code: string, playerId: string, token: string}>}
 */
export async function hostSession(name, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    const code = generateSessionCode();
    try {
      const seat = await post(`/api/sessions/${code}`, { name });
      return { code, ...seat };
    } catch (err) {
      if (err.code !== ErrorCode.SESSION_EXISTS) throw err;
    }
  }
  throw new ApiError(ErrorCode.SESSION_EXISTS);
}

/** Joins an existing session. @returns {Promise<{code, playerId, token}>} */
export async function joinSession(code, name) {
  const seat = await post(`/api/sessions/${code}/players`, { name });
  return { code, ...seat };
}

const PING_INTERVAL_MS = 25_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;

/**
 * A WebSocket connection to one session, with authentication, keep-alive and
 * automatic reconnection (exponential backoff with full jitter).
 *
 * Events (CustomEvent, data in event.detail):
 *   "status"  { status: "connecting" | "open" | "reconnecting" | "closed" }
 *   "welcome" { you, session }
 *   "session" { session }
 *   "game"    { rev, game }
 *   "error"   { code, message, ref }
 *   "closed"  { reason, code, ... }  terminal: the connection will not reconnect
 */
export class SessionConnection extends EventTarget {
  constructor({ code, token }) {
    super();
    this.code = code;
    this.token = token;
    this.ws = null;
    this.attempt = 0;
    this.stopped = false;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.lastRev = 0;
  }

  connect() {
    this.stopped = false;
    this.emit("status", { status: this.attempt === 0 ? "connecting" : "reconnecting" });
    const url = `${SERVER_URL.replace(/^http/, "ws")}/api/sessions/${this.code}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener("open", () => {
      // The token goes in the first message, not in the URL, so it does not
      // end up in request logs.
      ws.send(JSON.stringify({ type: ClientMsg.AUTH, token: this.token }));
      this.pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(PING), PING_INTERVAL_MS);
    });

    ws.addEventListener("message", (event) => {
      if (event.data === PONG) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handleMessage(msg);
    });

    ws.addEventListener("close", (event) => {
      clearInterval(this.pingTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (TERMINAL_CLOSE_CODES.has(event.code)) {
        this.stopped = true;
        this.emit("status", { status: "closed" });
        this.emit("closed", { code: event.code, reason: event.reason });
        return;
      }
      this.scheduleReconnect();
    });
  }

  handleMessage(msg) {
    switch (msg.type) {
      case ServerMsg.WELCOME:
        this.attempt = 0;
        this.lastRev = msg.session.rev;
        this.emit("status", { status: "open" });
        this.emit("welcome", msg);
        break;
      case ServerMsg.SESSION:
        // Ignore stale snapshots (revisions are strictly increasing).
        if (msg.session.rev < this.lastRev) return;
        this.lastRev = msg.session.rev;
        this.emit("session", msg);
        break;
      case ServerMsg.GAME:
        if (msg.rev < this.lastRev) return;
        this.emit("game", msg);
        break;
      case ServerMsg.ERROR:
        this.emit("error", msg);
        break;
      case ServerMsg.CLOSED:
        this.stopped = true;
        this.emit("closed", msg);
        break;
    }
  }

  scheduleReconnect() {
    this.attempt += 1;
    const cap = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (this.attempt - 1));
    const delay = Math.random() * cap;
    this.emit("status", { status: "reconnecting" });
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  /** Sends a message. Returns false if the socket is not open. */
  send(type, payload = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type, ...payload }));
    return true;
  }

  /** Closes the connection without reconnecting. */
  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.ws?.close(1000, "client closed");
    this.ws = null;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
