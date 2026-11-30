# Rift Duel

A 1v1 arena fighting game that runs entirely in the browser. Two players connect with a short code and fight each other in real time, with **no game server**.

**Play it here: https://rihyx.github.io/claude-hackathon-game/**

## The idea

Multiplayer games normally need a backend: something to host matches, relay every move, and hold the game state. That means servers to run, pay for, and keep online.

Rift Duel asks whether a real-time multiplayer game can work without any of that. The whole game is two static files (`index.html` and `game.js`). There is nothing to deploy except those files, no accounts, no database, and no hosting cost.

The game itself is a small MOBA-style duel: a compact arena with obstacles to hide behind, two heroes, and four skills each. First to win 3 rounds takes the match.

## Game modes

- **Play with a friend.** Create a game and share the code or invite link.
- **Play with a bot.** A solo match against a computer opponent on Easy, Normal, or Hard. The bot runs in your browser too: it aims with lead, dodges bolts and area spells, flanks around walls, and reacts slower and less accurately on lower difficulties.

## How it works without a server

The two browsers talk to each other directly over WebRTC, peer to peer.

1. **Create a game.** Player one gets a 5-character code and an invite link.
2. **Join.** Player two opens the link or types the code.
3. **Handshake.** The browsers need a way to find each other before they can connect directly. [Trystero](https://github.com/dmotz/trystero) handles this through public Nostr relays, so there is no signaling server of our own. The handshake is encrypted, and the relays only carry it, never the game.
4. **Play.** Once connected, all game data flows straight from one browser to the other.

Since there is no server to act as referee, the player who created the game is the **host**. The host's browser runs the simulation at 60 ticks per second and sends state snapshots 30 times per second. The other player sends only their inputs and smoothly interpolates between snapshots.

## How to play

| Input | Action |
|---|---|
| Right-click or left-click ground | Move |
| Right-click enemy, or `A` | Auto-attack |
| `S` | Stop |
| `Q` `W` `E` `R` | Cast skill at cursor |

| Key | Skill | Effect | Cooldown |
|---|---|---|---|
| Q | Fire Bolt | Skillshot, 18 damage, blocked by walls | 2s |
| W | Blink | Short-range teleport | 7s |
| E | Frost Ring | Delayed area hit, 12 damage and a 50% slow | 9s |
| R | Meteor | Large delayed area hit, 45 damage | 24s |

Each hero has 150 HP.

## Running it

The files must be served over HTTP (ES modules do not load from `file://`):

```sh
python3 -m http.server 8765
```

Then open http://localhost:8765, create a game, and share the link.

To play over the internet, put the two files on any static host, such as GitHub Pages or Netlify.

To try it alone, add `?local` to the URL and open the game in two tabs of the same browser. This uses a `BroadcastChannel` instead of WebRTC.

## Trade-offs of having no server

- **Connection is not guaranteed.** Without a TURN relay, some network pairs (strict NATs, corporate networks) cannot connect directly.
- **The host is trusted.** The host's browser is the authority on game state, so this suits friendly matches, not competitive play.
- **The host must stay visible.** Browsers throttle background tabs, which pauses the simulation.
- **Nothing persists.** There is no matchmaking, ranking, or saved history. If a player leaves, the match ends.

## License

[MIT](LICENSE)
