/**
 * Configuration, resolved from (lowest to highest precedence):
 *   built-in defaults -> ~/.claudedeck/config.json -> CLAUDEDECK_* env vars.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_PORT, DISCOVERY_PORT } from './protocol.js';

export const CONFIG_DIR =
  process.env.CLAUDEDECK_HOME ?? path.join(os.homedir(), '.claudedeck');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

export const DEFAULTS = {
  /** Interface the hub binds to. 0.0.0.0 so the device on your LAN can reach it. */
  host: '0.0.0.0',
  port: DEFAULT_PORT,
  /** Shared secret the device must present. Empty disables auth. */
  token: '',
  /** Answer UDP discovery probes so the device finds the hub without config. */
  discovery: true,
  discoveryPort: DISCOVERY_PORT,
  /** How long a permission request waits for the deck before giving up. */
  permissionTimeoutMs: 120_000,
  /** What to do with a permission request when no deck is connected. */
  offlinePolicy: /** @type {'ask' | 'allow' | 'deny'} */ ('ask'),
  /** Default answer when the deck is connected but nobody responds in time. */
  timeoutPolicy: /** @type {'ask' | 'allow' | 'deny'} */ ('ask'),
  /** How long `deck_ask` waits for the user to type an answer. */
  askTimeoutMs: 300_000,
  /**
   * "Hold session": when Claude finishes a turn and the deck has HOLD enabled,
   * keep the turn open this long waiting for the next prompt from the deck.
   * Only engages when the user turns HOLD on from the deck menu; 0 disables it
   * outright.
   */
  holdTimeoutMs: 180_000,
  /**
   * Tool names whose permission prompt is routed to the deck. `*` at the end of
   * an entry is a prefix wildcard; a bare `*` routes everything.
   */
  deckTools: /** @type {string[]} */ ([
    'Bash',
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'WebFetch',
    'Task',
    'mcp__*',
  ]),
  /**
   * Tools that are never routed to the deck. These fall through to Claude
   * Code's own permission rules; ClaudeDeck never auto-approves them itself.
   */
  autoAllowTools: /** @type {string[]} */ (['Read', 'Glob', 'Grep', 'TodoWrite', 'NotebookRead']),
  /** Log every hook/tool event to the deck terminal. */
  verbose: false,
};

/** @typedef {typeof DEFAULTS} Config */

/** @param {string} value @param {number} fallback */
function intOr(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** @param {string} value */
function boolOf(value) {
  return !/^(0|false|no|off)$/i.test(value.trim());
}

/** @returns {Config} */
export function loadConfig() {
  /** @type {Config} */
  const config = { ...DEFAULTS };

  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const key of Object.keys(DEFAULTS)) {
        if (parsed[key] !== undefined) config[key] = parsed[key];
      }
    }
  } catch (err) {
    // A missing config file is the normal case. Anything else is worth saying
    // out loud, but never fatal: the defaults are always usable.
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
      process.stderr.write(`claudedeck: ignoring ${CONFIG_PATH}: ${String(err)}\n`);
    }
  }

  const env = process.env;
  if (env.CLAUDEDECK_HOST) config.host = env.CLAUDEDECK_HOST;
  if (env.CLAUDEDECK_PORT) config.port = intOr(env.CLAUDEDECK_PORT, config.port);
  if (env.CLAUDEDECK_TOKEN) config.token = env.CLAUDEDECK_TOKEN;
  if (env.CLAUDEDECK_DISCOVERY) config.discovery = boolOf(env.CLAUDEDECK_DISCOVERY);
  if (env.CLAUDEDECK_PERMISSION_TIMEOUT_MS) {
    config.permissionTimeoutMs = intOr(env.CLAUDEDECK_PERMISSION_TIMEOUT_MS, config.permissionTimeoutMs);
  }
  if (env.CLAUDEDECK_OFFLINE_POLICY) {
    config.offlinePolicy = /** @type {any} */ (env.CLAUDEDECK_OFFLINE_POLICY);
  }
  if (env.CLAUDEDECK_TIMEOUT_POLICY) {
    config.timeoutPolicy = /** @type {any} */ (env.CLAUDEDECK_TIMEOUT_POLICY);
  }
  if (env.CLAUDEDECK_HOLD_TIMEOUT_MS) {
    config.holdTimeoutMs = intOr(env.CLAUDEDECK_HOLD_TIMEOUT_MS, config.holdTimeoutMs);
  }
  if (env.CLAUDEDECK_AUTO_ALLOW) {
    config.autoAllowTools = env.CLAUDEDECK_AUTO_ALLOW.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.CLAUDEDECK_DECK_TOOLS) {
    config.deckTools = env.CLAUDEDECK_DECK_TOOLS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.CLAUDEDECK_VERBOSE) config.verbose = boolOf(env.CLAUDEDECK_VERBOSE);

  return config;
}

/** @param {Partial<Config>} patch */
export function saveConfig(patch) {
  const current = loadConfig();
  const next = { ...current, ...patch };
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}
