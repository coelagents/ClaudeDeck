# ClaudeDeck

Drive Claude Code from a LilyGo T-Deck Plus.

The handheld shows a black-and-white terminal of what Claude is doing. When
Claude wants to run something that needs approval, the deck buzzes and asks. You
answer with `Y` / `A` / `N`, type follow-up instructions on the thumb keyboard,
or hit STOP — without touching the computer.

```
 ┌──────────────────────────────────────┐
 │ my-project           ONLINE THINK 87%│  <- inverted status bar
 │ > add rate limiting to the api       │
 │ Looking at the middleware first.     │
 │ $ Read src/middleware/auth.ts        │
 │ $ Bash npm test                      │
 │ # permission: Bash: rm -rf build     │
 │                                      │
 │ ENTER msg  BALL scroll  CLICK menu   │  <- inverted hint bar
 └──────────────────────────────────────┘
```

## How it fits together

```
   Claude Code                    claudedeck hub                T-Deck Plus
  ┌────────────┐   MCP stdio    ┌─────────────────┐   WiFi     ┌───────────┐
  │  deck_*    │───────────────►│  sessions       │───────────►│ terminal  │
  │  tools     │                │  permissions    │  WebSocket │ permission│
  │            │   hooks        │  deck inbox     │◄───────────│ compose   │
  │ PreToolUse │───────────────►│                 │            │ menu      │
  │ Stop       │                └─────────────────┘            └───────────┘
  └────────────┘
```

Three mechanisms, each doing what it is actually good at:

**MCP tools** are what Claude reaches for deliberately — narrating progress to
the deck, asking you a question, requesting sign-off on a plan, or collecting
what you typed.

**The `PreToolUse` hook** is what intercepts real permission prompts. When
Claude is about to run `Bash`, `Write`, `Edit` or an MCP tool, the request is
pushed to the deck instead of waiting on your terminal. Answer `Allow session`
and that tool stops asking for the rest of the session.

**The `Stop` hook** is what lets the handheld actually *drive*. When Claude
finishes a turn, anything you typed on the deck is returned as the next
instruction, so the session continues from your pocket. Turn on **Hold session**
from the deck menu and the turn stays open waiting for you.

STOP works the same way in reverse: pressing it makes the next `PreToolUse`
deny, which stops a runaway loop for real rather than just asking nicely.

ClaudeDeck never *widens* your permissions. Tools outside the routed list get no
decision at all from the hook, so your existing Claude Code rules still apply.
If no deck is connected, permission requests fall through to the normal prompt
on your computer.

## Install

Requires Node 18 or newer. There are no npm dependencies and nothing to build.

```bash
cd claudedeck/server
node bin/claudedeck.js install     # adds .mcp.json + .claude/settings.json hooks
node bin/claudedeck.js install --global   # ...or for every project
```

Then start Claude Code as usual. The first session to start binds the hub on
port 8787; later sessions attach to it, so several projects share one deck.

That also means the hub goes away when the session that owns it exits, which
briefly drops the deck. If you keep several sessions running, or just want the
deck connected all the time, run a hub of its own and let every session attach
to it instead:

```bash
node bin/claudedeck.js serve
```

Check it:

```bash
node bin/claudedeck.js status
```

Run the tests:

```bash
node --test test/
```

## Flash the firmware

```bash
cd claudedeck/firmware
pio run -t upload
pio device monitor
```

The project reuses the LVGL, TFT_eSPI and SensorsLib copies already vendored in
this repository, and pulls ArduinoJson from the PlatformIO registry.

On first boot the deck has no WiFi credentials. Click the trackball →
**Settings** → set **WiFi SSID** and **WiFi pass**, then **Save & reconnect**.
Leave **Hub host** on `<auto-discover>` and the deck finds the hub by UDP
broadcast; set it explicitly if your network blocks broadcast traffic.

You can also bake the defaults in at build time — see the commented
`build_flags` in `firmware/platformio.ini`.

## Using it

| Where           | Input                    | Does                                   |
|-----------------|--------------------------|----------------------------------------|
| Terminal        | type anything            | starts a message to Claude             |
| Terminal        | `ENTER`                  | opens the message editor               |
| Terminal        | trackball up/down        | scrolls the log                        |
| Terminal        | `BKSP`                   | jumps back to the newest line          |
| Terminal        | trackball click          | opens the menu                         |
| Permission      | `Y` / `A` / `N`          | allow once / allow session / deny      |
| Permission      | trackball up/down        | scrolls the detail (the exact command) |
| Editor          | `ENTER`                  | sends                                  |
| Editor          | `BKSP` on empty          | cancels                                |
| Menu / Settings | trackball, `1`-`9`       | move and pick                          |
| Anywhere        | touch                    | works too                              |

Menu: send message, STOP Claude, hold session, clear terminal, sessions,
settings, reconnect.

## MCP tools

| Tool                    | For                                                     |
|-------------------------|---------------------------------------------------------|
| `deck_log`              | narrate progress onto the terminal (silent)             |
| `deck_notify`           | get your attention, with a buzzer pattern               |
| `deck_ask_permission`   | block until you approve or deny on the deck             |
| `deck_ask`              | block until you type an answer                          |
| `deck_poll_messages`    | collect deck input mid-task without waiting             |
| `deck_wait_for_message` | hand control to the deck and wait                       |
| `deck_set_state`        | update the status bar                                   |
| `deck_status`           | is a deck even connected?                               |

## CLI

```
claudedeck mcp                 MCP server on stdio (Claude Code spawns this)
claudedeck serve [--port N]    standalone hub in the foreground
claudedeck hook <Event>        hook handler, reads the payload on stdin
claudedeck install [--global]  wire into .mcp.json and settings.json
claudedeck status              hub, deck and session state
claudedeck send <text...>      queue a prompt as if typed on the deck
claudedeck notify <text...>    buzz the deck
claudedeck config [k=v ...]    show or update ~/.claudedeck/config.json
```

## Configuration

`~/.claudedeck/config.json`, or `CLAUDEDECK_*` environment variables:

| Key                   | Default                                   | Meaning                                        |
|-----------------------|-------------------------------------------|------------------------------------------------|
| `port`                | `8787`                                    | hub listen port                                |
| `token`               | `""`                                      | shared secret the deck must present            |
| `offlinePolicy`       | `ask`                                     | what to do when no deck is connected           |
| `timeoutPolicy`       | `ask`                                     | what to do when nobody answers in time         |
| `permissionTimeoutMs` | `120000`                                  | how long a request waits                       |
| `holdTimeoutMs`       | `180000`                                  | how long "hold session" keeps a turn open      |
| `deckTools`           | Bash, Write, Edit, MultiEdit, …, `mcp__*` | which tools ask the deck                       |
| `autoAllowTools`      | Read, Glob, Grep, TodoWrite, NotebookRead | which tools never ask the deck                 |
| `verbose`             | `false`                                   | log every tool call to the terminal            |

Both policies default to `ask`, which means "fall through to Claude Code's own
prompt" — the safe direction when the deck is unreachable.

## Layout

```
claudedeck/
├── docs/PROTOCOL.md        the wire protocol
├── server/
│   ├── bin/claudedeck.js   CLI
│   ├── src/                protocol, ws, hub, server, mcp, hooks, install
│   └── test/               node:test suite
└── firmware/
    ├── platformio.ini
    ├── include/lv_conf.h
    └── src/                board, display, buzzer, wsclient, net, ui
```
