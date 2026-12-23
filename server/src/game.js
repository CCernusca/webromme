// Game module: the Rommé rules, as pure functions over a plain JSON state.
//
// SessionRoom owns players, connections, persistence and broadcasting; this
// module owns the game state. The state is plain JSON so it can be persisted
// to Durable Object storage as-is and unit-tested without any Cloudflare
// runtime. applyAction never mutates its input: it works on a deep copy and
// either returns the new state or throws a GameError.
//
// State:
//   settings     { decks, handSize }
//   turnOrder    player ids, host first
//   currentIndex index of the current player in turnOrder
//   turn         turn number, starting at 1
//   stack        card ids; the top of the stack is the last element
//   hands        { [playerId]: card ids }
//   table        working table: [{ id, x, y, cards: card ids }]
//   nextMeldId   counter for meld ids
//   turnStart    { table, hand } snapshot at the start of the current turn;
//                this is the committed table every other player sees
//   drawn        card id drawn this turn, or null
//   passes       consecutive turns without playing or drawing (empty stack)

import { ErrorCode, GameAction } from "../../client/js/protocol.js";
import {
  CARD_STEP,
  canInsert,
  clampPosition,
  fullDeck,
  isComplete,
  removeCardAt,
  withCardAt,
} from "../../client/js/rules.js";

export class GameError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const fail = (code) => {
  throw new GameError(code);
};

// ---------------------------------------------------------------------------
// Randomness
// ---------------------------------------------------------------------------

/**
 * Uniform random integer in [0, n) from the Web Crypto CSPRNG. Rejection
 * sampling on 32-bit values avoids the modulo bias of `random % n`.
 */
