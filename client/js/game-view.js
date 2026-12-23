// Game view: renders the table, the hand and the controls, and turns pointer
// input (drag and drop) into game actions.
//
// Rendering is a pure function of the latest server state. A drag only
// moves a "ghost" copy of the card or meld; the real change happens when the
// server's next snapshot arrives, so the view always matches the server.

import { ClientMsg, ErrorText, GameAction } from "./protocol.js";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  CARD_STEP,
  RED_SUITS,
  TABLE_HEIGHT,
  TABLE_WIDTH,
  canInsert,
  cardLabel,
  cardRank,
  cardSuit,
  insertionIndex,
  isComplete,
  meldWidth,
  RANK_LABELS,
  SUIT_SYMBOLS,
  SUITS,
} from "./rules.js";

const DRAG_THRESHOLD_PX = 5;
const DOUBLE_PRESS_MS = 400;
const GHOST_TIMEOUT_MS = 3000;
const SORT_KEY = "webromme.sort";
/** Vertical space for header, controls and hand next to the table. */
const RESERVED_HEIGHT_PX = 330;
/** Extra drop area around melds, in logical units. */
const HIT_MARGIN_X = CARD_STEP;
const HIT_MARGIN_Y = CARD_HEIGHT / 4;

const $ = (id) => document.getElementById(id);

/**
 * @param {{ send: (type: string, payload?: object) => boolean, notify: (text: string) => void }} deps
 */
