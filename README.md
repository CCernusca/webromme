# webromme

WebRomme is a true cloud multiplayer implementation of the card game **Rommé** (Rummy) that runs entirely in the browser. Players host or join a game using a short **session code**, play their turns on a shared virtual game table, and see every change on the table synchronized across all participants.

- **Client:** a static web app hosted on **GitHub Pages**. No installation, no account — open the page and play.
- **Server:** a **Cloudflare Worker** with one **Durable Object** per session. It registers sessions and synchronizes game state between all connected clients.

> **Project status:** playable. Session setup (host, join, lobby, settings), real-time sync and the full game (dealing, drag-and-drop table, sets and runs, drawing, restoring, turn validation, end of game) are implemented.

> Detailed technical documentation (data model, sync protocol, algorithms) lives in [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Table of contents

1. [Concept](#concept)
2. [Game rules overview](#game-rules-overview)
3. [Application flow](#application-flow)
   1. [Main screen](#1-main-screen)
   2. [Hosting a game](#2-hosting-a-game)
   3. [Joining a game](#3-joining-a-game)
   4. [Game preparation (lobby)](#4-game-preparation-lobby)
   5. [Game start](#5-game-start)
   6. [Playing a turn](#6-playing-a-turn)
   7. [Ending a turn](#7-ending-a-turn)
   8. [End of game](#8-end-of-game)
4. [Sessions and connections](#sessions-and-connections)
5. [Player actions reference](#player-actions-reference)
6. [Getting started](#getting-started)
7. [Project structure](#project-structure)
8. [Flowchart](#flowchart)
9. [License](#license)

---

## Concept

WebRomme splits responsibilities between a thin static client and a lightweight sync server:

| Component | Hosting | Responsibility |
|-----------|---------|----------------|
| Web client | GitHub Pages (static) | UI, drag-and-drop interaction, local move validation, rendering of the table and the player's hand |
| Sync server | Cloudflare Workers + Durable Objects | Session registry (session codes), player seats and host role, validation of every change, the authoritative game state, sending updates to all clients of a session |

Key ideas:

- **Session codes** identify a game. The host's client generates a code and registers it with the server; other players join by typing that code in.
- **Shared table, private hand.** The game table (all melds laid out) is visible to everybody. Each player's own hand is only visible to that player.
- **Turn-based with free table manipulation.** During their turn the current player may freely rearrange the table — add cards to melds, split or move melds, take cards out of melds — as long as the table is valid again when they end the turn.
- **Undo for the whole turn.** A "Restore table" button resets the table and the player's hand to the state at the start of the turn.

## Game rules overview

WebRomme follows the common Rummy table rules:

- **Melds** are groups of at least 3 cards placed on the table. There are two kinds:
  - **Set** — 3 or 4 cards of the same rank, each in a different suit (e.g. 7♠ 7♥ 7♦). With several decks, two cards of the same suit (7♥ 7♥) never go into the same set.
  - **Run** — 3 to 13 consecutive ranks of the same suit, in order (e.g. 4♣ 5♣ 6♣ 7♣). Runs **loop over the ace**: after the king comes the ace, then the 2, so A 2 3, Q K A and K A 2 3 are all runs. A run cannot repeat a rank, so it has at most 13 cards.
- The game is played with one or more standard 52-card decks (♠ ♥ ♦ ♣, ranks 2–10, J, Q, K, A). **No jokers.**
- On their turn a player either **plays cards** from their hand onto the table, or **draws one card** from the stack. Drawing is allowed once per turn. After drawing, no more cards can be played from the hand that turn, but the table can still be rearranged. After playing a card, drawing is only possible again after **Restore table**.
- Cards on the table belong to everybody: the current player may rearrange any meld, but cards never go from the table back into a hand.
- **Empty stack:** when there is nothing left to draw, a player who cannot (or does not want to) play may end their turn without playing: they **pass**. If every player passes in a row, the game cannot go on and ends: the player(s) with the **fewest cards** in hand win.
- There is **no point system**: no minimum value for a first lay-down and no card values. Only the number of cards counts.
- At the end of the turn **every card on the table must be part of a valid meld**.
- The first player to get rid of **all cards in their hand** wins. There is **no scoring**: the game ends with that win, and no points are counted for the other players.
- If a player leaves a running game, their cards are **shuffled back into the stack**. If it was their turn, their unfinished changes to the table are undone first, so the cards they had put on the table (and a card they drew) go back into the stack as well.

## Application flow

### 1. Main screen

When the user opens the web app, the main screen is shown. The user enters their **name** (1–24 characters; it is remembered for the next visit) and chooses:

- **Host game**
- **Join game**

The app stays on the main screen until one of these buttons is pressed.

### 2. Hosting a game

1. The client **generates a session code**.
2. The code is **posted to the server**.
3. If the code **already exists** on the server, a new code is generated and posted again (repeated until a free code is found).
4. On success the **game preparation screen** is shown, including the session code so the host can share it with other players (a **Copy** button copies it to the clipboard).

Session codes have 6 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`. Characters that are easy to confuse (`0`/`O`, `1`/`I`/`L`) are left out.

### 3. Joining a game

1. The user **enters a session code**. Lower case, spaces and dashes are accepted (`k7m q2x` → `K7MQ2X`).
2. The code is **sent to the server**.
3. The server checks the code:
   - **Code does not exist** → an error message is shown and the user can enter a different code.
   - **Session is already playing** → an error message is shown; running games cannot be joined.
   - **Session is full** (8 players) → an error message is shown.
4. If the session exists and is still in preparation, **all players of the session are notified** about the new player.
5. The joining player sees the **game preparation screen** with all players of the session.

If the name is already taken in the session, a number is appended (`Anna (2)`).

### 4. Game preparation (lobby)

All players see the lobby with the list of players in the session. It updates live whenever someone joins, leaves, disconnects or reconnects. A green dot marks connected players; tags mark the **host** and **you**.

The host configures the game:

- **Number of decks** used in the game (1–4, default 2) — verified against the number of players.
- **Starting hand size** of each player (1–30, default 13) — verified against the number of players and the number of decks.

Every player sees the settings change live; only the host can edit them. While the settings do not work out for the current players, the lobby shows why and the **Start game** button is disabled.

The host then presses **Start game**. The game only starts if all of these checks pass; otherwise the lobby stays open:

1. There are **at least 2 players**.
2. The **number of decks, starting hand size and number of players work out** (`decks × 52` cards are enough to deal every player a full starting hand and still leave a draw stack).

   Example: 1 deck and 4 players allow at most 12 cards per hand (4 × 12 = 48, so 4 cards stay on the stack); 2 decks and 8 players also allow at most 12.

Any player can **Leave** the lobby. If the host leaves, the session is closed for everybody.

### 5. Game start

1. The **game view** is shown to all players.
2. A **shuffled card stack** is generated (`decks × 52` cards).
3. A starting **hand is dealt out to each player**.
4. The **host becomes the first current player**; the others follow in the order in which they joined.

#### The game screen

| Area | Content |
|------|---------|
| Player bar | all players in turn order with the number of cards in their hand; the current player is highlighted, a green dot marks connected players |
| Controls | **Stack** (number of cards left; click to draw), **Restore table**, **End turn**, and a status line saying what to do next |
| Game table | the green felt with all melds. It scales to the window, and every player sees the same layout |
| Your hand | your cards. **Sort: suit / rank** switches the order (it is remembered). A card you just drew is highlighted |

**What the others see.** While a player is busy, the others see the table as it was at the start of that turn, and that player's hand count from the start of the turn (plus a drawn card). Only when the turn ends successfully is the new table shown to everybody, as in the flowchart ("Update table view for all players"). The current player sees their own changes right away. Reloading the page during a turn keeps them: the working table is stored on the server.

### 6. Playing a turn

Only the current player can act. During the turn they may repeat any of the following actions in any order until they press **End turn**. Drag and drop works with mouse, pen and touch.

#### Drag a card from the hand

The player clicks and drags a card from their hand, then releases it:

- **Released outside the game table** → the card snaps back to its original position.
- **Released on the table but not on a meld** → the card is placed on the table at the cursor position, by itself (starting a new meld).
- **Released on a meld** (or just next to one of its ends) → the targeted position inside the meld is determined from the cursor position, and the card is validated. While dragging, the meld under the cursor shows a green outline if the card fits at that position and a red one if it does not:
  - the meld is a **set** → is the card valid at that position in the set?
  - the meld is a **run** → is the card valid at that position in the run?
  - **valid** → the card is inserted into the meld at that position.
  - **invalid** → the card snaps back to its original position, and a message says that it does not fit.

  The check accepts any meld that can *still become* a valid set or run: a card may join a single card or a pair as long as the result could still grow into a set or a run (7♥ next to 7♠ starts a set, 8♥ next to 7♥ starts a run, but 7♥ next to 8♠ is refused). Melds with fewer than 3 cards get a dashed red outline until they are complete.

#### Drag a card on the table

The player clicks and drags a card that is already on the table:

- **Card is not part of a meld** (a loose card) → it is dragged and dropped like a card from the hand (see above).
- **Card is part of a meld:**
  - **Double-click** then drag (press the card twice quickly and drag on the second press) → the card is taken out of the meld and dropped like a card from the hand. This is always allowed; the meld it leaves behind may be invalid for the moment, because the table only has to be valid when the turn ends. Taking a card out of the middle of a run splits it into two runs (5♥ out of 3♥ 4♥ 5♥ 6♥ 7♥ leaves 3♥ 4♥ and 6♥ 7♥), because a run with a gap is no run.
  - **Single click** and drag → the **whole meld** is moved to the cursor position on the table.

#### Draw from the stack

The player clicks the card stack:

- **Not drawn yet this turn and no card played** → the top card is added to the player's hand.
- **Already drawn, or cards already played, or stack empty** → the stack button is disabled.

#### Restore table

The player clicks **Restore table** → the table and the player's hand are reset to the state at the start of the turn. A card drawn from the stack this turn is **kept** (drawing cannot be undone).

### 7. Ending a turn

When the player clicks **End turn**, the move is validated:

1. **Has the player played at least one card from their hand?**
   - No → **has the player drawn a card from the stack?** If not, the turn cannot end yet — every turn must consist of either playing a card or drawing one. Exception: when the stack is empty, ending the turn without either is a **pass**.
2. **Are all cards on the table in a valid meld?**
   - No → the player is asked to finish their move ("every card on the table must be in a set or run of at least 3 cards") and the turn continues.
3. Yes → the **table view is updated for all players**.
4. **Does the player still have cards in their hand?**
   - Yes → the **next player becomes the current player** and a new turn starts.
   - No → the game ends.

### 8. End of game

1. The **winner is announced** to all players ("Anna won the game!"; after a full round of passes, the players with the fewest cards share the win). The final table stays visible behind the announcement.
2. The **session code is removed** from the server.
3. **Back to main screen** returns to the main screen.

## Sessions and connections

- **Live sync.** The server holds the one valid state of each session. Every change (a player joins, a setting changes, the game starts, later every move) is checked by the server and then sent to all players at once.
- **Reloading the page** keeps your seat: the tab remembers it and reconnects you automatically.
- **Connection loss.** The client reconnects on its own; the header shows *Connecting…*, *Connected* or *Reconnecting…*. In the lobby your seat is kept for 60 seconds (the host's seat stays as long as the session exists); during a game it stays until the session ends.
- **One tab per seat.** Opening the same seat in a second tab moves the connection there; the first tab returns to the main screen. A new tab without a saved seat is a new player.
- **Leaving.** *Leave* gives up your seat. If fewer than 2 players are left in a running game, the session ends. If the host leaves a running game, the next player in turn order becomes host.
- **Automatic cleanup.** A session is closed and its code freed when the game ends, when nobody has been connected for 10 minutes, or 24 hours after it was created.

## Player actions reference

| Action | Input | When allowed | Result |
|--------|-------|--------------|--------|
| Host game | "Host game" button | Main screen | New session, lobby with session code |
| Join game | "Join game" button + session code | Main screen | Join lobby of an existing, not-yet-started session |
| Change settings | "Number of decks" / "Starting hand size" fields | Host, lobby | Settings updated for all players |
| Start game | "Start game" button | Host, lobby, ≥ 2 players, valid settings | Deal cards, host starts |
| Leave | "Leave" / "Leave game" button | Always | Seat given up; session closed if the host leaves the lobby or < 2 players remain |
| Play card | Drag card from hand onto table / meld | Current player, nothing drawn this turn | Card added as new meld or inserted into meld (if it fits) |
| Move meld | Click + drag meld card | Current player | Whole meld moves to new position |
| Move loose card | Drag a single card lying on the table | Current player | Card moves, or joins a meld (if it fits) |
| Take card from meld | Double-click + drag meld card | Current player | Card detached from meld (a run splits), dropped like a hand card |
| Draw card | Click stack | Current player, once per turn, no card played, stack not empty | One card added to hand |
| Restore table | "Restore table" button | Current player | Table and hand reset to turn start (drawn card kept) |
| End turn | "End turn" button | Current player, card played or drawn (or stack empty: pass), table valid | Table shown to everybody, next player's turn or game end |
| Sort hand | "Sort" button | Always | Hand sorted by suit or by rank |

## Getting started

Requirements: Node.js ≥ 22, Python (or any other static file server).

```sh
cd server && npm install && npm run dev     # sync server on http://localhost:8787
python -m http.server 8080 -d client        # client on http://localhost:8080 (second terminal)
```

Open <http://localhost:8080> in two tabs, host in one and join with the code in the other.

Tests: `npm test` (unit) and `npm run test:e2e` (end-to-end, with `npm run dev` running), both in `server/`.

Deployment (Cloudflare Worker + GitHub Pages) is described step by step in [ARCHITECTURE.md → Setup guide](ARCHITECTURE.md#setup-guide).

## Project structure

| Path | Content |
|------|---------|
| `client/` | static web app (HTML, CSS, ES modules, no build step), deployed to GitHub Pages |
| `client/js/protocol.js` | protocol definitions shared by client and server |
| `server/` | Cloudflare Worker and the `SessionRoom` Durable Object |
| `client/js/rules.js` | card encoding, set/run validation and table geometry, shared by client and server |
| `client/js/game-view.js` | game screen: table, hand, drag and drop |
| `server/src/game.js` | game rules: dealing, turns, actions, end of game |
| `.github/workflows/pages.yml` | GitHub Pages deployment |
| `ARCHITECTURE.md` | technical documentation and setup guide |

## Flowchart

The complete application flow is documented in [flowchart.svg](flowchart.svg).

![WebRomme application flowchart](flowchart.svg)

## License

See [LICENSE](LICENSE).
