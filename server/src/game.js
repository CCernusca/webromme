// Game module: the seam between session handling (SessionRoom) and the actual
// Rommé rules. SessionRoom owns players, connections, persistence and
// broadcasting; this module owns the game state and is a set of pure functions
// over a plain JSON object, so the state can be persisted to Durable Object
// storage as-is and unit-tested without any Cloudflare runtime.
//
// Only turn order is implemented so far. Shuffling, dealing, melds and move
// validation are added here later without changing the session layer.

import { ErrorCode } from "../../client/js/protocol.js";

export class GameError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/**
 * Creates the initial game state.
 *
 * @param {{ playerIds: string[], hostId: string, settings: {decks: number, handSize: number} }} input
 *   playerIds in join order
 */
export function createGame({ playerIds, hostId, settings }) {
  // The host starts; the others follow in join order.
  const turnOrder = [hostId, ...playerIds.filter((id) => id !== hostId)];
  return {
    settings: { ...settings },
    turnOrder,
    currentIndex: 0,
    turn: 1,
    // TODO(game mechanics): stack, hands, table, per-turn snapshot.
  };
}

export function currentPlayerId(game) {
  return game.turnOrder[game.currentIndex];
}

/** State every player may see. */
export function publicView(game) {
  return {
    turnOrder: game.turnOrder,
    currentPlayerId: currentPlayerId(game),
    turn: game.turn,
    // TODO(game mechanics): table melds, stack size, hand sizes per player.
  };
}

/** State only the given player may see (their hand). */
export function privateView(_game, _playerId) {
  // TODO(game mechanics): the player's hand.
  return {};
}

/**
 * Applies a game action sent by a player.
 * Must either return the new state or throw a GameError; it must not mutate
 * the given state, so SessionRoom can discard rejected actions safely.
 *
 * @returns {{ game: object, gameOver?: { winnerId: string } }}
 */
export function applyAction(game, playerId, _action) {
  if (playerId !== currentPlayerId(game)) throw new GameError(ErrorCode.NOT_YOUR_TURN);
  // TODO(game mechanics): dispatch on action.type (play, move, draw, restore, endTurn).
  throw new GameError(ErrorCode.NOT_IMPLEMENTED);
}

/**
 * Removes a player who left during the game from the turn order.
 * Keeps the current player stable unless it is the one leaving.
 */
export function removePlayer(game, playerId) {
  const index = game.turnOrder.indexOf(playerId);
  if (index === -1) return game;
  const turnOrder = game.turnOrder.filter((id) => id !== playerId);
  let currentIndex = game.currentIndex;
  if (index < currentIndex) currentIndex -= 1;
  if (currentIndex >= turnOrder.length) currentIndex = 0;
  return { ...game, turnOrder, currentIndex };
}
