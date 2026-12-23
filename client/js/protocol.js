// Shared protocol definitions for WebRomme.
//
// This module is the single source of truth for everything client and server
// must agree on: session code format, limits, settings validation, message
// types, error codes and WebSocket close codes. It is imported directly by the
// browser (as an ES module served from GitHub Pages) and bundled into the
// Cloudflare Worker by wrangler/esbuild. It must therefore stay dependency-free
// and only use APIs available in both environments (Web Crypto, no DOM).

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Session codes
// ---------------------------------------------------------------------------

/** Characters used in session codes. 0/O, 1/I/L are left out to avoid typos. */
export const SESSION_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const SESSION_CODE_LENGTH = 6;
export const SESSION_CODE_PATTERN = /^[2-9A-HJKMNP-Z]{6}$/;

/**
 * Generates a uniformly distributed random session code.
 *
 * Uses rejection sampling on random bytes: a byte is only accepted if it is
 * below the largest multiple of the alphabet size that fits into 256, so every
 * character has exactly the same probability (no modulo bias).
 *
 * @param {(bytes: Uint8Array) => Uint8Array} [fillRandom] source of random bytes
 * @returns {string}
 */
export function generateSessionCode(fillRandom = (b) => crypto.getRandomValues(b)) {
  const n = SESSION_CODE_ALPHABET.length;
  const limit = 256 - (256 % n); // 248 for n = 31
  let code = "";
  while (code.length < SESSION_CODE_LENGTH) {
    const bytes = fillRandom(new Uint8Array(SESSION_CODE_LENGTH * 2));
    for (const byte of bytes) {
      if (byte < limit) code += SESSION_CODE_ALPHABET[byte % n];
      if (code.length === SESSION_CODE_LENGTH) break;
    }
  }
  return code;
}

/** Normalizes user input: upper case, separators and whitespace removed. */
export function normalizeSessionCode(input) {
  return String(input ?? "")
    .toUpperCase()
    .replace(/[\s-]+/g, "");
}

export function isValidSessionCode(code) {
  return typeof code === "string" && SESSION_CODE_PATTERN.test(code);
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;
export const MAX_NAME_LENGTH = 24;
export const CARDS_PER_DECK = 52; // no jokers
export const MIN_DECKS = 1;
export const MAX_DECKS = 4;
export const MIN_HAND_SIZE = 1;
export const MAX_HAND_SIZE = 30;
export const MAX_MESSAGE_BYTES = 64 * 1024;

export const DEFAULT_SETTINGS = Object.freeze({ decks: 2, handSize: 13 });

/** Trims and validates a player name. Returns the cleaned name or null. */
export function sanitizeName(name) {
  if (typeof name !== "string") return null;
  // Collapse whitespace and strip control characters.
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > MAX_NAME_LENGTH) return null;
  return cleaned;
}

// ---------------------------------------------------------------------------
// Settings validation
// ---------------------------------------------------------------------------

/**
 * Checks that settings are well-formed (types and ranges), independent of the
 * number of players. Used when the host changes settings in the lobby.
 *
 * @returns {string|null} error code or null if valid
 */
export function checkSettingsShape(settings) {
  if (!settings || typeof settings !== "object") return ErrorCode.INVALID_SETTINGS;
  const { decks, handSize } = settings;
  if (!Number.isInteger(decks) || decks < MIN_DECKS || decks > MAX_DECKS) return ErrorCode.INVALID_SETTINGS;
  if (!Number.isInteger(handSize) || handSize < MIN_HAND_SIZE || handSize > MAX_HAND_SIZE) {
    return ErrorCode.INVALID_SETTINGS;
  }
  return null;
}

/**
 * Largest starting hand size for the given number of decks and players such
 * that at least one card remains on the draw stack after dealing.
 */
export function maxHandSize(decks, playerCount) {
  if (playerCount < 1) return MAX_HAND_SIZE;
  return Math.min(MAX_HAND_SIZE, Math.floor((decks * CARDS_PER_DECK - 1) / playerCount));
}

/**
 * Full check performed before a game starts: player count and whether the
 * number of decks, the starting hand size and the number of players work out.
 *
 * Condition: decks * 52 - players * handSize >= 1 (the draw stack is not empty).
 *
 * @returns {string|null} error code or null if the game can start
 */
