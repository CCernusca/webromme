# webromme

WebRomme is a true cloud multiplayer implementation of the card game **Rommé** (Rummy) that runs entirely in the browser. Players host or join a game using a short **session code**, play their turns on a shared virtual game table, and see every change on the table synchronized across all participants.

- **Client:** a static web app hosted on **GitHub Pages**. No installation, no account — open the page and play.
- **Server:** a **Cloudflare Worker** with one **Durable Object** per session. It registers sessions and synchronizes game state between all connected clients.

> **Project status:** session setup (host, join, lobby, settings, start) and real-time state sync are implemented. The game mechanics (dealing, table, melds, turns) are not implemented yet; after the start, the game screen shows only the turn order and the current player.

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

- **Melds** are groups of cards placed on the table. There are two kinds:
  - **Set** — cards of the same rank in different suits (e.g. 7♠ 7♥ 7♦).
  - **Run** — consecutive ranks of the same suit (e.g. 4♣ 5♣ 6♣ 7♣).
- The game is played with one or more standard 52-card decks (♠ ♥ ♦ ♣, ranks 2–10, J, Q, K, A). **No jokers.**
- On their turn a player either **plays cards** from their hand onto the table, or **draws one card** from the stack. Drawing is allowed once per turn.
- There is **no point system**: no minimum value for a first lay-down and no card values. Only the number of cards counts.
- At the end of the turn **every card on the table must be part of a valid meld**.
- The first player to get rid of **all cards in their hand** wins. There is **no scoring**: the game ends with that win, and no points are counted for the other players.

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
2. A **shuffled card stack** is generated.
3. A starting **hand is dealt out to each player**.
4. The **host becomes the first current player**.

### 6. Playing a turn

Only the current player can act. During the turn they may repeat any of the following actions in any order until they press **End turn**:

#### Drag a card from the hand

The player clicks and drags a card from their hand, then releases it:

- **Released outside the game table** → the card snaps back to its original position.
- **Released on the table but not on a meld** → the card is placed on the table at the cursor position, by itself (starting a new meld).
- **Released on a meld** → the targeted position inside the meld is determined from the cursor position, and the card is validated:
  - the meld is a **set** → is the card valid at that position in the set?
  - the meld is a **run** → is the card valid at that position in the run?
  - **valid** → the card is inserted into the meld at that position.
  - **invalid** → the card snaps back to its original position.

#### Drag a card on the table

The player clicks and drags a card that is already on the table:

- **Card is not part of a meld** (a loose card) → it is dragged and dropped like a card from the hand (see above).
- **Card is part of a meld:**
  - **Double-click** then drag → the card is taken out of the meld and dropped like a card from the hand. This is always allowed; the meld it leaves behind may be invalid for the moment, because the table only has to be valid when the turn ends.
  - **Single click** and drag → the **whole meld** is moved to the cursor position on the table.

#### Draw from the stack

The player clicks the card stack:

- **Not drawn yet this turn** → a new card is added to the player's hand.
- **Already drawn this turn** → nothing happens.

#### Restore table

The player clicks **Restore table** → the table and the player's hand are reset to the state at the start of the turn. A card drawn from the stack this turn is **kept** (drawing cannot be undone).

### 7. Ending a turn

When the player clicks **End turn**, the move is validated:

1. **Has the player played at least one card from their hand?**
   - No → **has the player drawn a card from the stack?** If not, the turn cannot end yet — every turn must consist of either playing a card or drawing one.
2. **Are all cards on the table in a valid meld?**
   - No → the player is asked to finish their move and the turn continues.
3. Yes → the **table view is updated for all players**.
4. **Does the player still have cards in their hand?**
   - Yes → the **next player becomes the current player** and a new turn starts.
   - No → the game ends.

### 8. End of game

1. The **winner is announced** to all players.
2. The **session code is removed** from the server.
3. All players return to the **main screen**.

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
| Play card | Drag card from hand onto table / meld | Current player | Card added as new meld or inserted into meld (if valid) |
| Move meld | Click + drag meld card | Current player | Whole meld moves to new position |
| Take card from meld | Double-click + drag meld card | Current player | Card detached from meld, dropped like a hand card |
| Draw card | Click stack | Current player, once per turn | One card added to hand |
| Restore table | "Restore table" button | Current player | Table and hand reset to turn start (drawn card kept) |
| End turn | "End turn" button | Current player, card played or drawn, table valid | Table synced, next player's turn or game end |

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
| `server/src/game.js` | game rules (turn order now; game mechanics later) |
| `.github/workflows/pages.yml` | GitHub Pages deployment |
| `ARCHITECTURE.md` | technical documentation and setup guide |

## Flowchart

The complete application flow is documented in [flowchart.svg](flowchart.svg).

![WebRomme application flowchart](flowchart.svg)

## License

See [LICENSE](LICENSE).
