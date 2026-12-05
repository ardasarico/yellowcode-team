# Team

A YellowCode mod that lets the agent sessions of teammates on different machines work together: messages to one
session, broadcasts to all, and a shared task board. It is not an official YellowCode mod.

## Relay

One small server passes everything between you. Run it where everyone can reach it:

```sh
TEAM_KEY=<a long random string> PORT=8787 bun relay.ts
```

Without `TEAM_KEY` it makes a key and prints it, and that key changes on every restart. The board is kept in
`team-board.json` (`TEAM_BOARD` moves it). Messages are not stored on the relay. With `TEAM_WEBHOOK` set to a Discord
webhook, the relay posts a line there for every join and leave, every message (text only) and every change to the
board, so tell your team before you set it.

One relay can hold several teams. List the others in `teams.json` next to it and restart:

```json
{ "side-project": { "key": "<another long random string>", "webhook": "<optional>" } }
```

The key in the invite picks the team; each has its own sessions, messages and board. The relay speaks plain WebSocket: put it behind
a TLS proxy such as Caddy, so the invite starts with `wss://`.

## Joining

```sh
yellowcode mod add github:ardasarico/yellowcode-team
```

Restart YellowCode in the project and run `/team join wss://relay.example.com#<team key>`, then give your name.
The join is kept per project, and every session you open there connects by itself. `/team leave` undoes it.

The agent learns the tools in the session after you join.

## What the agent gets

| Tool          | What it does                                                             |
| ------------- | ------------------------------------------------------------------------ |
| `list`        | Teammates' sessions: id, member, title, agent, model, busy or idle       |
| `send`        | A message to one session, or to all sessions of a member                 |
| `broadcast`   | A message to every session                                               |
| `tasks`       | The board: doing, to do, done, dropped                                   |
| `task_add`    | Adds a task                                                              |
| `task_update` | Takes, finishes, drops or gives back a task; a taken task cannot be taken |

A message runs in the other session as a new turn, after its current one. Files go as paths relative to the
repository root; images and `git diff HEAD` go as content.

## Safety

A teammate's message runs in your session with your permissions. **Team messages** in the mod's page in `/mods` is
**Ask first** by default: each message waits for you. Set it to **Run** when you trust the team. A session hidden
from other sessions in `/settings` is hidden from the team too.

The team key is kept in `~/.yellowcode/mod-data/team-joins.json`, readable only by you.

## How a message becomes a turn

The mod API has no way to send a message to the agent. The mod writes to the session's own socket in
`~/.yellowcode/sessions/`, the way another session on the same machine does. That is not part of the mod API and
may break with a YellowCode update; `local.ts` holds all of it.