export function checkStartConditions(settings, playerCount) {
  if (playerCount < MIN_PLAYERS) return ErrorCode.NOT_ENOUGH_PLAYERS;
  if (playerCount > MAX_PLAYERS) return ErrorCode.SESSION_FULL;
  const shapeError = checkSettingsShape(settings);
  if (shapeError) return shapeError;
  if (settings.decks * CARDS_PER_DECK - playerCount * settings.handSize < 1) {
    return ErrorCode.SETTINGS_DO_NOT_WORK_OUT;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Game actions, sent as { type: ClientMsg.ACTION, action: { type, ... } }. */
export const GameAction = Object.freeze({
  // hand card -> table: { cardId, meldId, index } into a meld, or { cardId, x, y } as a new meld
  PLAY: "play",
  // table card -> elsewhere: same targets as PLAY; the card is taken out of its meld
  MOVE_CARD: "moveCard",
  // move a whole meld: { meldId, x, y }
  MOVE_MELD: "moveMeld",
  DRAW: "draw", // {}
  RESTORE: "restore", // {} reset table and hand to the start of the turn (drawn card kept)
  END_TURN: "endTurn", // {}
});

/** Session lifecycle phases. */
export const Phase = Object.freeze({
  LOBBY: "lobby",
  PLAYING: "playing",
});

/** Client -> server message types (sent over the WebSocket). */
export const ClientMsg = Object.freeze({
  AUTH: "auth", // { token }                       must be the first message
  SETTINGS: "settings", // { settings: {decks, handSize} } host only, lobby only
  START: "start", // {}                            host only, lobby only
  ACTION: "action", // { action }                  game action, forwarded to game module
  LEAVE: "leave", // {}                            leave the session for good
});

/** Server -> client message types. */
export const ServerMsg = Object.freeze({
  WELCOME: "welcome", // { you, session }             reply to a successful AUTH
  SESSION: "session", // { session }                  public session state changed
  GAME: "game", // { game }                           this player's view of the game changed
  ERROR: "error", // { code, message, ref? }          a request was rejected
  CLOSED: "closed", // { reason }                     the session ended; socket closes next
});

/** Error codes, used in HTTP JSON bodies and in ERROR messages. */
export const ErrorCode = Object.freeze({
  BAD_REQUEST: "BAD_REQUEST",
  INVALID_CODE: "INVALID_CODE",
  INVALID_NAME: "INVALID_NAME",
  SESSION_EXISTS: "SESSION_EXISTS",
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  SESSION_PLAYING: "SESSION_PLAYING",
  SESSION_FULL: "SESSION_FULL",
  INVALID_TOKEN: "INVALID_TOKEN",
  NOT_AUTHENTICATED: "NOT_AUTHENTICATED",
  NOT_HOST: "NOT_HOST",
  WRONG_PHASE: "WRONG_PHASE",
  INVALID_SETTINGS: "INVALID_SETTINGS",
  NOT_ENOUGH_PLAYERS: "NOT_ENOUGH_PLAYERS",
  SETTINGS_DO_NOT_WORK_OUT: "SETTINGS_DO_NOT_WORK_OUT",
  NOT_YOUR_TURN: "NOT_YOUR_TURN",
  NOT_IMPLEMENTED: "NOT_IMPLEMENTED",
  BAD_ACTION: "BAD_ACTION",
  CARD_NOT_IN_HAND: "CARD_NOT_IN_HAND",
  CARD_NOT_ON_TABLE: "CARD_NOT_ON_TABLE",
  MELD_NOT_FOUND: "MELD_NOT_FOUND",
  CARD_DOES_NOT_FIT: "CARD_DOES_NOT_FIT",
  ALREADY_DRAWN: "ALREADY_DRAWN",
  ALREADY_PLAYED: "ALREADY_PLAYED",
  STACK_EMPTY: "STACK_EMPTY",
  MUST_PLAY_OR_DRAW: "MUST_PLAY_OR_DRAW",
  TABLE_INVALID: "TABLE_INVALID",
  FORBIDDEN_ORIGIN: "FORBIDDEN_ORIGIN",
  INTERNAL: "INTERNAL",
});

/** Human-readable messages for error codes (shown by the client). */
export const ErrorText = Object.freeze({
  BAD_REQUEST: "The request was malformed.",
  INVALID_CODE: "That is not a valid session code.",
  INVALID_NAME: `Please enter a name (1-${MAX_NAME_LENGTH} characters).`,
  SESSION_EXISTS: "That session code is already taken.",
  SESSION_NOT_FOUND: "There is no session with that code.",
  SESSION_PLAYING: "That session is already playing.",
  SESSION_FULL: `That session is full (max. ${MAX_PLAYERS} players).`,
  INVALID_TOKEN: "Your seat in this session is no longer valid.",
  NOT_AUTHENTICATED: "Not connected to the session yet.",
  NOT_HOST: "Only the host can do that.",
  WRONG_PHASE: "That is not possible right now.",
  INVALID_SETTINGS: "Those settings are not valid.",
  NOT_ENOUGH_PLAYERS: `At least ${MIN_PLAYERS} players are needed.`,
  SETTINGS_DO_NOT_WORK_OUT: "There are not enough cards for that many players and that hand size.",
  NOT_YOUR_TURN: "It is not your turn.",
  NOT_IMPLEMENTED: "That is not implemented yet.",
  BAD_ACTION: "That move is not possible.",
  CARD_NOT_IN_HAND: "That card is not in your hand.",
  CARD_NOT_ON_TABLE: "That card is not on the table.",
  MELD_NOT_FOUND: "That meld does not exist any more.",
  CARD_DOES_NOT_FIT: "That card does not fit there.",
  ALREADY_DRAWN: "You have already drawn a card this turn. Finish your move or end your turn.",
  ALREADY_PLAYED: "You have already played cards this turn. Restore the table to draw instead.",
  STACK_EMPTY: "The stack is empty.",
  MUST_PLAY_OR_DRAW: "Play at least one card from your hand or draw a card first.",
  TABLE_INVALID: "Please finish your move: every card on the table must be in a set or run of at least 3 cards.",
  FORBIDDEN_ORIGIN: "This site is not allowed to use the server.",
  INTERNAL: "Something went wrong on the server.",
});

/**
 * WebSocket close codes (4000-4999 are reserved for applications).
 * Any of these means "do not reconnect".
 */
export const CloseCode = Object.freeze({
  INVALID_TOKEN: 4001,
  REPLACED: 4002, // the same player connected from another tab/device
  SESSION_CLOSED: 4003,
  LEFT: 4004, // player left or was removed
  AUTH_TIMEOUT: 4005,
});

export const TERMINAL_CLOSE_CODES = new Set(Object.values(CloseCode));

/** Reasons sent with ServerMsg.CLOSED. */
export const CloseReason = Object.freeze({
  HOST_LEFT: "HOST_LEFT",
  ABANDONED: "ABANDONED",
  EXPIRED: "EXPIRED",
  GAME_OVER: "GAME_OVER",
});

/** Keep-alive strings. The server answers PING with PONG without waking up. */
export const PING = "ping";
export const PONG = "pong";
