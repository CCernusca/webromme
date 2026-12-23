// UI controller: screens, user input, and rendering of the synchronized state.
//
// The UI never changes shared state itself. It sends requests to the server
// and re-renders whenever the server broadcasts a new snapshot, so every
// client always shows the same, server-confirmed state.

import { hostSession, joinSession, SessionConnection, ApiError } from "./net.js";
import { createGameView } from "./game-view.js";
import {
  ClientMsg,
  Phase,
  ErrorText,
  CloseReason,
  CloseCode,
  MAX_DECKS,
  MIN_DECKS,
  MIN_HAND_SIZE,
  checkStartConditions,
  isValidSessionCode,
  maxHandSize,
  normalizeSessionCode,
  sanitizeName,
} from "./protocol.js";

const SEAT_KEY = "webromme.seat"; // sessionStorage: { code, playerId, token }
const NAME_KEY = "webromme.name"; // localStorage: last used name

const $ = (id) => document.getElementById(id);

const gameView = createGameView({
  send: (type, payload) => state.connection?.send(type, payload) ?? false,
  notify: (text) => notify(text),
});

const state = {
  connection: null,
  you: null,
  session: null,
  game: null,
};

// ---------------------------------------------------------------------------
// Screens and notices
// ---------------------------------------------------------------------------

function showScreen(name) {
  for (const el of document.querySelectorAll("[data-screen]")) el.hidden = el.dataset.screen !== name;
  document.querySelector("main").classList.toggle("wide", name === "game");
}

const NOTICE_MS = 6000;
let noticeTimer = null;

function notify(text) {
  const el = $("notice");
  el.textContent = text;
  el.hidden = !text;
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => (el.hidden = true), NOTICE_MS);
}

function errorText(code) {
  if (code === "NETWORK") return "Could not reach the server.";
  return ErrorText[code] ?? `Error: ${code}`;
}

const CLOSED_TEXT = {
  [CloseReason.HOST_LEFT]: "The host left; the session was closed.",
  [CloseReason.ABANDONED]: "The session was closed.",
  [CloseReason.EXPIRED]: "The session expired.",
  [CloseReason.GAME_OVER]: "The game is over.",
};

// ---------------------------------------------------------------------------
// Session handling
// ---------------------------------------------------------------------------

function readName() {
  const name = sanitizeName($("name-input").value);
  if (!name) {
    notify(errorText("INVALID_NAME"));
    $("name-input").focus();
    return null;
  }
  localStorage.setItem(NAME_KEY, name);
  return name;
}

function enterSession(seat) {
  sessionStorage.setItem(SEAT_KEY, JSON.stringify(seat));
  notify("");
  connect(seat);
}

function connect(seat) {
  const conn = new SessionConnection(seat);
  state.connection = conn;

  conn.addEventListener("status", (e) => renderStatus(e.detail.status));
  conn.addEventListener("welcome", (e) => {
    state.you = e.detail.you;
    state.session = e.detail.session;
    render();
  });
  conn.addEventListener("session", (e) => {
    state.session = e.detail.session;
    render();
  });
  conn.addEventListener("game", (e) => {
    state.game = e.detail.game;
    render();
  });
  conn.addEventListener("error", (e) => {
    notify(e.detail.message ?? errorText(e.detail.code));
    gameView.reject();
  });
  conn.addEventListener("closed", (e) => {
    const d = e.detail;
    if (d.reason === CloseReason.GAME_OVER && state.session) {
      // Stay on the final table and announce the winner; the session is
      // already gone on the server.
      state.connection?.stop();
      sessionStorage.removeItem(SEAT_KEY);
      renderStatus(null);
      gameView.showGameOver(winnerText(d.winnerIds ?? []));
      return;
    }
    let text = CLOSED_TEXT[d.reason] ?? ErrorText[d.reason] ?? "";
    if (d.code === CloseCode.INVALID_TOKEN) text = errorText("INVALID_TOKEN");
    if (d.code === CloseCode.REPLACED) text = "You opened this session in another tab.";
    resetToMain(text);
  });
  conn.connect();
}

function winnerText(winnerIds) {
  const names = winnerIds.map((id) => state.session.players.find((p) => p.id === id)?.name ?? "?");
  const you = winnerIds.includes(state.you);
  if (names.length === 1) return you ? "You won the game!" : `${names[0]} won the game!`;
  return `The stack ran out and nobody could play. Fewest cards: ${names.join(", ")} – a shared win.`;
}

function leave() {
  state.connection?.send(ClientMsg.LEAVE);
  resetToMain("");
}

