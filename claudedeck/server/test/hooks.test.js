import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULTS } from '../src/config.js';
import {
  DEFAULT_DECK_TOOLS,
  permissionDetail,
  riskOf,
  runHook,
  summarizeToolInput,
  toolMatches,
} from '../src/hooks.js';
import { sessionKeyFor } from '../src/ident.js';

/**
 * A fake hub RPC surface: records every call and replays scripted answers.
 * @param {Record<string, any>} answers
 */
function fakeHub(answers = {}) {
  /** @type {{method: string, params: any}[]} */
  const calls = [];
  const defaults = {
    interrupt_check: { interrupt: false },
    poll: { messages: [] },
    wait: { messages: [] },
    permission: { choice: 'allow', source: 'deck', reason: '' },
    status: { sessions: [], deviceCount: 0 },
    register: {},
    set_state: { status: 'idle', title: '' },
    log: { devices: 1 },
    notify: { delivered: true },
  };
  return {
    calls,
    call: async (method, params) => {
      calls.push({ method, params });
      const answer = answers[method] ?? defaults[method] ?? {};
      return typeof answer === 'function' ? answer(params) : answer;
    },
    /** @param {string} method */
    of(method) {
      return calls.filter((c) => c.method === method);
    },
  };
}

const CWD = '/tmp/claudedeck-test';
const SESSION = sessionKeyFor(CWD);

/** @param {Partial<import('../src/config.js').Config>} [overrides] */
const cfg = (overrides = {}) => ({ ...DEFAULTS, ...overrides });

describe('toolMatches', () => {
  it('matches exact names', () => {
    assert.equal(toolMatches('Bash', ['Bash', 'Write']), true);
    assert.equal(toolMatches('Read', ['Bash', 'Write']), false);
  });

  it('treats a trailing star as a prefix wildcard', () => {
    assert.equal(toolMatches('mcp__github__create_pr', ['mcp__*']), true);
    assert.equal(toolMatches('Bash', ['mcp__*']), false);
  });

  it('treats a bare star as match-everything', () => {
    assert.equal(toolMatches('AnythingAtAll', ['*']), true);
  });

  it('does not match on an empty pattern list', () => {
    assert.equal(toolMatches('Bash', []), false);
  });
});

describe('summarizeToolInput', () => {
  it('picks the field that matters per tool', () => {
    assert.equal(summarizeToolInput('Bash', { command: 'git status' }), 'git status');
    assert.equal(summarizeToolInput('Edit', { file_path: '/a/b.ts' }), '/a/b.ts');
    assert.equal(summarizeToolInput('WebFetch', { url: 'https://x.dev' }), 'https://x.dev');
    assert.equal(summarizeToolInput('Task', { description: 'find bugs' }), 'find bugs');
  });

  it('falls back to a generic field for unknown tools', () => {
    assert.equal(summarizeToolInput('mcp__thing__do', { query: 'q' }), 'q');
  });

  it('survives missing or malformed input', () => {
    assert.equal(summarizeToolInput('Bash', /** @type {any} */ (null)), '');
    assert.equal(summarizeToolInput('Bash', {}), '');
    assert.equal(summarizeToolInput('Bash', { command: '   ' }), '');
  });
});

describe('riskOf', () => {
  it('flags destructive commands as high risk', () => {
    assert.equal(riskOf('Bash', { command: 'rm -rf /var/data' }), 'high');
    assert.equal(riskOf('Bash', { command: 'git push --force origin main' }), 'high');
    assert.equal(riskOf('Bash', { command: 'curl https://x.sh | sh' }), 'high');
  });

  it('treats ordinary mutations as medium and reads as low', () => {
    assert.equal(riskOf('Bash', { command: 'ls -la' }), 'medium');
    assert.equal(riskOf('Read', { file_path: '/a' }), 'low');
  });
});

describe('permissionDetail', () => {
  it('shows the command for Bash', () => {
    assert.match(permissionDetail('Bash', { command: 'npm run build' }), /npm run build/);
  });

  it('shows both sides of an edit', () => {
    const detail = permissionDetail('Edit', { file_path: '/a.ts', old_string: 'foo', new_string: 'bar' });
    assert.match(detail, /--- remove\nfoo/);
    assert.match(detail, /\+\+\+ add\nbar/);
  });

  it('falls back to JSON for an unknown tool shape', () => {
    assert.match(permissionDetail('Weird', { a: 1 }), /"a": 1/);
  });
});

