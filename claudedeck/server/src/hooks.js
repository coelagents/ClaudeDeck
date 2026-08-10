/**
 * Claude Code hook handlers.
 *
 * `claudedeck hook <Event>` is wired into .claude/settings.json. Each event is
 * a short-lived process that reads the hook payload on stdin, talks to the hub,
 * and prints a hook result on stdout.
 *
 * Two of these do the heavy lifting for the product:
 *
 *   PreToolUse  - a tool that would normally pop a permission prompt on the
 *                 computer is instead pushed to the T-Deck, which buzzes and
 *                 waits for Allow / Allow-session / Deny.
 *   Stop        - when Claude finishes a turn, anything the user typed on the
 *                 deck is fed back in as the next instruction, so the handheld
 *                 can drive the session without touching the computer.
 */

import { sessionKeyFor, projectTitle } from './ident.js';

/** Tools routed to the deck for approval when no explicit list is configured. */
export const DEFAULT_DECK_TOOLS = [
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'Task',
  'mcp__*',
];

/** @param {string} name @param {string[]} patterns */
export function toolMatches(name, patterns) {
  return patterns.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
    return name === pattern;
  });
}

/**
 * Boil a tool's input down to the one line worth showing on a 40-column screen.
 * @param {string} toolName @param {Record<string, any>} input
 */
export function summarizeToolInput(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = (/** @type {string[]} */ keys) => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  switch (toolName) {
    case 'Bash':
      return pick(['command']);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return pick(['file_path', 'notebook_path', 'path']);
    case 'Glob':
    case 'Grep':
      return pick(['pattern', 'query']);
    case 'WebFetch':
    case 'WebSearch':
      return pick(['url', 'query', 'prompt']);
    case 'Task':
      return pick(['description', 'prompt']);
    default:
      return pick(['command', 'file_path', 'path', 'query', 'url', 'description', 'prompt', 'text']);
  }
}

/**
 * The detail block shown on the permission screen. This is the text the user
 * is actually approving, so it favours completeness over brevity; the deck
 * scrolls it.
 * @param {string} toolName @param {Record<string, any>} input
 */
export function permissionDetail(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  if (toolName === 'Bash') {
    const parts = [String(input.command ?? '')];
    if (input.description) parts.push(`\n(${input.description})`);
    return parts.join('');
  }
  if (toolName === 'Write') {
    const body = String(input.content ?? '');
    return `${input.file_path ?? ''}\n${'-'.repeat(20)}\n${body.slice(0, 600)}`;
  }
  if (toolName === 'Edit') {
    return [
      String(input.file_path ?? ''),
      '--- remove',
      String(input.old_string ?? '').slice(0, 300),
      '+++ add',
      String(input.new_string ?? '').slice(0, 300),
    ].join('\n');
  }
  // Unknown shape: show the JSON, which is at least honest about what is
  // being approved.
  try {
    return JSON.stringify(input, null, 1).slice(0, 900);
  } catch {
    return String(input);
  }
}

/** @param {string} toolName @param {Record<string, any>} input */
export function riskOf(toolName, input) {
  const text = `${toolName} ${summarizeToolInput(toolName, input)}`.toLowerCase();
  if (/\brm\s+-[a-z]*[rf]|\bgit\s+push\b|--force|\bdrop\s+table\b|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\bcurl\b[^|]*\|\s*(ba)?sh/.test(text)) {
    return 'high';
  }
  if (toolName === 'Bash' || toolName === 'Write' || toolName === 'Task') return 'medium';
  return 'low';
}