export function createGameView({ send, notify }) {
  const tableWrap = $("table-wrap");
  const tableEl = $("table");
  const handEl = $("hand");

  let model = null; // { session, game, you }
  let scale = 1;
  let drag = null; // active or pending drag
  let lastPress = { cardId: null, time: 0 };
  let ghost = null; // ghost left in place until the server answers
  let ghostTimer = null;
  let renderPending = false;
  let gameOver = false;
  let sortMode = localStorage.getItem(SORT_KEY) === "rank" ? "rank" : "suit";

  tableEl.style.width = `${TABLE_WIDTH}px`;
  tableEl.style.height = `${TABLE_HEIGHT}px`;

  // -------------------------------------------------------------------------
  // Derived state
  // -------------------------------------------------------------------------

  const isMyTurn = () => !gameOver && model?.session.game.currentPlayerId === model?.you;
  /** The current player sees their working table, everybody else the committed one. */
  const table = () => (isMyTurn() && model.game?.table) || model.session.game.table;
  const hand = () => model.game?.hand ?? [];
  const meldById = (id) => table().find((m) => m.id === id);

  function sortedHand() {
    const suitIndex = (id) => SUITS.indexOf(cardSuit(id));
    const cmp =
      sortMode === "suit"
        ? (a, b) => suitIndex(a) - suitIndex(b) || cardRank(a) - cardRank(b) || a - b
        : (a, b) => cardRank(a) - cardRank(b) || suitIndex(a) - suitIndex(b) || a - b;
    return [...hand()].sort(cmp);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function render(next) {
    if (next) model = next;
    if (!model) return;
    // Never rebuild the DOM under an active drag; render when it ends.
    if (drag?.started) {
      renderPending = true;
      return;
    }
    clearGhost();
    const s = model.session;
    const g = s.game;
    const byId = new Map(s.players.map((p) => [p.id, p]));
    const mine = isMyTurn();

    // Players in turn order with hand sizes.
    $("game-players").replaceChildren(
      ...g.turnOrder.map((id) => {
        const p = byId.get(id);
        const li = document.createElement("li");
        li.classList.toggle("current", id === g.currentPlayerId);
        li.classList.toggle("connected", Boolean(p?.connected));
        li.append(document.createTextNode(p?.name ?? "?"));
        const count = document.createElement("span");
        count.className = "tag";
        count.textContent = `${g.handCounts[id]} ${g.handCounts[id] === 1 ? "card" : "cards"}`;
        li.append(count);
        if (id === model.you) li.append(tag("you"));
        return li;
      }),
    );

    // Controls.
    const played = model.game?.playedCount ?? 0;
    $("stack-count").textContent = g.stackCount;
    $("stack-button").disabled = !mine || g.drawn || played > 0 || g.stackCount === 0;
    $("restore-button").disabled = !mine;
    $("end-turn-button").disabled = !mine;
    $("game-turn").textContent = g.turn;
    $("sort-button").textContent = `Sort: ${sortMode}`;

    let status;
    if (gameOver) status = "";
    else if (!mine) status = `Waiting for ${byId.get(g.currentPlayerId)?.name ?? "?"}…`;
    else if (g.drawn) status = "You drew a card. You can still rearrange the table, then end your turn.";
    else if (g.stackCount === 0 && played === 0)
      status = "Your turn. The stack is empty: play cards, or end your turn to pass.";
    else if (played > 0) status = `Your turn. ${played} ${played === 1 ? "card" : "cards"} played – end your turn when the table is valid.`;
    else status = "Your turn: play cards from your hand onto the table, or draw a card from the stack.";
    $("game-status").textContent = status;

    renderTable(mine);
    renderHand(mine);
    updateScale();
  }

  function renderTable(mine) {
    tableEl.classList.toggle("active", mine);
    tableEl.replaceChildren(
      ...table().map((meld) => {
        const el = document.createElement("div");
        el.className = "meld";
        el.dataset.meld = meld.id;
        el.style.left = `${meld.x}px`;
        el.style.top = `${meld.y}px`;
        el.style.width = `${meldWidth(meld.cards.length)}px`;
        // Incomplete melds can only exist on the current player's working table.
        el.classList.toggle("incomplete", !isComplete(meld.cards));
        meld.cards.forEach((id, i) => {
          const card = cardElement(id, mine);
          card.style.left = `${i * CARD_STEP}px`;
          card.dataset.from = "table";
          el.append(card);
        });
        return el;
      }),
    );
  }

  function renderHand(mine) {
    handEl.replaceChildren(
      ...sortedHand().map((id) => {
        const card = cardElement(id, mine && !model.session.game.drawn);
        card.dataset.from = "hand";
        if (id === model.game?.drawnCard) card.classList.add("new");
        return card;
      }),
    );
  }

  function cardElement(id, draggable) {
    const el = document.createElement("div");
    el.className = "playing-card";
    el.dataset.card = String(id);
    el.classList.toggle("red", RED_SUITS.has(cardSuit(id)));
    el.classList.toggle("draggable", draggable);
    el.setAttribute("aria-label", cardLabel(id));
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = RANK_LABELS[cardRank(id)];
    const suit = document.createElement("span");
    suit.className = "suit";
    suit.textContent = SUIT_SYMBOLS[cardSuit(id)];
    el.append(rank, suit);
    return el;
  }

  function tag(text) {
    const span = document.createElement("span");
    span.className = "tag";
    span.textContent = text;
    return span;
  }

  /**
   * The table has a fixed logical size and is scaled to fit the available
   * width and the viewport height, leaving room for controls and the hand.
   * The felt is sized to the scaled table, so every visible spot is a valid
   * drop position.
   */
  function updateScale() {
    const width = tableWrap.parentElement.clientWidth;
    const byHeight = Math.max(0.35, (window.innerHeight - RESERVED_HEIGHT_PX) / TABLE_HEIGHT);
    scale = Math.min(1, width / TABLE_WIDTH, byHeight) || 1;
    tableEl.style.transform = `scale(${scale})`;
    tableWrap.style.width = `${TABLE_WIDTH * scale + 4}px`; // + border
    tableWrap.style.height = `${TABLE_HEIGHT * scale + 4}px`;
  }

  // -------------------------------------------------------------------------
  // Drag and drop (Pointer Events: mouse, pen and touch)
  // -------------------------------------------------------------------------
  //
  // Hand card                      -> drag the card
  // Table card, single-card meld   -> drag the card (a loose card)
  // Table card, meld, single press -> drag the whole meld
  // Table card, meld, double press -> take the card out of the meld and drag it
  //
  // A drag starts only after the pointer moved DRAG_THRESHOLD_PX, so a press
  // without movement is a click (and can be the first half of a double press).

  function onPointerDown(e) {
    if (e.button !== 0 || !isMyTurn() || drag) return;
    const cardEl = e.target.closest(".playing-card.draggable");
    if (!cardEl) return;
    const cardId = Number(cardEl.dataset.card);
    const now = performance.now();
    const double = lastPress.cardId === cardId && now - lastPress.time < DOUBLE_PRESS_MS;
    lastPress = { cardId, time: now };

    let mode = "card";
    let meldId = null;
    let el = cardEl;
    if (cardEl.dataset.from === "table") {
      const meldEl = cardEl.closest(".meld");
      meldId = meldEl.dataset.meld;
      if (meldById(meldId).cards.length > 1 && !double) {
        mode = "meld";
        el = meldEl;
      }
    }
    drag = {
      mode,
      from: cardEl.dataset.from,
      cardId,
      meldId,
      el,
      startX: e.clientX,
      startY: e.clientY,
      pointerId: e.pointerId,
      started: false,
    };
    e.preventDefault();
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
      startDrag();
    }
    moveGhost(e.clientX, e.clientY);
    highlightTarget(e.clientX, e.clientY);
  }

  function startDrag() {
    const rect = drag.el.getBoundingClientRect();
    // The ghost is always drawn at table scale, so it looks exactly like the
    // card or meld will look after the drop. The grab offset is kept in
    // logical units: table elements are scaled by `scale`, hand cards are
    // drawn at their logical size (CARD_WIDTH CSS pixels).
    const k = drag.from === "table" ? 1 / scale : CARD_WIDTH / rect.width;
    drag.offsetX = (drag.startX - rect.left) * k;
    drag.offsetY = (drag.startY - rect.top) * k;
    const g = drag.el.cloneNode(true);
    g.classList.add("ghost");
    g.classList.remove("drop-ok", "drop-bad");
    document.body.append(g);
    drag.ghost = g;
    drag.started = true;
    drag.el.style.visibility = "hidden";
  }

  function moveGhost(cx, cy) {
    drag.ghost.style.transform =
      `translate(${cx - drag.offsetX * scale}px, ${cy - drag.offsetY * scale}px) scale(${scale})`;
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    if (!d.started) return; // a click
    clearHighlight();
    renderPending = false;
    const action = dropAction(d, e.clientX, e.clientY);
    if (action && send(ClientMsg.ACTION, { action })) {
      // Keep the ghost where it was dropped until the server's answer (a new
      // snapshot or an error) re-renders the view.
      keepGhost(d.ghost);
    } else {
      d.ghost.remove();
      render(); // back to the original position
    }
  }

  function onPointerCancel(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.ghost?.remove();
    drag = null;
    clearHighlight();
    render();
  }

  /** Converts a drop into a game action, or null to put the card back. */
  function dropAction(d, cx, cy) {
    const rect = tableEl.getBoundingClientRect();
    // Released outside the game table: back to the original position.
    if (cx < rect.left || cx > rect.right || cy < rect.top || cy > rect.bottom) return null;
    const lx = (cx - rect.left) / scale;
    const ly = (cy - rect.top) / scale;
    // Top-left corner of the dropped element in logical units.
    const pos = { x: lx - d.offsetX, y: ly - d.offsetY };

    if (d.mode === "meld") return { type: GameAction.MOVE_MELD, meldId: d.meldId, ...pos };

    const target = meldAt(lx, ly, d.from === "table" ? d.meldId : null);
    const type = d.from === "hand" ? GameAction.PLAY : GameAction.MOVE_CARD;
    if (target) {
      const index = insertionIndex(target.x, target.cards.length, lx);
      if (!canInsert(target.cards, d.cardId, index)) {
        notify(ErrorText.CARD_DOES_NOT_FIT);
        return null;
      }
      return { type, cardId: d.cardId, meldId: target.id, index };
    }
    // Empty spot. A loose card on the table keeps its meld and just moves.
    if (d.from === "table" && meldById(d.meldId).cards.length === 1) {
      return { type: GameAction.MOVE_MELD, meldId: d.meldId, ...pos };
    }
    return { type, cardId: d.cardId, ...pos };
  }

  /**
   * The meld under a logical point. The hit area extends one card width to
   * the left and right (dropping a card next to a meld's end appends it) and
   * a quarter card height up and down.
   */
  function meldAt(lx, ly, excludeId) {
    return (
      [...table()]
        .reverse() // topmost (last drawn) first
        .find(
          (m) =>
            m.id !== excludeId &&
            lx >= m.x - HIT_MARGIN_X &&
            lx <= m.x + meldWidth(m.cards.length) + HIT_MARGIN_X &&
            ly >= m.y - HIT_MARGIN_Y &&
            ly <= m.y + CARD_HEIGHT + HIT_MARGIN_Y,
        ) ?? null
    );
  }

  function highlightTarget(cx, cy) {
    clearHighlight();
    if (drag.mode !== "card") return;
    const rect = tableEl.getBoundingClientRect();
    const target = meldAt((cx - rect.left) / scale, (cy - rect.top) / scale, drag.from === "table" ? drag.meldId : null);
    if (!target) return;
    const index = insertionIndex(target.x, target.cards.length, (cx - rect.left) / scale);
    const el = tableEl.querySelector(`[data-meld="${target.id}"]`);
    el?.classList.add(canInsert(target.cards, drag.cardId, index) ? "drop-ok" : "drop-bad");
  }

  function clearHighlight() {
    tableEl.querySelectorAll(".drop-ok, .drop-bad").forEach((el) => el.classList.remove("drop-ok", "drop-bad"));
  }

  function keepGhost(g) {
    clearGhost();
    ghost = g;
    ghostTimer = setTimeout(() => render(), GHOST_TIMEOUT_MS);
  }

  function clearGhost() {
    clearTimeout(ghostTimer);
    ghost?.remove();
    ghost = null;
  }

  // -------------------------------------------------------------------------
  // Buttons
  // -------------------------------------------------------------------------

  const action = (type) => () => {
    notify("");
    send(ClientMsg.ACTION, { action: { type } });
  };
  $("stack-button").addEventListener("click", action(GameAction.DRAW));
  $("restore-button").addEventListener("click", action(GameAction.RESTORE));
  $("end-turn-button").addEventListener("click", action(GameAction.END_TURN));
  $("sort-button").addEventListener("click", () => {
    sortMode = sortMode === "suit" ? "rank" : "suit";
    localStorage.setItem(SORT_KEY, sortMode);
    render();
  });

  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerup", onPointerUp);
  document.addEventListener("pointercancel", onPointerCancel);
  window.addEventListener("resize", () => model && updateScale());

  return {
    render,
    /** The server rejected something: drop the ghost and show the real state. */
    reject() {
      render();
    },
    showGameOver(text) {
      gameOver = true;
      render();
      $("game-over-text").textContent = text;
      $("game-over").hidden = false;
    },
    reset() {
      model = null;
      gameOver = false;
      drag = null;
      clearGhost();
      $("game-over").hidden = true;
    },
  };
}