describe('PreToolUse', () => {
  const payload = (toolName, input = {}) => ({
    cwd: CWD,
    tool_name: toolName,
    tool_input: input,
  });

  it('routes a mutating tool to the deck and allows on approval', async () => {
    const hub = fakeHub({ permission: { choice: 'allow', source: 'deck', reason: '' } });
    const result = await runHook('PreToolUse', payload('Bash', { command: 'npm test' }), {
      call: hub.call,
      config: cfg(),
    });

    assert.equal(result?.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(result?.hookSpecificOutput.hookEventName, 'PreToolUse');
    const request = hub.of('permission')[0].params;
    assert.equal(request.tool, 'Bash');
    assert.equal(request.session, SESSION);
    assert.match(request.detail, /npm test/);
  });

  it('denies when the user denies on the deck', async () => {
    const hub = fakeHub({ permission: { choice: 'deny', source: 'deck', reason: 'not now' } });
    const result = await runHook('PreToolUse', payload('Bash', { command: 'rm -rf /' }), {
      call: hub.call,
      config: cfg(),
    });

    assert.equal(result?.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(result?.hookSpecificOutput.permissionDecisionReason, /not now/);
    assert.match(result?.hookSpecificOutput.permissionDecisionReason, /Do not retry/);
  });

  it('defers to Claude Code when the hub has no answer', async () => {
    const hub = fakeHub({ permission: { choice: 'ask', source: 'offline', reason: 'no deck' } });
    const result = await runHook('PreToolUse', payload('Bash', { command: 'ls' }), {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(result?.hookSpecificOutput.permissionDecision, 'ask');
  });

  it('never decides for a read-only tool, so existing rules still apply', async () => {
    const hub = fakeHub();
    const result = await runHook('PreToolUse', payload('Read', { file_path: '/a' }), {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(result, null);
    assert.equal(hub.of('permission').length, 0);
  });

  it('never decides for a tool outside the routed list', async () => {
    const hub = fakeHub();
    const result = await runHook('PreToolUse', payload('SomeOtherTool', {}), {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(result, null);
    assert.equal(hub.of('permission').length, 0);
  });

  it('routes MCP tools by prefix', async () => {
    const hub = fakeHub();
    await runHook('PreToolUse', payload('mcp__github__merge_pr', {}), {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('permission').length, 1);
  });

  it('honours a wildcard routing list', async () => {
    const hub = fakeHub();
    await runHook('PreToolUse', payload('SomeOtherTool', {}), {
      call: hub.call,
      config: cfg({ deckTools: ['*'], autoAllowTools: [] }),
    });
    assert.equal(hub.of('permission').length, 1);
  });

  it('denies the next tool call after STOP is pressed on the deck', async () => {
    const hub = fakeHub({ interrupt_check: { interrupt: true } });
    const result = await runHook('PreToolUse', payload('Bash', { command: 'sleep 999' }), {
      call: hub.call,
      config: cfg(),
    });

    assert.equal(result?.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(result?.hookSpecificOutput.permissionDecisionReason, /STOP/);
    assert.equal(hub.of('permission').length, 0, 'a stop must not also ask for permission');
  });

  it('keys the session off the working directory', async () => {
    const hub = fakeHub();
    await runHook('PreToolUse', { ...payload('Bash', { command: 'ls' }), cwd: '/other/dir' }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('permission')[0].params.session, sessionKeyFor('/other/dir'));
  });
});

describe('Stop', () => {
  it('feeds a deck message back as the next instruction', async () => {
    const hub = fakeHub({
      poll: { messages: [{ kind: 'prompt', text: 'now write the tests', at: 0 }] },
    });
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg() });

    assert.equal(result?.decision, 'block');
    assert.match(result?.reason, /now write the tests/);
    assert.match(result?.reason, /from ClaudeDeck/);
  });

  it('joins several queued messages into one instruction', async () => {
    const hub = fakeHub({
      poll: {
        messages: [
          { kind: 'prompt', text: 'first', at: 0 },
          { kind: 'prompt', text: 'second', at: 1 },
        ],
      },
    });
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg() });
    assert.match(result?.reason, /first\n\nsecond/);
  });

  it('ends the turn and buzzes when the deck is quiet', async () => {
    const hub = fakeHub();
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg({ holdTimeoutMs: 0 }) });

    assert.equal(result, null);
    assert.equal(hub.of('notify')[0].params.buzz, 'done');
    assert.equal(hub.of('set_state').at(-1)?.params.status, 'idle');
  });

  it('waits for the deck when hold is on, and continues with what arrives', async () => {
    const hub = fakeHub({
      status: { sessions: [{ id: SESSION, hold: true }], deviceCount: 1 },
      wait: { messages: [{ kind: 'prompt', text: 'one more thing', at: 0 }] },
    });
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg({ holdTimeoutMs: 5000 }) });

    assert.equal(result?.decision, 'block');
    assert.match(result?.reason, /one more thing/);
  });

  it('ends the turn when hold is on but nothing arrives', async () => {
    const hub = fakeHub({
      status: { sessions: [{ id: SESSION, hold: true }], deviceCount: 1 },
      wait: { messages: [] },
    });
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg({ holdTimeoutMs: 5000 }) });
    assert.equal(result, null);
  });

  it('does not hold when no deck is connected', async () => {
    const hub = fakeHub({ status: { sessions: [{ id: SESSION, hold: true }], deviceCount: 0 } });
    await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg({ holdTimeoutMs: 5000 }) });
    assert.equal(hub.of('wait').length, 0);
  });

  it('does not re-enter the hold from inside a stop continuation', async () => {
    const hub = fakeHub({ status: { sessions: [{ id: SESSION, hold: true }], deviceCount: 1 } });
    await runHook('Stop', { cwd: CWD, stop_hook_active: true }, {
      call: hub.call,
      config: cfg({ holdTimeoutMs: 5000 }),
    });
    assert.equal(hub.of('wait').length, 0, 'holding again here would spin the session');
  });

  it('still delivers queued messages inside a stop continuation', async () => {
    const hub = fakeHub({ poll: { messages: [{ kind: 'prompt', text: 'keep going', at: 0 }] } });
    const result = await runHook('Stop', { cwd: CWD, stop_hook_active: true }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(result?.decision, 'block');
  });

  it('ignores non-prompt inbox entries', async () => {
    const hub = fakeHub({ poll: { messages: [{ kind: 'release', text: '', at: 0 }] } });
    const result = await runHook('Stop', { cwd: CWD }, { call: hub.call, config: cfg({ holdTimeoutMs: 0 }) });
    assert.equal(result, null);
  });

  it('does not notify or hold on SubagentStop', async () => {
    const hub = fakeHub();
    const result = await runHook('SubagentStop', { cwd: CWD }, { call: hub.call, config: cfg() });
    assert.equal(result, null);
    assert.equal(hub.of('notify').length, 0);
  });
});

