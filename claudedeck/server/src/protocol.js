/**
 * ClaudeDeck wire protocol.
 *
 * One JSON object per WebSocket text frame:
 *
 *   { "v": 1, "t": "<type>", "id": "<msg id>", "d": { ...payload } }
 *
 * See docs/PROTOCOL.md for the full specification.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8787;
export const DISCOVERY_PORT = 8788;
export const DISCOVERY_MAGIC = 'CLAUDEDECK?';
export const WS_PATH = '/deck';

/** Messages the device may send to the server. */
export const DEVICE_MESSAGES = /** @type {const} */ ([
  'hello',
  'ping',
  'pong',
  'decision',
  'answer',
  'prompt',
  'cmd',
]);

/** Messages the server may send to the device. */
export const SERVER_MESSAGES = /** @type {const} */ ([
  'welcome',
  'ping',
  'pong',
  'state',
  'log',
  'permission',
  'ask',
  'notify',
  'clear',
  'result',
  'cancel',
]);

/** Buzzer patterns the firmware knows how to play. */
export const BUZZ = /** @type {const} */ ([
  'none',
  'beep',
  'chirp',
  'alert',
  'error',
  'done',
]);

/** Log streams, which the firmware renders with distinct line prefixes. */
export const STREAMS = /** @type {const} */ ([
  'assistant',
  'user',
  'tool',
  'system',
  'error',
]);

/** Session lifecycle states shown in the device status bar. */
export const STATUSES = /** @type {const} */ ([
  'offline',
  'idle',
  'thinking',
  'tool',
  'waiting',
  'error',
]);

/** Control commands the device can issue. */
export const COMMANDS = /** @type {const} */ ([
  'interrupt',
  'clear',
  'hold',
  'release',
  'select_session',
  'refresh',
]);

let counter = 0;

/** @returns {string} a short unique id, monotonic within this process. */
export function newId(prefix = 'm') {
  counter = (counter + 1) & 0xffffff;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
}

/**
 * Build a protocol envelope.
 * @param {string} type
 * @param {Record<string, unknown>} [data]
 * @param {string} [id]
 */
export function envelope(type, data = {}, id = newId()) {
  return { v: PROTOCOL_VERSION, t: type, id, d: data };
}

/**
 * Serialize an envelope for the wire.
 * @param {string} type
 * @param {Record<string, unknown>} [data]
 * @param {string} [id]
 */
export function encode(type, data, id) {
  return JSON.stringify(envelope(type, data, id));
}

/**
 * Parse and structurally validate an inbound frame.
 *
 * Returns `{ ok: false, error }` rather than throwing, because every caller is
 * handling untrusted input from the network.
 *
 * @param {string | Buffer} raw
 * @returns {{ok: true, msg: {v: number, t: string, id: string, d: Record<string, any>}} | {ok: false, error: string}}
 */
export function decode(raw) {
  let parsed;
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'frame is not an object' };
  }
  if (typeof parsed.t !== 'string' || parsed.t.length === 0) {
    return { ok: false, error: 'missing message type' };
  }
  const v = parsed.v === undefined ? PROTOCOL_VERSION : parsed.v;
  if (typeof v !== 'number' || v !== PROTOCOL_VERSION) {
    return { ok: false, error: `unsupported protocol version ${String(parsed.v)}` };
  }
  const d = parsed.d;
  if (d !== undefined && (d === null || typeof d !== 'object' || Array.isArray(d))) {
    return { ok: false, error: 'payload must be an object' };
  }
  return {
    ok: true,
    msg: {
      v,
      t: parsed.t,
      id: typeof parsed.id === 'string' ? parsed.id : newId('r'),
      d: d ?? {},
    },
  };
}

// Characters that the device's ASCII-only bitmap font cannot draw, mapped to
// the closest thing it can. Kept as a table so adding a case is a one-liner.
const ASCII_FOLD = [
  [/[‘’‛′]/g, "'"],
  [/[“”‟″]/g, '"'],
  [/[–—―]/g, '-'],
  [/[…⋯]/g, '...'],
  [/[    ]/g, ' '],
  [/[•·▪●◦]/g, '*'],
  [/[✓✔]/g, 'v'],
  [/[✗✘×]/g, 'x'],
  [/[→➡⇒]/g, '->'],
  [/[←⇐]/g, '<-'],
  [/°/g, 'deg'],
  [/[─-╿]/g, '-'],
  [/[▀-▟]/g, '#'],
];

/**
 * The device renders a fixed-width ASCII terminal, so anything that would show
 * up as a blank glyph is folded down to ASCII before it is put on the wire.
 * Doing this server-side keeps the firmware small and means one implementation
 * to fix when a new character shows up in Claude's output.
 *
 * @param {string} text
 * @returns {string}
 */
export function toDeckAscii(text) {
  let s = typeof text === 'string' ? text : String(text ?? '');
  // Strip ANSI/VT escape sequences: OSC (terminated by BEL or ST) first, then
  // CSI, then any two-character escape left over.
  s = s
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '');
  for (const [pattern, replacement] of ASCII_FOLD) {
    s = s.replace(pattern, /** @type {string} */ (replacement));
  }
  // Normalize line endings and tabs, then drop anything still unprintable.
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[^\n\x20-\x7e]/g, '');
}

/**
 * Clamp text so a chatty session cannot push multi-megabyte payloads at a
 * device with a few hundred KB of usable heap.
 * @param {string} text
 * @param {number} max
 */
export function clampText(text, max = 4000) {
  const s = toDeckAscii(text);
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 16))}\n... [truncated]`;
}

/** @param {unknown} value @param {readonly string[]} allowed @param {string} fallback */
export function oneOf(value, allowed, fallback) {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}
