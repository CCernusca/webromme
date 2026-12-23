import { test } from "node:test";
import assert from "node:assert/strict";
import { ErrorCode, GameAction } from "../../client/js/protocol.js";
import {
  CARD_STEP,
  canInsert,
  cardLabel,
  cardRank,
  cardSuit,
  insertionIndex,
  isComplete,
  isRun,
  isSet,
  meldKind,
  removeCardAt,
} from "../../client/js/rules.js";
import * as Game from "../src/game.js";

// Card helpers: c("7H") -> id in deck 0, c("7H", 1) -> same card in deck 1.
const SUIT = { S: 0, H: 1, D: 2, C: 3 };
const RANK = { A: 1, J: 11, Q: 12, K: 13 };
const c = (label, deck = 0) => {
  const rank = RANK[label.slice(0, -1)] ?? Number(label.slice(0, -1));
  return deck * 52 + SUIT[label.at(-1)] * 13 + rank - 1;
};
const cs = (labels) => labels.split(" ").map((l) => c(l));

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

test("card encoding", () => {
  assert.equal(cardLabel(c("AS")), "A♠");
  assert.equal(cardLabel(c("10H")), "10♥");
  assert.equal(cardLabel(c("KC", 2)), "K♣");
  assert.equal(cardRank(c("QD")), 12);
  assert.equal(cardSuit(c("QD", 1)), "D");
});

test("sets", () => {
  assert.ok(isSet(cs("7H 7S 7D")));
  assert.ok(isSet(cs("7H 7S 7D 7C")));
  assert.ok(!isSet([c("7H"), c("7H", 1), c("7S")]), "same suit twice");
  assert.ok(!isSet(cs("7H 8H 9H")));
  assert.ok(isSet(cs("7H 7S")), "incomplete set is consistent");
});

test("runs", () => {
  assert.ok(isRun(cs("4C 5C 6C 7C")));
  assert.ok(isRun(cs("AH 2H 3H")), "ace low");
  assert.ok(isRun(cs("QH KH AH")), "ace high");
  assert.ok(isRun(cs("KH AH 2H")), "wraps around after the king");
  assert.ok(isRun(cs("JH QH KH AH 2H 3H")), "long wrap-around");
  assert.ok(!isRun(cs("2H AH 3H")), "out of order");
  assert.ok(!isRun(cs("AH KH QH")), "descending is no run");
  assert.ok(!isRun(cs("5C 4C 6C")), "order matters");
  assert.ok(!isRun(cs("4C 5H 6C")), "same suit");
  assert.ok(!isRun(cs("4C 6C 7C")), "gap");
  assert.ok(isRun(cs("5S 6S 7S 8S 9S 10S JS QS KS AS 2S 3S 4S")), "all 13 ranks, wrapping");
  assert.ok(!isRun([...cs("AS 2S 3S 4S 5S 6S 7S 8S 9S 10S JS QS KS"), c("AS", 1)]), "14 cards repeat a rank");
});

test("meld kind, completeness, insertion", () => {
  assert.equal(meldKind(cs("7H")), "single");
  assert.equal(meldKind(cs("7H 7S")), "set");
  assert.equal(meldKind(cs("7H 8H")), "run");
  assert.equal(meldKind([c("7H"), c("7H", 1)]), null);
  assert.ok(!isComplete(cs("7H 7S")));
  assert.ok(isComplete(cs("7H 7S 7C")));
  assert.ok(canInsert(cs("5H 6H"), c("4H"), 0));
  assert.ok(canInsert(cs("5H 6H"), c("7H"), 2));
  assert.ok(!canInsert(cs("5H 6H"), c("7H"), 0));
  assert.ok(canInsert(cs("5H"), c("5S"), 1), "single -> set");
  assert.ok(canInsert(cs("QH KH"), c("AH"), 2), "ace after king");
  assert.ok(canInsert(cs("AH 2H"), c("KH"), 0), "king before ace");
  assert.ok(!canInsert(cs("5H 6H"), c("5S"), 1));
});

