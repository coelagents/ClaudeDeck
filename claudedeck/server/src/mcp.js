/**
 * The ClaudeDeck MCP server.
 *
 * Speaks JSON-RPC 2.0 over stdio (newline-delimited, per the MCP stdio
 * transport) with no SDK dependency, so `claudedeck` runs from a bare checkout.
 *
 * The tools here are the half of the product Claude drives deliberately:
 * pushing status to the deck, asking the human a question, requesting sign-off
 * on a plan, and collecting whatever the human typed on the deck. The other
 * half — intercepting real tool-permission prompts — lives in hooks.js.
 */

import { sessionKeyFor, projectTitle } from './ident.js';

export const SERVER_NAME = 'claudedeck';
export const SERVER_VERSION = '1.0.0';

/** Protocol revisions we know how to speak; we echo the client's if listed. */
const KNOWN_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

const INSTRUCTIONS = [
  'ClaudeDeck mirrors this session onto a LilyGo T-Deck Plus handheld and lets',
  'the user drive it from there.',
  '',
  'Use deck_log to narrate what you are doing so the handheld stays in sync,',
  'deck_notify (which sounds the buzzer) when you need attention, deck_ask when',
  'you need a typed answer, and deck_ask_permission before anything destructive',
  'or irreversible. Call deck_poll_messages when you want to know whether the',
  'user has sent instructions from the handheld, and deck_wait_for_message when',
  'you have nothing left to do and want to wait for them.',
].join('\n');

/**
 * @typedef {{name: string, title: string, description: string,
 *            inputSchema: Record<string, unknown>,
 *            run: (args: Record<string, any>, ctx: ToolContext) => Promise<string>}} ToolDef
 * @typedef {{call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>,
 *            session: string, cwd: string}} ToolContext
 */

/** @param {number | undefined} value @param {number} fallback @param {number} max */
function timeout(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(1000, Math.round(n)), max);
}