function resetToMain(text) {
  state.connection?.stop();
  state.connection = null;
  state.you = state.session = state.game = null;
  gameView.reset();
  sessionStorage.removeItem(SEAT_KEY);
  renderStatus(null);
  showScreen("main");
  notify(text);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderStatus(status) {
  const el = $("connection-status");
  const labels = { connecting: "Connecting…", open: "Connected", reconnecting: "Reconnecting…", closed: "Disconnected" };
  el.hidden = !status;
  el.dataset.status = status ?? "";
  el.textContent = labels[status] ?? "";
}

function render() {
  const s = state.session;
  if (!s) return;
  if (s.phase === Phase.LOBBY) renderLobby(s);
  else renderGame(s);
}

function renderPlayers(list, s, currentId) {
  list.replaceChildren(
    ...s.players.map((p) => {
      const li = document.createElement("li");
      li.classList.toggle("connected", p.connected);
      li.classList.toggle("current", p.id === currentId);
      li.append(document.createTextNode(p.name)); // textContent: names are untrusted input
      for (const tag of [p.id === s.hostId && "host", p.id === state.you && "you"].filter(Boolean)) {
        const span = document.createElement("span");
        span.className = "tag";
        span.textContent = tag;
        li.append(span);
      }
      return li;
    }),
  );
}

function renderLobby(s) {
  showScreen("lobby");
  const isHost = s.hostId === state.you;
  $("lobby-code").textContent = s.code;
  renderPlayers($("lobby-players"), s);

  const decks = $("decks-input");
  const hand = $("hand-size-input");
  // Do not overwrite a field the host is currently editing.
  if (document.activeElement !== decks) decks.value = s.settings.decks;
  if (document.activeElement !== hand) hand.value = s.settings.handSize;
  decks.disabled = hand.disabled = !isHost;
  hand.max = String(maxHandSize(s.settings.decks, Math.max(2, s.players.length)));

  const problem = checkStartConditions(s.settings, s.players.length);
  $("lobby-hint").textContent = problem
    ? ErrorText[problem]
    : isHost
      ? "Ready to start."
      : "Waiting for the host to start the game.";
  $("start-button").hidden = !isHost;
  $("start-button").disabled = Boolean(problem);
}

function renderGame(s) {
  showScreen("game");
  gameView.render({ session: s, game: state.game, you: state.you });
}

// ---------------------------------------------------------------------------
// Input handlers
// ---------------------------------------------------------------------------

async function withBusy(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } catch (err) {
    notify(errorText(err instanceof ApiError ? err.code : "INTERNAL"));
  } finally {
    button.disabled = false;
  }
}

$("host-button").addEventListener("click", (e) => {
  const name = readName();
  if (!name) return;
  withBusy(e.currentTarget, async () => enterSession(await hostSession(name)));
});

$("join-button").addEventListener("click", () => {
  if (!readName()) return;
  notify("");
  showScreen("join");
  $("code-input").focus();
});

$("join-back-button").addEventListener("click", () => {
  notify("");
  showScreen("main");
});

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = readName();
  if (!name) return showScreen("main");
  const code = normalizeSessionCode($("code-input").value);
  if (!isValidSessionCode(code)) return notify(errorText("INVALID_CODE"));
  withBusy(e.submitter ?? e.currentTarget, async () => enterSession(await joinSession(code, name)));
});

$("copy-code-button").addEventListener("click", () => {
  navigator.clipboard?.writeText(state.session?.code ?? "");
});

function sendSettings() {
  const decks = Number($("decks-input").value);
  const handSize = Number($("hand-size-input").value);
  if (!Number.isInteger(decks) || decks < MIN_DECKS || decks > MAX_DECKS) return;
  if (!Number.isInteger(handSize) || handSize < MIN_HAND_SIZE) return;
  state.connection?.send(ClientMsg.SETTINGS, { settings: { decks, handSize } });
}
$("decks-input").addEventListener("change", sendSettings);
$("hand-size-input").addEventListener("change", sendSettings);

$("start-button").addEventListener("click", () => {
  notify("");
  state.connection?.send(ClientMsg.START);
});

$("lobby-leave-button").addEventListener("click", leave);
$("game-leave-button").addEventListener("click", leave);
$("game-over-button").addEventListener("click", () => resetToMain(""));

// ---------------------------------------------------------------------------
// Start-up: resume a seat after a page reload, otherwise show the main screen
// ---------------------------------------------------------------------------

$("name-input").value = localStorage.getItem(NAME_KEY) ?? "";
const savedSeat = JSON.parse(sessionStorage.getItem(SEAT_KEY) ?? "null");
if (savedSeat?.code && savedSeat?.token) connect(savedSeat);
else showScreen("main");