test("removing cards splits runs", () => {
  assert.deepEqual(removeCardAt(cs("3H 4H 5H 6H 7H"), 2), { left: cs("3H 4H"), right: cs("6H 7H") });
  assert.deepEqual(removeCardAt(cs("3H 4H 5H"), 0), { left: cs("4H 5H"), right: [] });
  assert.deepEqual(removeCardAt(cs("7H 7S 7D"), 1), { left: cs("7H 7D"), right: [] });
});

test("insertion index from pointer position", () => {
  // Meld at x = 100 with 3 cards: card centers at 130, 194, 258.
  assert.equal(insertionIndex(100, 3, 90), 0);
  assert.equal(insertionIndex(100, 3, 131), 1);
  assert.equal(insertionIndex(100, 3, 200), 2);
  assert.equal(insertionIndex(100, 3, 400), 3);
});

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------

test("shuffle is a permutation and uses the random source", () => {
  const out = Game.shuffle([1, 2, 3, 4, 5], (n) => n - 1); // j = i: identity
  assert.deepEqual(out, [1, 2, 3, 4, 5]);
  const s = Game.shuffle([...Array(104).keys()]);
  assert.deepEqual([...s].sort((a, b) => a - b), [...Array(104).keys()]);
  for (let i = 0; i < 1000; i++) {
    const r = Game.cryptoRandomInt(7);
    assert.ok(r >= 0 && r < 7);
  }
});

test("createGame deals hands and starts with the host", () => {
  const g = Game.createGame({ playerIds: ["a", "h", "b"], hostId: "h", settings: { decks: 2, handSize: 13 } });
  assert.deepEqual(g.turnOrder, ["h", "a", "b"]);
  assert.equal(Game.currentPlayerId(g), "h");
  for (const id of g.turnOrder) assert.equal(g.hands[id].length, 13);
  assert.equal(g.stack.length, 104 - 39);
  const all = [...g.stack, ...Object.values(g.hands).flat()].sort((x, y) => x - y);
  assert.deepEqual(all, [...Array(104).keys()], "every card exactly once");
  const pub = Game.publicView(g);
  assert.equal(pub.stackCount, 65);
  assert.deepEqual(pub.handCounts, { h: 13, a: 13, b: 13 });
  assert.ok(!JSON.stringify(pub).includes("hands"));
  assert.deepEqual(Game.privateView(g, "a"), { hand: g.hands.a });
});

/** A hand-crafted two-player game: host "h" to move. */
function fixture({ h, a, stack = cs("2C 3C 4C"), table = [] }) {
  const game = {
    settings: { decks: 1, handSize: 3 },
    turnOrder: ["h", "a"],
    currentIndex: 0,
    turn: 1,
    stack,
    hands: { h: cs(h), a: cs(a) },
    table,
    nextMeldId: 100,
    turnStart: null,
    drawn: null,
    passes: 0,
  };
  game.turnStart = { table: structuredClone(table), hand: [...game.hands.h] };
  return game;
}
const act = (game, player, action) => Game.applyAction(game, player, action).game;
const err = (game, player, action, code) =>
  assert.throws(() => Game.applyAction(game, player, action), { code });

test("turn checks and immutability", () => {
  const g = fixture({ h: "7H 7S 7D", a: "2H 3H 4H" });
  const before = structuredClone(g);
  err(g, "a", { type: GameAction.DRAW }, ErrorCode.NOT_YOUR_TURN);
  err(g, "h", { type: "nope" }, ErrorCode.BAD_ACTION);
  act(g, "h", { type: GameAction.PLAY, cardId: c("7H"), x: 10, y: 10 });
  assert.deepEqual(g, before, "applyAction must not mutate its input");
});

test("play a set, win the game", () => {
  let g = fixture({ h: "7H 7S 7D", a: "2H 3H 4H" });
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("7H"), x: 100, y: 100 });
  const meldId = g.table[0].id;
  err(g, "h", { type: GameAction.PLAY, cardId: c("2H"), meldId, index: 1 }, ErrorCode.CARD_NOT_IN_HAND);
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("7S"), meldId, index: 1 });
  err(g, "h", { type: GameAction.END_TURN }, ErrorCode.TABLE_INVALID);
  err(g, "h", { type: GameAction.DRAW }, ErrorCode.ALREADY_PLAYED);
  // Others still see the committed (empty) table and 3 cards.
  assert.deepEqual(Game.publicView(g).table, []);
  assert.equal(Game.publicView(g).handCounts.h, 3);
  assert.equal(Game.privateView(g, "h").playedCount, 2);
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("7D"), meldId, index: 0 });
  assert.equal(g.table[0].x, 100 - CARD_STEP, "growing to the left keeps cards in place");
  const res = Game.applyAction(g, "h", { type: GameAction.END_TURN });
  assert.deepEqual(res.gameOver, { winnerIds: ["h"] });
  assert.equal(Game.publicView(res.game).table.length, 1, "final table is published");
});