/** @type {ToolDef[]} */
export const TOOLS = [
  {
    name: 'deck_log',
    title: 'Write to the ClaudeDeck terminal',
    description:
      'Append a line to the terminal on the connected T-Deck Plus. Use this to narrate ' +
      'progress so the handheld shows what this session is doing. Silent: no buzzer.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to display. Newlines are preserved.' },
        stream: {
          type: 'string',
          enum: ['assistant', 'user', 'tool', 'system', 'error'],
          description:
            "Line style on the deck: assistant (plain), user ('> '), tool ('$ '), " +
            "system ('# '), error ('! '). Defaults to assistant.",
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const result = await ctx.call('log', {
        session: ctx.session,
        stream: args.stream ?? 'assistant',
        text: String(args.text ?? ''),
      });
      return result.devices > 0
        ? `Displayed on ${result.devices} deck(s).`
        : 'Buffered: no deck is currently connected.';
    },
  },

  {
    name: 'deck_notify',
    title: 'Alert the user on ClaudeDeck',
    description:
      'Show a notification on the T-Deck Plus and sound its buzzer. Use when you need ' +
      'the user to look at the handheld: a long task finished, you are blocked, or ' +
      'something failed.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Short message, one or two lines.' },
        level: { type: 'string', enum: ['info', 'warn', 'error', 'done'], description: 'Defaults to info.' },
        buzz: {
          type: 'string',
          enum: ['none', 'beep', 'chirp', 'alert', 'error', 'done'],
          description: 'Buzzer pattern. Defaults to beep. Use alert sparingly.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const result = await ctx.call('notify', {
        session: ctx.session,
        text: String(args.text ?? ''),
        level: args.level,
        buzz: args.buzz,
      });
      return result.delivered
        ? 'Notification delivered and buzzer sounded.'
        : 'No deck connected; the message was written to the terminal buffer only.';
    },
  },

  {
    name: 'deck_ask_permission',
    title: 'Request approval on ClaudeDeck',
    description:
      'Ask the user to approve an action from the T-Deck Plus. The handheld buzzes and ' +
      'shows Allow once / Allow for session / Deny, and this call blocks until they ' +
      'choose or it times out. Use before destructive or irreversible actions. ' +
      'If the answer is deny, do not proceed.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One-line summary of what you want to do.' },
        detail: { type: 'string', description: 'The exact command, diff, or specifics being approved.' },
        tool: { type: 'string', description: 'Short label for the kind of action, e.g. Bash or Deploy.' },
        risk: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Defaults to medium.' },
        timeoutMs: { type: 'integer', description: 'How long to wait, 1s-10min. Defaults to the server setting.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const result = await ctx.call(
        'permission',
        {
          session: ctx.session,
          tool: args.tool ?? 'Action',
          title: String(args.title ?? ''),
          detail: String(args.detail ?? ''),
          risk: args.risk,
          timeoutMs: timeout(args.timeoutMs, 0, 10 * 60_000) || undefined,
        },
        15 * 60_000,
      );
      switch (result.choice) {
        case 'allow':
          return `APPROVED (${result.source}). ${result.reason || ''}`.trim();
        case 'allow_always':
          return 'APPROVED for the rest of this session. Similar actions will not be asked again.';
        case 'deny':
          return `DENIED by the user${result.reason ? `: ${result.reason}` : ''}. Do not proceed; ask what to do instead.`;
        default:
          return (
            `NO ANSWER from the deck (${result.source}: ${result.reason}). ` +
            'Treat this as "not approved" and confirm with the user another way.'
          );
      }
    },
  },

  {
    name: 'deck_ask',
    title: 'Ask the user a question on ClaudeDeck',
    description:
      'Put a question on the T-Deck Plus and wait for the user to type an answer on its ' +
      'keyboard. Blocks until they answer, cancel, or it times out.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to show. Keep it short.' },
        placeholder: { type: 'string', description: 'Hint text for the input field.' },
        timeoutMs: { type: 'integer', description: 'How long to wait, up to 15 minutes.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const result = await ctx.call(
        'ask',
        {
          session: ctx.session,
          title: String(args.question ?? ''),
          placeholder: args.placeholder,
          timeoutMs: timeout(args.timeoutMs, 0, 15 * 60_000) || undefined,
        },
        20 * 60_000,
      );
      if (result.cancelled) {
        return result.source === 'offline'
          ? 'No deck connected, so the question was not asked. Ask in the chat instead.'
          : 'The user dismissed the question without answering.';
      }
      return `The user answered on ClaudeDeck: ${result.text}`;
    },
  },

  {
    name: 'deck_poll_messages',
    title: 'Collect pending ClaudeDeck input',
    description:
      'Return anything the user has typed or pressed on the T-Deck Plus since the last ' +
      'check, without waiting. Includes STOP requests. Call this periodically during ' +
      'long work so the user can steer you mid-task.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const result = await ctx.call('poll', { session: ctx.session });
      return describeInbox(result.messages);
    },
  },

  {
    name: 'deck_wait_for_message',
    title: 'Wait for the user on ClaudeDeck',
    description:
      'Block until the user sends something from the T-Deck Plus, or the timeout ' +
      'expires. Use when you have finished your work and want to hand control to the ' +
      'handheld instead of ending the turn.',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutMs: { type: 'integer', description: 'How long to wait, up to 30 minutes. Defaults to 5 minutes.' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const ms = timeout(args.timeoutMs, 5 * 60_000, 30 * 60_000);
      const result = await ctx.call('wait', { session: ctx.session, timeoutMs: ms }, ms + 30_000);
      if (!result.messages.length) {
        return `No input from ClaudeDeck within ${Math.round(ms / 1000)}s.`;
      }
      return describeInbox(result.messages);
    },
  },

  {
    name: 'deck_set_state',
    title: 'Update the ClaudeDeck status bar',
    description:
      'Set what the handheld shows in its status bar for this session: current activity, ' +
      'a short task title, and a detail line.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['idle', 'thinking', 'tool', 'waiting', 'error'],
          description: 'Current activity.',
        },
        title: { type: 'string', description: 'Short task title, e.g. "refactor auth".' },
        detail: { type: 'string', description: 'One-line detail, e.g. the file being edited.' },
        model: { type: 'string', description: 'Model name to display.' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const summary = await ctx.call('set_state', {
        session: ctx.session,
        status: args.status,
        title: args.title,
        detail: args.detail,
        model: args.model,
      });
      return `Deck status: ${summary.status}${summary.title ? ` - ${summary.title}` : ''}`;
    },
  },

  {
    name: 'deck_status',
    title: 'Check ClaudeDeck connectivity',
    description:
      'Report whether a T-Deck Plus is connected, what sessions the hub knows about, and ' +
      'whether anything is waiting for a human. Use this before relying on the other ' +
      'deck_ tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const status = await ctx.call('status', {});
      const lines = [
        status.deviceCount > 0
          ? `${status.deviceCount} deck connected: ${status.devices
              .map((/** @type {any} */ d) => `${d.name ?? 'T-Deck'} (${d.address})`)
              .join(', ')}`
          : 'No deck connected. deck_notify/deck_log still buffer; deck_ask returns immediately.',
        `Hub uptime ${status.uptime}s, ${status.sessions.length} session(s), ${status.pending.length} awaiting a human.`,
        `This session: ${ctx.session} (${ctx.cwd})`,
      ];
      return lines.join('\n');
    },
  },
];

