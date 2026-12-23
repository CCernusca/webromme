// Shared Rommé rules: card encoding, meld validation and table geometry.
//
// Like protocol.js, this module is used by the browser (to check a move
// before sending it, and for layout and hit-testing) and by the server (to
// enforce the rules). It is pure and dependency-free.

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------
//
// A card is an integer id in [0, decks * 52). The id encodes the card:
//   deck = floor(id / 52)          which physical deck (only for uniqueness)
//   suit = floor((id % 52) / 13)   0..3 -> SUITS
//   rank = id % 13 + 1             1 = ace, 2..10, 11 = jack, 12 = queen, 13 = king
// Ids are unique even when several decks contain the "same" card.

export const SUITS = ["S", "H", "D", "C"]; // spades, hearts, diamonds, clubs
export const SUIT_SYMBOLS = { S: "♠", H: "♥", D: "♦", C: "♣" };
export const RED_SUITS = new Set(["H", "D"]);
export const RANK_LABELS = [null, "A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
export const ACE = 1;
export const KING = 13;
export const RANKS = 13;
export const MIN_MELD_SIZE = 3;
export const MAX_SET_SIZE = 4;

export function cardSuit(id) {
  return SUITS[Math.floor((id % 52) / 13)];
}

export function cardRank(id) {
  return (id % 52) % 13 + 1;
}

export function cardLabel(id) {
  return `${RANK_LABELS[cardRank(id)]}${SUIT_SYMBOLS[cardSuit(id)]}`;
}

export function isValidCardId(id, decks) {
  return Number.isInteger(id) && id >= 0 && id < decks * 52;
}

/** All card ids of the given number of decks, in order. */
export function fullDeck(decks) {
  return Array.from({ length: decks * 52 }, (_, i) => i);
}

// ---------------------------------------------------------------------------
// Melds
// ---------------------------------------------------------------------------
//
// A meld is an ordered list of card ids. Two kinds:
//   set: same rank, all suits different, at most 4 cards; order does not matter
//   run: same suit, consecutive ranks in list order, at most 13 cards; ranks
//        wrap around after the king: A-2-3, Q-K-A and K-A-2 are all runs
//
// A meld is *consistent* if it is a set or a run of any length >= 1, i.e. it
// could still become a valid meld. It is *complete* if it is consistent and
// has at least MIN_MELD_SIZE cards. The table keeps every meld consistent at
// all times; ending a turn requires every meld to be complete.

/** True if the cards form a (possibly incomplete) set. */
export function isSet(cards) {
  if (cards.length === 0 || cards.length > MAX_SET_SIZE) return false;
  const rank = cardRank(cards[0]);
  const suits = new Set();
  for (const id of cards) {
    if (cardRank(id) !== rank || suits.has(cardSuit(id))) return false;
    suits.add(cardSuit(id));
  }
  return true;
}

/** The rank that follows `rank` in a run: 2 after A, ..., K after Q, A after K. */
export function nextRank(rank) {
  return (rank % RANKS) + 1;
}

/**
 * True if the cards form a (possibly incomplete) run in list order.
 *
 * Ranks are cyclic (modulo 13): every card must have the successor rank of
 * the card before it, so K-A-2 is a run. A run has at most 13 cards; a 14th
 * card would repeat the rank of the first one.
 */
export function isRun(cards) {
  if (cards.length === 0 || cards.length > RANKS) return false;
  const suit = cardSuit(cards[0]);
  for (let i = 1; i < cards.length; i++) {
    if (cardSuit(cards[i]) !== suit || cardRank(cards[i]) !== nextRank(cardRank(cards[i - 1]))) return false;
  }
  return true;
}

/** "set", "run", "single" (one card, either kind) or null (inconsistent). */
export function meldKind(cards) {
  if (cards.length === 1) return "single";
  if (isSet(cards)) return "set"; // a 2+ card meld cannot be both
  if (isRun(cards)) return "run";
  return null;
}

export function isConsistent(cards) {
  return meldKind(cards) !== null;
}

export function isComplete(cards) {
  return cards.length >= MIN_MELD_SIZE && isConsistent(cards);
}

/** The cards with `card` inserted at `index` (0 = front). */
export function withCardAt(cards, card, index) {
  const i = Math.max(0, Math.min(cards.length, index));
  return [...cards.slice(0, i), card, ...cards.slice(i)];
}

/** True if inserting `card` at `index` keeps the meld consistent. */
export function canInsert(cards, card, index) {
  return isConsistent(withCardAt(cards, card, index));
}

/**
 * Removes the card at `index`. Removing an inner card of a run splits it
 * into two runs (a run with a gap is no run); otherwise one part remains.
 *
 * @returns {{ left: number[], right: number[] }} right is empty unless split
 */
export function removeCardAt(cards, index) {
  const rest = [...cards.slice(0, index), ...cards.slice(index + 1)];
  if (meldKind(cards) === "run" && index > 0 && index < cards.length - 1) {
    return { left: cards.slice(0, index), right: cards.slice(index + 1) };
  }
  return { left: rest, right: [] };
}

// ---------------------------------------------------------------------------
// Table geometry (logical units, scaled by the client to the screen)
// ---------------------------------------------------------------------------
//
// The server stores meld positions in these units, so every client shows the
// same layout regardless of screen size. A meld is a horizontal row of cards:
// card i of a meld at (x, y) is drawn at x + i * CARD_STEP.

export const TABLE_WIDTH = 1200;
export const TABLE_HEIGHT = 720;
export const CARD_WIDTH = 60;
export const CARD_HEIGHT = 84;
export const CARD_GAP = 4;
export const CARD_STEP = CARD_WIDTH + CARD_GAP;

export function meldWidth(cardCount) {
  return cardCount * CARD_STEP - CARD_GAP;
}

/** Clamps a meld position so the whole meld stays on the table. */
export function clampPosition(x, y, cardCount) {
  const maxX = Math.max(0, TABLE_WIDTH - meldWidth(cardCount));
  const maxY = TABLE_HEIGHT - CARD_HEIGHT;
  return {
    x: Math.round(Math.min(maxX, Math.max(0, Number(x) || 0))),
    y: Math.round(Math.min(maxY, Math.max(0, Number(y) || 0))),
  };
}

/**
 * Insertion index for a drop at logical x-coordinate `px` over a meld at
 * `meldX`: the number of cards whose center lies left of the pointer.
 */
export function insertionIndex(meldX, cardCount, px) {
  // Card i's center is at meldX + i * CARD_STEP + CARD_WIDTH / 2.
  const i = Math.ceil((px - meldX - CARD_WIDTH / 2) / CARD_STEP);
  return Math.max(0, Math.min(cardCount, i));
}