test("card does not fit", () => {
  let g = fixture({ h: "7H 8S 9D", a: "2H 3H 4H" });
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("7H"), x: 0, y: 0 });
  err(g, "h", { type: GameAction.PLAY, cardId: c("8S"), meldId: g.table[0].id, index: 1 }, ErrorCode.CARD_DOES_NOT_FIT);
  err(g, "h", { type: GameAction.PLAY, cardId: c("9D"), meldId: "m999", index: 0 }, ErrorCode.MELD_NOT_FOUND);
});

test("draw: once, not after playing, no play afterwards; end turn advances", () => {
  let g = fixture({ h: "7H 8S 9D", a: "2H 3H 4H" });
  err(g, "h", { type: GameAction.END_TURN }, ErrorCode.MUST_PLAY_OR_DRAW);
  g = act(g, "h", { type: GameAction.DRAW });
  assert.equal(g.hands.h.length, 4);
  assert.equal(Game.publicView(g).handCounts.h, 4);
  assert.equal(Game.publicView(g).stackCount, 2);
  err(g, "h", { type: GameAction.DRAW }, ErrorCode.ALREADY_DRAWN);
  err(g, "h", { type: GameAction.PLAY, cardId: c("7H"), x: 0, y: 0 }, ErrorCode.ALREADY_DRAWN);
  g = act(g, "h", { type: GameAction.END_TURN });
  assert.equal(Game.currentPlayerId(g), "a");
  assert.equal(g.turn, 2);
  assert.equal(g.drawn, null);
});

test("restore resets table and hand but keeps the drawn card", () => {
  const table = [{ id: "m1", x: 0, y: 0, cards: cs("5H 6H 7H") }];
  let g = fixture({ h: "8H 9S", a: "2H", table });
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("8H"), meldId: "m1", index: 3 });
  g = act(g, "h", { type: GameAction.MOVE_MELD, meldId: "m1", x: 500, y: 300 });
  g = act(g, "h", { type: GameAction.RESTORE });
  assert.deepEqual(g.table, table);
  assert.deepEqual(g.hands.h, cs("8H 9S"));
  g = act(g, "h", { type: GameAction.DRAW });
  const drawn = g.drawn;
  g = act(g, "h", { type: GameAction.MOVE_MELD, meldId: "m1", x: 500, y: 300 });
  g = act(g, "h", { type: GameAction.RESTORE });
  assert.deepEqual(g.hands.h, [...cs("8H 9S"), drawn]);
  assert.equal(g.drawn, drawn);
});

test("moving table cards: take out of a run (split) and reuse", () => {
  const table = [{ id: "m1", x: 0, y: 0, cards: cs("3H 4H 5H 6H 7H") }];
  let g = fixture({ h: "5S 5D", a: "2H", table });
  // Take 5H out of the middle: the run splits into 3H 4H and 6H 7H.
  g = act(g, "h", { type: GameAction.MOVE_CARD, cardId: c("5H"), x: 0, y: 300 });
  assert.equal(g.table.length, 3);
  const right = g.table.find((m) => m.cards[0] === c("6H"));
  assert.equal(right.x, 3 * CARD_STEP, "right part stays in place");
  // Only table cards moved, nothing played from the hand yet.
  err(g, "h", { type: GameAction.END_TURN }, ErrorCode.MUST_PLAY_OR_DRAW);
  // Build a set with the 5H instead.
  const five = g.table.find((m) => m.cards[0] === c("5H"));
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("5S"), meldId: five.id, index: 1 });
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("5D"), meldId: five.id, index: 2 });
  err(g, "h", { type: GameAction.END_TURN }, ErrorCode.TABLE_INVALID); // 3H 4H and 6H 7H too short
  err(g, "h", { type: GameAction.MOVE_CARD, cardId: c("5S"), meldId: five.id, index: 0 }, ErrorCode.BAD_ACTION);
  err(g, "h", { type: GameAction.MOVE_CARD, cardId: c("KH"), x: 0, y: 0 }, ErrorCode.CARD_NOT_ON_TABLE);
});

