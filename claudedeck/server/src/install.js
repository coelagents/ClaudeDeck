/**
 * `claudedeck install` — wire ClaudeDeck into a project (or the user's global
 * config) by adding the MCP server entry and the hook commands.
 *
 * Existing configuration is merged, never clobbered: only entries that point at
 * claudedeck itself are replaced, so re-running install is safe and upgrades
 * the paths in place.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLI_PATH = path.resolve(HERE, '..', 'bin', 'claudedeck.js');

/** Hook events ClaudeDeck listens to, and how long each may block. */
export const HOOK_EVENTS = [
  { event: 'SessionStart', timeout: 10, matcher: null },
  { event: 'UserPromptSubmit', timeout: 10, matcher: null },
  { event: 'PreToolUse', timeout: 300, matcher: '*' },
  { event: 'PostToolUse', timeout: 10, matcher: '*' },
  { event: 'Notification', timeout: 10, matcher: null },
  { event: 'Stop', timeout: 900, matcher: null },
  { event: 'SubagentStop', timeout: 30, matcher: null },
  { event: 'SessionEnd', timeout: 10, matcher: null },
];

/** @param {string} file */
function readJson(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
    throw new Error(`could not read ${file}: ${String(error)}`);
  }
}

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** @param {any} entry */
function isClaudeDeckHook(entry) {
  const commands = Array.isArray(entry?.hooks) ? entry.hooks : [];
  return commands.some((/** @type {any} */ h) => String(h?.command ?? '').includes('claudedeck'));
}

/**
 * Build the `hooks` block, preserving any hooks the user already had.
 * @param {Record<string, any>} existing
 * @param {string} command
 */
export function mergeHooks(existing, command) {
  /** @type {Record<string, any[]>} */
  const hooks = { ...(existing ?? {}) };
  for (const { event, timeout, matcher } of HOOK_EVENTS) {
    const kept = (Array.isArray(hooks[event]) ? hooks[event] : []).filter(
      (entry) => !isClaudeDeckHook(entry),
    );
    /** @type {Record<string, any>} */
    const entry = { hooks: [{ type: 'command', command: `${command} ${event}`, timeout }] };
    if (matcher) entry.matcher = matcher;
    hooks[event] = [...kept, entry];
  }
  return hooks;
}

/**
 * @param {{global?: boolean, cwd?: string}} options
 * @returns {{messages: string[], files: string[]}}
 */
export function install(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const messages = [];
  const files = [];

  const nodeBin = process.execPath;
  const hookCommand = `${JSON.stringify(nodeBin)} ${JSON.stringify(CLI_PATH)} hook`;

  // 1. MCP server registration.
  const mcpFile = options.global
    ? path.join(os.homedir(), '.claude.json')
    : path.join(cwd, '.mcp.json');
  const mcpConfig = readJson(mcpFile);
  mcpConfig.mcpServers = { ...(mcpConfig.mcpServers ?? {}) };
  mcpConfig.mcpServers.claudedeck = {
    command: nodeBin,
    args: [CLI_PATH, 'mcp'],
  };
  writeJson(mcpFile, mcpConfig);
  files.push(mcpFile);
  messages.push(`registered MCP server 'claudedeck' in ${mcpFile}`);

  // 2. Hooks.
  const settingsFile = options.global
    ? path.join(os.homedir(), '.claude', 'settings.json')
    : path.join(cwd, '.claude', 'settings.json');
  const settings = readJson(settingsFile);
  settings.hooks = mergeHooks(settings.hooks, hookCommand);
  writeJson(settingsFile, settings);
  files.push(settingsFile);
  messages.push(`installed ${HOOK_EVENTS.length} hooks in ${settingsFile}`);

  messages.push('');
  messages.push('Next: flash the firmware, join the deck to your WiFi, and start Claude Code.');
  messages.push("Check the link with 'claudedeck status'.");

  return { messages, files };
}