export function cryptoRandomInt(n) {
  const limit = 2 ** 32 - (2 ** 32 % n);
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

/** Fisher–Yates shuffle (in place): every permutation is equally likely. */
export function shuffle(array, randomInt = cryptoRandomInt) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/**
 * Creates the initial game state: shuffles the stack and deals the hands.
 *
 * @param {{ playerIds: string[], hostId: string, settings: {decks, handSize}, randomInt?: (n) => number }} input
 *   playerIds in join order
 */
export function createGame({ playerIds, hostId, settings, randomInt = cryptoRandomInt }) {
  // The host starts; the others follow in join order.
  const turnOrder = [hostId, ...playerIds.filter((id) => id !== hostId)];
  const stack = shuffle(fullDeck(settings.decks), randomInt);
  const hands = Object.fromEntries(turnOrder.map((id) => [id, []]));
  // Deal one card at a time, round-robin, from the top of the stack.
  for (let round = 0; round < settings.handSize; round++) {
    for (const id of turnOrder) hands[id].push(stack.pop());
  }
  const game = {
    settings: { ...settings },
    turnOrder,
    currentIndex: 0,
    turn: 1,
    stack,
    hands,
    table: [],
    nextMeldId: 1,
    turnStart: null,
    drawn: null,
    passes: 0,
  };
  startTurn(game);
  return game;
}

function startTurn(game) {
  const player = currentPlayerId(game);
  game.turnStart = { table: structuredClone(game.table), hand: [...game.hands[player]] };
  game.drawn = null;
}

export function currentPlayerId(game) {
  return game.turnOrder[game.currentIndex];
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/**
 * Hand-card count everybody may see. For the current player this is the
 * count at the start of the turn plus a drawn card: cards they are trying out
 * on the table are not published before the turn ends.
 */
function publicHandCount(game, playerId) {
  if (playerId !== currentPlayerId(game)) return game.hands[playerId].length;
  return game.turnStart.hand.length + (game.drawn === null ? 0 : 1);
}

/** State every player may see: the committed table (as of the start of the turn). */
export function publicView(game) {
  return {
    turnOrder: game.turnOrder,
    currentPlayerId: currentPlayerId(game),
    turn: game.turn,
    table: game.turnStart.table,
    stackCount: game.stack.length,
    handCounts: Object.fromEntries(game.turnOrder.map((id) => [id, publicHandCount(game, id)])),
    drawn: game.drawn !== null,
    passes: game.passes,
  };
}

/**
 * State only the given player may see: their hand, and for the current player
 * the working table with their uncommitted changes.
 */
export function privateView(game, playerId) {
  const view = { hand: game.hands[playerId] ?? [] };
  if (playerId === currentPlayerId(game)) {
    view.table = game.table;
    view.playedCount = playedCount(game);
    view.drawnCard = game.drawn;
  }
  return view;
}

/** Number of hand cards the current player has put on the table this turn. */
function playedCount(game) {
  const hand = game.hands[currentPlayerId(game)];
  return game.turnStart.hand.length + (game.drawn === null ? 0 : 1) - hand.length;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Applies a game action of a player.
 *
 * @returns {{ game: object, gameOver?: { winnerIds: string[] } }}
 * @throws {GameError}
 */
export function applyAction(state, playerId, action) {
  if (playerId !== currentPlayerId(state)) fail(ErrorCode.NOT_YOUR_TURN);
  if (!action || typeof action !== "object") fail(ErrorCode.BAD_ACTION);
  const game = structuredClone(state);

  switch (action.type) {
    case GameAction.PLAY:
      play(game, playerId, action);
      return { game };
    case GameAction.MOVE_CARD:
      moveCard(game, action);
      return { game };
    case GameAction.MOVE_MELD:
      moveMeld(game, action);
      return { game };
    case GameAction.DRAW:
      draw(game, playerId);
      return { game };
    case GameAction.RESTORE:
      restore(game, playerId);
      return { game };
    case GameAction.END_TURN:
      return endTurn(game, playerId);
    default:
      fail(ErrorCode.BAD_ACTION);
  }
}

/** Hand card -> table (into a meld or as a new meld). */
function play(game, playerId, { cardId, meldId, index, x, y }) {
  // A turn is either playing cards or drawing one (see README, game rules).
  if (game.drawn !== null) fail(ErrorCode.ALREADY_DRAWN);
  const hand = game.hands[playerId];
  const handIndex = hand.indexOf(cardId);
  if (handIndex === -1) fail(ErrorCode.CARD_NOT_IN_HAND);
  placeCard(game, cardId, { meldId, index, x, y });
  hand.splice(handIndex, 1);
}

/** Table card -> elsewhere on the table. */
function moveCard(game, { cardId, meldId, index, x, y }) {
  const source = game.table.find((m) => m.cards.includes(cardId));
  if (!source) fail(ErrorCode.CARD_NOT_ON_TABLE);
  if (meldId !== undefined && meldId === source.id) fail(ErrorCode.BAD_ACTION); // no reordering in place
  takeFromMeld(game, source, source.cards.indexOf(cardId));
  placeCard(game, cardId, { meldId, index, x, y });
}

function moveMeld(game, { meldId, x, y }) {
  const meld = game.table.find((m) => m.id === meldId);
  if (!meld) fail(ErrorCode.MELD_NOT_FOUND);
  if (!Number.isFinite(x) || !Number.isFinite(y)) fail(ErrorCode.BAD_ACTION);
  Object.assign(meld, clampPosition(x, y, meld.cards.length));
}

function draw(game, playerId) {
  if (game.drawn !== null) fail(ErrorCode.ALREADY_DRAWN);
  if (playedCount(game) > 0) fail(ErrorCode.ALREADY_PLAYED);
  if (game.stack.length === 0) fail(ErrorCode.STACK_EMPTY);
  const card = game.stack.pop();
  game.hands[playerId].push(card);
  game.drawn = card;
}

/** Resets table and hand to the start of the turn; a drawn card is kept. */
function restore(game, playerId) {
  game.table = structuredClone(game.turnStart.table);
  game.hands[playerId] = [...game.turnStart.hand, ...(game.drawn === null ? [] : [game.drawn])];
}

function endTurn(game, playerId) {
  const played = playedCount(game);
  const pass = played === 0 && game.drawn === null;
  // Passing is only allowed when there is nothing to draw.
  if (pass && game.stack.length > 0) fail(ErrorCode.MUST_PLAY_OR_DRAW);
  if (!game.table.every((m) => isComplete(m.cards))) fail(ErrorCode.TABLE_INVALID);

  if (game.hands[playerId].length === 0) {
    commitTurn(game);
    return { game, gameOver: { winnerIds: [playerId] } };
  }

  game.passes = pass ? game.passes + 1 : 0;
  if (game.passes >= game.turnOrder.length) {
    // The stack is empty and nobody could play for a full round: the game
    // cannot progress. Fewest cards in hand wins (ties: several winners).
    commitTurn(game);
    const fewest = Math.min(...game.turnOrder.map((id) => game.hands[id].length));
    return { game, gameOver: { winnerIds: game.turnOrder.filter((id) => game.hands[id].length === fewest) } };
  }

  game.currentIndex = (game.currentIndex + 1) % game.turnOrder.length;
  game.turn += 1;
  startTurn(game);
  return { game };
}

/** Publishes the working table without starting a new turn (game over). */
function commitTurn(game) {
  game.turnStart = { table: structuredClone(game.table), hand: [...game.hands[currentPlayerId(game)]] };
  game.drawn = null;
}

// ---------------------------------------------------------------------------
// Table helpers
// ---------------------------------------------------------------------------

/**
 * Puts a card on the table: into an existing meld at `index` (must stay
 * consistent), or, without meldId, as a new single-card meld at (x, y).
 */
function placeCard(game, cardId, { meldId, index, x, y }) {
  if (meldId !== undefined) {
    const meld = game.table.find((m) => m.id === meldId);
    if (!meld) fail(ErrorCode.MELD_NOT_FOUND);
    if (!Number.isInteger(index) || index < 0 || index > meld.cards.length) fail(ErrorCode.BAD_ACTION);
    if (!canInsert(meld.cards, cardId, index)) fail(ErrorCode.CARD_DOES_NOT_FIT);
    meld.cards = withCardAt(meld.cards, cardId, index);
    // Inserting at the front grows the meld to the left, so the cards that
    // were already there stay where they are.
    const shiftedX = index === 0 ? meld.x - CARD_STEP : meld.x;
    Object.assign(meld, clampPosition(shiftedX, meld.y, meld.cards.length));
    return;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) fail(ErrorCode.BAD_ACTION);
  game.table.push({ id: `m${game.nextMeldId++}`, ...clampPosition(x, y, 1), cards: [cardId] });
}

/**
 * Takes the card at `index` out of a meld. An inner card of a run splits it;
 * the right part becomes a new meld at its old position. Empty melds vanish.
 */
function takeFromMeld(game, meld, index) {
  const { left, right } = removeCardAt(meld.cards, index);
  const oldX = meld.x;
  meld.cards = left;
  if (index === 0) meld.x = oldX + CARD_STEP; // the remaining cards stay in place
  if (right.length > 0) {
    game.table.push({ id: `m${game.nextMeldId++}`, x: oldX + (index + 1) * CARD_STEP, y: meld.y, cards: right });
  }
  game.table = game.table.filter((m) => m.cards.length > 0);
}

// ---------------------------------------------------------------------------
// Players leaving
// ---------------------------------------------------------------------------

/**
 * Removes a player who left during the game. Their cards are shuffled back
 * into the stack. If it was their turn, their uncommitted table changes are
 * undone first, so the cards they had put on the table go back as well; then
 * the next player's turn starts.
 */
export function removePlayer(state, playerId, randomInt = cryptoRandomInt) {
  const index = state.turnOrder.indexOf(playerId);
  if (index === -1) return state;
  const game = structuredClone(state);
  const wasCurrent = index === game.currentIndex;
  if (wasCurrent) {
    // Same as Restore table: committed table, and the hand from the start of
    // the turn plus a drawn card.
    game.table = structuredClone(game.turnStart.table);
    game.hands[playerId] = [...game.turnStart.hand, ...(game.drawn === null ? [] : [game.drawn])];
  }

  // Shuffle the whole stack, not only the returned cards on top: nobody can
  // know where the returned cards are.
  game.stack = shuffle([...game.stack, ...game.hands[playerId]], randomInt);
  game.turnOrder.splice(index, 1);
  delete game.hands[playerId];
  if (index < game.currentIndex) game.currentIndex -= 1;
  if (game.currentIndex >= game.turnOrder.length) game.currentIndex = 0;
  game.passes = 0;
  if (wasCurrent && game.turnOrder.length > 0) {
    game.turn += 1;
    startTurn(game);
  }
  return game;
}