test("empty stack: pass, and a full round of passes ends the game", () => {
  let g = fixture({ h: "7H 8S", a: "2H", stack: [] });
  err(g, "h", { type: GameAction.DRAW }, ErrorCode.STACK_EMPTY);
  g = act(g, "h", { type: GameAction.END_TURN }); // pass
  assert.equal(g.passes, 1);
  const res = Game.applyAction(g, "a", { type: GameAction.END_TURN });
  assert.deepEqual(res.gameOver, { winnerIds: ["a"] }, "fewest cards wins");
});

test("positions are clamped to the table", () => {
  let g = fixture({ h: "7H 8S", a: "2H" });
  g = act(g, "h", { type: GameAction.PLAY, cardId: c("7H"), x: -50, y: 99999 });
  assert.equal(g.table[0].x, 0);
  assert.equal(g.table[0].y, 720 - 84);
  err(g, "h", { type: GameAction.PLAY, cardId: c("8S"), x: "a", y: 0 }, ErrorCode.BAD_ACTION);
});

const allCards = (g) =>
  [...g.stack, ...Object.values(g.hands).flat(), ...g.table.flatMap((m) => m.cards)].sort((x, y) => x - y);
const DECK = [...Array(52).keys()];

test("removePlayer: current player leaves -> table undone, all their cards back into the stack", () => {
  const g0 = Game.createGame({ playerIds: ["a", "b", "c"], hostId: "a", settings: { decks: 1, handSize: 5 } });
  const handA = [...g0.hands.a];
  const g1 = Game.applyAction(g0, "a", { type: GameAction.PLAY, cardId: handA[0], x: 0, y: 0 }).game;
  const g2 = Game.removePlayer(g1, "a");
  assert.deepEqual(g2.table, []);
  assert.equal(Game.currentPlayerId(g2), "b");
  assert.equal(g2.hands.a, undefined);
  assert.deepEqual(g2.turnStart.hand, g2.hands.b);
  assert.equal(g2.stack.length, 52 - 15 + 5);
  for (const card of handA) assert.ok(g2.stack.includes(card), "card returned to the stack");
  assert.deepEqual(allCards(g2), DECK, "no card lost or duplicated");
});

test("removePlayer: drawn card of the leaving current player goes back too", () => {
  const g0 = Game.createGame({ playerIds: ["a", "b", "c"], hostId: "a", settings: { decks: 1, handSize: 5 } });
  const g1 = Game.applyAction(g0, "a", { type: GameAction.DRAW }).game;
  const g2 = Game.removePlayer(g1, "a");
  assert.ok(g2.stack.includes(g1.drawn));
  assert.deepEqual(allCards(g2), DECK);
});

test("removePlayer: another player leaves -> their hand goes back, current turn untouched", () => {
  const g0 = Game.createGame({ playerIds: ["a", "b", "c"], hostId: "a", settings: { decks: 1, handSize: 5 } });
  const g1 = Game.applyAction(g0, "a", { type: GameAction.PLAY, cardId: g0.hands.a[0], x: 0, y: 0 }).game;
  const g2 = Game.removePlayer(g1, "c");
  assert.equal(g2.table.length, 1, "working table of the current player is kept");
  assert.deepEqual(g2.turnStart, g1.turnStart);
  assert.equal(g2.stack.length, g1.stack.length + 5);
  assert.deepEqual(allCards(g2), DECK);
});

test("removePlayer keeps the current player stable", () => {
  const g = { ...Game.createGame({ playerIds: ["a", "b", "c"], hostId: "a", settings: { decks: 1, handSize: 1 } }), currentIndex: 1 };
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "a")), "b");
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "c")), "b");
  assert.equal(Game.currentPlayerId(Game.removePlayer(g, "b")), "c");
  assert.equal(Game.currentPlayerId(Game.removePlayer({ ...g, currentIndex: 2 }, "c")), "a");
  assert.equal(Game.removePlayer(g, "x"), g);
});
