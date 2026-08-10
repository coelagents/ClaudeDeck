# ClaudeDeck wire protocol v1

The T-Deck Plus and the ClaudeDeck hub exchange JSON text frames over a single
WebSocket connection.

```
ws://<hub>:8787/deck[?token=<shared-secret>]
```

Every frame is one JSON object:

```json
{ "v": 1, "t": "<type>", "id": "<message id>", "d": { } }
```

| Field | Type   | Notes                                                          |
|-------|--------|----------------------------------------------------------------|
| `v`   | number | Protocol version. Must be `1`; a mismatch is rejected.          |
| `t`   | string | Message type.                                                   |
| `id`  | string | Sender-assigned id. Replies echo it in `ref`.                   |
| `d`   | object | Payload. Absent is equivalent to `{}`.                          |

Frames that fail to parse are answered with `result {ok:false}` rather than
closing the connection: a device with a stale firmware should degrade, not drop
off the network.

## Text is ASCII

The device renders with an 8×8 bitmap font that only covers ASCII 0x20–0x7E.
The **hub** is responsible for folding everything it sends down to that range —
stripping ANSI escapes, converting smart quotes, em dashes, box drawing and
check marks to their ASCII equivalents, and dropping anything left over
(`toDeckAscii()` in `server/src/protocol.js`). Newlines survive; tabs become
four spaces.

Doing this server-side means the firmware never has to carry a Unicode table,
and there is one place to fix when a new character shows up in Claude's output.

## Server → device

### `welcome`
Sent in response to `hello`. Followed by a `clear`, a replay of the active
session's scrollback as `log` frames with `replay: true`, and a `state`.

```json
{ "server": "claudedeck", "ver": 1, "host": "workstation", "session": "p1a2b3c4",
  "sessions": [ { "id": "p1a2b3c4", "title": "my-project", "status": "idle",
                  "hold": false, "queued": 0, "age": 12 } ],
  "hold": false, "uptime": 340 }
```

### `state`
The status bar contents. Sent whenever anything changes.

```json
{ "status": "thinking", "session": "p1a2b3c4", "title": "refactor auth",
  "model": "opus", "cwd": "/home/me/code/app", "detail": "Bash: npm test",
  "hold": false, "queued": 0, "sessions": 1, "pending": 0 }
```

`status` is one of `offline`, `idle`, `thinking`, `tool`, `waiting`, `error`.

### `log`
One terminal line (or several, separated by `\n`).

```json
{ "stream": "assistant", "text": "Running the test suite", "replay": false }
```

`stream` selects the line prefix the device draws:

| stream      | prefix |
|-------------|--------|
| `assistant` | (none) |
| `user`      | `> `   |
| `tool`      | `$ `   |
| `system`    | `# `   |
| `error`     | `! `   |

Text is clamped to 2000 characters.

### `permission`
A request the user must answer. The device shows a full-screen prompt, sounds
`buzz`, and re-sounds it every six seconds up to five times.

```json
{ "reqId": "p1x2y3", "tool": "Bash", "title": "Bash: rm -rf build",
  "detail": "rm -rf build", "risk": "high", "session": "p1a2b3c4",
  "options": [ { "id": "allow", "label": "Allow once", "key": "y" },
               { "id": "allow_always", "label": "Allow session", "key": "a" },
               { "id": "deny", "label": "Deny", "key": "n" } ],
  "timeoutMs": 120000, "buzz": "alert" }
```

`detail` is clamped to 1200 characters. If a device connects while a request is
outstanding, the hub re-sends it with `resent: true` and a reduced `timeoutMs`.

### `ask`
A free-text question. The device opens its editor.

```json
{ "reqId": "q1x2y3", "title": "Which branch should I target?",
  "placeholder": "branch name", "timeoutMs": 300000, "buzz": "chirp" }
```

### `notify`
A message plus a buzzer pattern.

```json
{ "level": "done", "text": "Turn complete", "buzz": "done" }
```

`level` ∈ `info | warn | error | done`.
`buzz` ∈ `none | beep | chirp | alert | error | done`.

### `cancel`
An outstanding `permission` or `ask` no longer needs an answer (it timed out on
the hub, or the session went away).

```json
{ "reqId": "p1x2y3", "reason": "timeout" }
```

### `clear`
Wipe the terminal.

### `result`
Acknowledgement for a device-initiated message.

```json
{ "ok": true, "text": "queued", "ref": "<the device's message id>" }
```

### `ping` / `pong`
Application-level keepalive. Both ends also use WebSocket control frames; the
hub pings every 20s and drops a peer that has not ponged within 60s.

## Device → server

### `hello`
First frame after the upgrade. The hub replies with `welcome`.

```json
{ "name": "T-Deck Plus", "fw": "1.0.0", "dev": "t-deck-plus", "proto": 1 }
```

### `decision`
Answers a `permission` request.

```json
{ "reqId": "p1x2y3", "choice": "allow", "reason": "" }
```

`choice` ∈ `allow | allow_always | deny`. `allow_always` records the tool name
for the rest of that hub session, so the same tool is not asked about again.
Unknown values are treated as `deny`.

### `answer`
Answers an `ask` request.

```json
{ "reqId": "q1x2y3", "text": "main", "cancelled": false }
```

### `prompt`
A message typed on the deck, queued for the session to pick up. This is how the
handheld drives Claude: the `Stop` hook returns queued prompts as the next
instruction, and `deck_wait_for_message` blocks on them.

```json
{ "text": "now run the integration tests", "session": "p1a2b3c4" }
```

`session` is optional; the hub's active session is used when it is absent.

### `cmd`
A control command.

```json
{ "name": "interrupt", "session": "p1a2b3c4" }
```

| name             | effect                                                                    |
|------------------|---------------------------------------------------------------------------|
| `interrupt`      | The next `PreToolUse` hook denies, which halts a running turn.             |
| `clear`          | Clears scrollback on the hub and every deck.                               |
| `hold`           | Keep the turn open after Claude finishes, waiting for the deck.            |
| `release`        | Stop holding, and wake anything currently waiting.                         |
| `select_session` | Make `session` the active one; triggers a scrollback replay.               |
| `refresh`        | Re-send `welcome`, scrollback and any outstanding request.                 |

## Discovery

A device with no configured host broadcasts the ASCII string `CLAUDEDECK?` to
UDP port 8788, both to the subnet broadcast address and to 255.255.255.255. The
hub replies with:

```json
{ "service": "claudedeck", "proto": 1, "port": 8787, "host": "192.168.1.10",
  "name": "workstation", "auth": false }
```

The device uses the **source address of the reply** rather than the advertised
`host`, which is more reliable on a machine with several interfaces.

## Authentication

If the hub has a token configured, the device must present it as a `token`
query parameter (or an `X-ClaudeDeck-Token` header) on the upgrade request.
Without it the upgrade is refused with `401`.

The `/rpc` control plane, which can approve tool calls and inject prompts, only
accepts loopback connections unless a token is configured.
