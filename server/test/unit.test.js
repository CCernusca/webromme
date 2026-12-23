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

