import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ErrorCode,
  SESSION_CODE_ALPHABET,
  checkSettingsShape,
  checkStartConditions,
  generateSessionCode,
  isValidSessionCode,
  maxHandSize,
  normalizeSessionCode,
  sanitizeName,
} from "../../client/js/protocol.js";
import * as Game from "../src/game.js";

test("generated session codes are valid", () => {
  for (let i = 0; i < 1000; i++) assert.ok(isValidSessionCode(generateSessionCode()));
});

test("session code pattern matches exactly the alphabet", () => {
  for (const ch of SESSION_CODE_ALPHABET) assert.ok(isValidSessionCode(ch.repeat(6)), ch);
  for (const ch of "01ILOilo-_ ") assert.ok(!isValidSessionCode(`${ch}AAAAA`), ch);
  assert.ok(!isValidSessionCode("AAAAA"));
  assert.ok(!isValidSessionCode("AAAAAAA"));
});

test("session code generation rejects biased bytes", () => {
  // Bytes >= 248 must be skipped; 0..30 map onto the alphabet in order.
  const queue = [248, 255, 0, 1, 2, 3, 4, 30, 31];
  const fill = (buf) => {
    for (let i = 0; i < buf.length; i++) buf[i] = queue.length ? queue.shift() : 0;
    return buf;
  };
  assert.equal(generateSessionCode(fill), "23456Z");
});

test("session code generation is roughly uniform", () => {
  const counts = new Map();
  const samples = 20000;
  for (let i = 0; i < samples / 6; i++) for (const ch of generateSessionCode()) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const expected = samples / SESSION_CODE_ALPHABET.length;
  for (const ch of SESSION_CODE_ALPHABET) {
    const c = counts.get(ch) ?? 0;
    assert.ok(Math.abs(c - expected) < expected * 0.25, `${ch}: ${c} vs ${expected}`);
  }
});

test("normalizeSessionCode", () => {
  assert.equal(normalizeSessionCode(" ab c-12 3 "), "ABC123");
});

test("sanitizeName", () => {
  assert.equal(sanitizeName("  Anna   Maria "), "Anna Maria");
  assert.equal(sanitizeName("a\u0000b"), "ab");
  assert.equal(sanitizeName("   "), null);
  assert.equal(sanitizeName("x".repeat(25)), null);
  assert.equal(sanitizeName(42), null);
});

test("settings shape", () => {
  assert.equal(checkSettingsShape({ decks: 2, handSize: 13 }), null);
  assert.equal(checkSettingsShape({ decks: 0, handSize: 13 }), ErrorCode.INVALID_SETTINGS);
  assert.equal(checkSettingsShape({ decks: 5, handSize: 13 }), ErrorCode.INVALID_SETTINGS);
  assert.equal(checkSettingsShape({ decks: 2, handSize: 1.5 }), ErrorCode.INVALID_SETTINGS);
  assert.equal(checkSettingsShape({ decks: "2", handSize: 13 }), ErrorCode.INVALID_SETTINGS);
  assert.equal(checkSettingsShape(null), ErrorCode.INVALID_SETTINGS);
});

test("start conditions", () => {
  assert.equal(checkStartConditions({ decks: 2, handSize: 13 }, 1), ErrorCode.NOT_ENOUGH_PLAYERS);
  assert.equal(checkStartConditions({ decks: 2, handSize: 13 }, 4), null);
  // 1 deck, 4 players x 13 = 52 cards -> empty stack -> does not work out
  assert.equal(checkStartConditions({ decks: 1, handSize: 13 }, 4), ErrorCode.SETTINGS_DO_NOT_WORK_OUT);
  assert.equal(checkStartConditions({ decks: 1, handSize: 12 }, 4), null);
  assert.equal(maxHandSize(1, 4), 12);
  assert.equal(maxHandSize(2, 8), 12);
});

test("game: host starts, turn order follows join order", () => {
  const g = Game.createGame({ playerIds: ["a", "h", "b"], hostId: "h", settings: { decks: 2, handSize: 13 } });
  assert.deepEqual(g.turnOrder, ["h", "a", "b"]);
  assert.equal(Game.currentPlayerId(g), "h");
  assert.deepEqual(Game.publicView(g), { turnOrder: ["h", "a", "b"], currentPlayerId: "h", turn: 1 });
});

test("game: actions check the turn", () => {
  const g = Game.createGame({ playerIds: ["h", "a"], hostId: "h", settings: { decks: 2, handSize: 13 } });
  assert.throws(() => Game.applyAction(g, "a", {}), { code: ErrorCode.NOT_YOUR_TURN });
  assert.throws(() => Game.applyAction(g, "h", {}), { code: ErrorCode.NOT_IMPLEMENTED });
});

test("game: removing players keeps the current player stable", () => {
  const g = { ...Game.createGame({ playerIds: ["a", "b", "c"], hostId: "a", settings: {} }), currentIndex: 1 };
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "a")), "b"); // before current
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "c")), "b"); // after current
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "b")), "c"); // current leaves -> next
  const last = { ...g, currentIndex: 2 };
  assert.equal(Game.currentPlayerId(Game.removePlayer(last, "c")), "a"); // wraps around
  assert.equal(Game.removePlayer(g, "x"), g);
});