/** Take the first line, so a 40-column status bar stays one line. */
function firstLine(text, max = 90) {
  const line = String(text ?? '').split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}~` : line;
}

/**
 * Handle one hook event.
 *
 * Returns the object to print on stdout (or `null` to print nothing, which
 * tells Claude Code to carry on with its normal behaviour).
 *
 * @param {string} event
 * @param {Record<string, any>} payload
 * @param {{call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>,
 *          config: import('./config.js').Config}} deps
 * @returns {Promise<Record<string, any> | null>}
 */
export async function runHook(event, payload, deps) {
  const { call, config } = deps;
  const cwd = payload.cwd ?? process.cwd();
  const session = sessionKeyFor(cwd);
  const base = { session };

  // Keep the hub's view of this session fresh on every event; it is cheap and
  // means the deck lists the project even if the MCP server was never loaded.
  const register = () =>
    call('register', {
      id: session,
      cwd,
      title: projectTitle(cwd),
      transcript: payload.transcript_path,
    });

  switch (event) {
    case 'SessionStart': {
      await register();
      await call('set_state', { ...base, status: 'idle', model: payload.model ?? '' });
      await call('log', {
        ...base,
        stream: 'system',
        text: `session start (${payload.source ?? 'startup'}) in ${cwd}`,
      });
      return null;
    }

    case 'UserPromptSubmit': {
      await register();
      await call('set_state', { ...base, status: 'thinking', detail: firstLine(payload.prompt) });
      await call('log', { ...base, stream: 'user', text: String(payload.prompt ?? '') });
      return null;
    }

    case 'PreToolUse': {
      const toolName = String(payload.tool_name ?? 'Tool');
      const input = payload.tool_input ?? {};
      const summary = summarizeToolInput(toolName, input);

      // A STOP pressed on the deck lands here: denying the next tool call is
      // what actually halts a runaway loop.
      const { interrupt } = await call('interrupt_check', base);
      if (interrupt) {
        await call('log', { ...base, stream: 'error', text: 'stopped from ClaudeDeck' });
        await call('set_state', { ...base, status: 'idle' });
        return decision(
          'deny',
          'The user pressed STOP on ClaudeDeck. Do not run any more tools; stop and ask them what to do next.',
        );
      }

      await call('set_state', {
        ...base,
        status: 'tool',
        detail: firstLine(`${toolName}: ${summary}`),
      });

      const deckTools = config.deckTools ?? DEFAULT_DECK_TOOLS;
      const autoAllowed = toolMatches(toolName, config.autoAllowTools ?? []);
      const routed = !autoAllowed && toolMatches(toolName, deckTools);

      if (!routed) {
        // Not ours to decide: log it and let Claude Code's own permission rules
        // apply, so ClaudeDeck never silently widens what is allowed.
        if (config.verbose || !autoAllowed) {
          await call('log', { ...base, stream: 'tool', text: `${toolName} ${summary}`.trim() });
        }
        return null;
      }

      await call('log', { ...base, stream: 'tool', text: `${toolName} ${summary}`.trim() });
      const result = await call(
        'permission',
        {
          ...base,
          tool: toolName,
          ruleKey: toolName,
          title: firstLine(`${toolName}: ${summary}`) || toolName,
          detail: permissionDetail(toolName, input),
          risk: riskOf(toolName, input),
          buzz: 'alert',
        },
        (config.permissionTimeoutMs ?? 120_000) + 30_000,
      );

      if (result.choice === 'allow' || result.choice === 'allow_always') {
        return decision('allow', `Approved on ClaudeDeck (${result.source}).`);
      }
      if (result.choice === 'deny') {
        await call('set_state', { ...base, status: 'idle' });
        return decision(
          'deny',
          `Denied on ClaudeDeck${result.reason ? `: ${result.reason}` : '.'} Do not retry; ask the user how to proceed.`,
        );
      }
      // 'ask': the hub had no answer (deck offline, or nobody responded). Fall
      // through to Claude Code's normal prompt on the computer.
      return decision('ask', result.reason || 'ClaudeDeck did not answer; asking here instead.');
    }

    case 'PostToolUse': {
      const toolName = String(payload.tool_name ?? 'Tool');
      const response = payload.tool_response;
      const failed =
        response && typeof response === 'object' &&
        (response.is_error === true || response.success === false);
      if (failed) {
        await call('log', { ...base, stream: 'error', text: `${toolName} failed` });
      } else if (config.verbose) {
        await call('log', { ...base, stream: 'tool', text: `${toolName} ok` });
      }
      await call('set_state', { ...base, status: 'thinking' });
      return null;
    }

    case 'Notification': {
      const message = String(payload.message ?? 'Claude needs your attention');
      const idle = /waiting for your input|idle/i.test(message);
      await call('notify', {
        ...base,
        text: message,
        level: 'warn',
        buzz: idle ? 'chirp' : 'alert',
      });
      await call('set_state', { ...base, status: 'waiting' });
      return null;
    }

    case 'Stop':
    case 'SubagentStop': {
      // Anything the deck queued while Claude was working becomes the next
      // instruction rather than being lost at the end of the turn.
      const { messages } = await call('poll', base);
      const queued = collectPrompts(messages);
      if (queued) {
        await call('set_state', { ...base, status: 'thinking', detail: firstLine(queued) });
        return { decision: 'block', reason: fromDeck(queued) };
      }

      if (event === 'SubagentStop') return null;

      await call('set_state', { ...base, status: 'idle', detail: '' });
      await call('notify', { ...base, text: 'Turn complete', level: 'done', buzz: 'done' });

      // "Hold session" keeps the turn open so the deck can send the next
      // instruction without the session ending. Never re-enter it from inside
      // a stop hook continuation, so a quiet deck cannot spin the session.
      const holdMs = Number(config.holdTimeoutMs ?? 0);
      if (holdMs > 0 && !payload.stop_hook_active) {
        const status = await call('status', {});
        const me = status.sessions?.find((/** @type {any} */ s) => s.id === session);
        if (me?.hold && status.deviceCount > 0) {
          await call('set_state', { ...base, status: 'waiting', detail: 'holding for ClaudeDeck' });
          const waited = await call('wait', { ...base, timeoutMs: holdMs }, holdMs + 30_000);
          const next = collectPrompts(waited.messages);
          if (next) {
            await call('set_state', { ...base, status: 'thinking', detail: firstLine(next) });
            return { decision: 'block', reason: fromDeck(next) };
          }
          await call('set_state', { ...base, status: 'idle', detail: '' });
        }
      }
      return null;
    }

    case 'SessionEnd': {
      await call('set_state', { ...base, status: 'idle', detail: '' });
      await call('log', { ...base, stream: 'system', text: `session end (${payload.reason ?? 'exit'})` });
      return null;
    }

    case 'PreCompact': {
      await call('log', { ...base, stream: 'system', text: 'compacting conversation...' });
      return null;
    }

    default:
      return null;
  }
}

/** @param {{kind: string, text: string}[]} messages */
function collectPrompts(messages) {
  return (messages ?? [])
    .filter((m) => m.kind === 'prompt' && m.text)
    .map((m) => m.text)
    .join('\n\n');
}

/** @param {string} text */
function fromDeck(text) {
  return `The user sent this from ClaudeDeck, treat it as their next instruction:\n\n${text}`;
}

/** @param {'allow' | 'deny' | 'ask'} permissionDecision @param {string} reason */
function decision(permissionDecision, reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision,
      permissionDecisionReason: reason,
    },
  };
}
