/**
 * Session identity.
 *
 * The MCP server and the hook handlers are separate processes that must agree
 * on which hub session they are talking about. Claude Code gives hooks a
 * `session_id` but gives the MCP server nothing, so both sides derive the key
 * from the one thing they always share: the working directory. That also gives
 * the deck a stable, human-meaningful entry per project rather than a new one
 * for every restart.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

/** @param {string} [cwd] */
export function sessionKeyFor(cwd = process.cwd()) {
  const normalized = path.resolve(cwd);
  return `p${createHash('sha1').update(normalized).digest('hex').slice(0, 8)}`;
}

/** @param {string} [cwd] */
export function projectTitle(cwd = process.cwd()) {
  return path.basename(path.resolve(cwd)) || '/';
}