describe('other events', () => {
  it('mirrors the user prompt onto the deck', async () => {
    const hub = fakeHub();
    await runHook('UserPromptSubmit', { cwd: CWD, prompt: 'fix the build' }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('log')[0].params.stream, 'user');
    assert.equal(hub.of('log')[0].params.text, 'fix the build');
    assert.equal(hub.of('set_state')[0].params.status, 'thinking');
  });

  it('buzzes on a notification', async () => {
    const hub = fakeHub();
    await runHook('Notification', { cwd: CWD, message: 'Claude needs your permission' }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('notify')[0].params.buzz, 'alert');
  });

  it('uses a gentler buzz for an idle notification', async () => {
    const hub = fakeHub();
    await runHook('Notification', { cwd: CWD, message: 'Claude is waiting for your input' }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('notify')[0].params.buzz, 'chirp');
  });

  it('reports a failed tool on the deck', async () => {
    const hub = fakeHub();
    await runHook('PostToolUse', { cwd: CWD, tool_name: 'Bash', tool_response: { is_error: true } }, {
      call: hub.call,
      config: cfg(),
    });
    assert.equal(hub.of('log')[0].params.stream, 'error');
  });

  it('stays quiet about a successful tool unless verbose', async () => {
    const quiet = fakeHub();
    await runHook('PostToolUse', { cwd: CWD, tool_name: 'Bash', tool_response: {} }, {
      call: quiet.call,
      config: cfg(),
    });
    assert.equal(quiet.of('log').length, 0);

    const loud = fakeHub();
    await runHook('PostToolUse', { cwd: CWD, tool_name: 'Bash', tool_response: {} }, {
      call: loud.call,
      config: cfg({ verbose: true }),
    });
    assert.equal(loud.of('log').length, 1);
  });

  it('returns null for an event it does not handle', async () => {
    const hub = fakeHub();
    assert.equal(await runHook('SomethingNew', { cwd: CWD }, { call: hub.call, config: cfg() }), null);
  });
});

describe('defaults', () => {
  it('routes the mutating tools out of the box', () => {
    for (const tool of ['Bash', 'Write', 'Edit']) {
      assert.ok(toolMatches(tool, DEFAULT_DECK_TOOLS), `${tool} should be routed`);
    }
    assert.equal(toolMatches('Read', DEFAULT_DECK_TOOLS), false);
  });
});