/** @param {{kind: string, text: string, at: number}[]} messages */
function describeInbox(messages) {
  if (!messages?.length) return 'Nothing pending from ClaudeDeck.';
  const parts = [];
  const stop = messages.find((m) => m.kind === 'interrupt');
  if (stop) {
    parts.push('STOP was pressed on ClaudeDeck. Halt what you are doing and await instructions.');
  }
  for (const message of messages) {
    if (message.kind === 'prompt') parts.push(`Message from ClaudeDeck: ${message.text}`);
  }
  return parts.length ? parts.join('\n') : 'Nothing actionable from ClaudeDeck.';
}

/**
 * Run the MCP server against a pair of streams.
 *
 * @param {{call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>}} transport
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, cwd?: string}} [io]
 */
export function createMcpServer(transport, io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const cwd = io.cwd ?? process.cwd();

  /** @type {ToolContext} */
  const ctx = { call: transport.call, session: sessionKeyFor(cwd), cwd };
  const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

  let buffer = '';
  let closed = false;

  /** @param {Record<string, unknown>} message */
  function write(message) {
    if (closed) return;
    output.write(`${JSON.stringify(message)}\n`);
  }

  /** @param {string | number} id @param {unknown} result */
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });

  /** @param {string | number | null} id @param {number} code @param {string} message */
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  /** @param {any} request */
  async function dispatch(request) {
    const { id, method, params } = request;
    const isNotification = id === undefined || id === null;

    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        reply(id, {
          protocolVersion: KNOWN_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        });
        // Announce the session so the deck lists this project even before the
        // first tool call.
        transport
          .call('register', { id: ctx.session, cwd, title: projectTitle(cwd) })
          .catch(() => {});
        return;
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return;

      case 'ping':
        if (!isNotification) reply(id, {});
        return;

      case 'tools/list':
        reply(id, {
          tools: TOOLS.map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        });
        return;

      case 'tools/call': {
        const tool = byName.get(String(params?.name));
        if (!tool) {
          fail(id, -32602, `unknown tool '${String(params?.name)}'`);
          return;
        }
        try {
          const text = await tool.run(params?.arguments ?? {}, ctx);
          reply(id, { content: [{ type: 'text', text }] });
        } catch (err) {
          reply(id, {
            content: [
              {
                type: 'text',
                text: `ClaudeDeck error: ${String(/** @type {Error} */ (err)?.message ?? err)}`,
              },
            ],
            isError: true,
          });
        }
        return;
      }

      case 'resources/list':
        reply(id, { resources: [] });
        return;
      case 'prompts/list':
        reply(id, { prompts: [] });
        return;

      default:
        if (!isNotification) fail(id, -32601, `method '${String(method)}' is not supported`);
    }
  }

  /** @param {string} line */
  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch {
      // JSON-RPC says a parse error is reported against a null id, since the
      // real one could not be recovered.
      fail(null, -32700, 'parse error');
      return;
    }
    if (Array.isArray(request)) {
      for (const item of request) void dispatch(item);
      return;
    }
    void dispatch(request);
  }

  input.setEncoding?.('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
    }
  });

  return {
    ctx,
    /** Resolves when stdin closes, i.e. when Claude Code shuts the server down. */
    done: new Promise((resolve) => {
      input.on('end', () => {
        closed = true;
        resolve(undefined);
      });
      input.on('close', () => {
        closed = true;
        resolve(undefined);
      });
    }),
  };
}
