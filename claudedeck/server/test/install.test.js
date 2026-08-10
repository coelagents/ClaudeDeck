import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { HOOK_EVENTS, install, mergeHooks } from '../src/install.js';

describe('mergeHooks', () => {
  it('adds a handler for every event ClaudeDeck listens to', () => {
    const hooks = mergeHooks({}, 'node claudedeck.js hook');
    for (const { event } of HOOK_EVENTS) {
      assert.ok(hooks[event], `${event} should be installed`);
      assert.match(hooks[event][0].hooks[0].command, new RegExp(`hook ${event}$`));
    }
  });

  it('keeps hooks the user already had', () => {
    const existing = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-linter' }] }],
    };
    const hooks = mergeHooks(existing, 'node claudedeck.js hook');
    const commands = hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    assert.ok(commands.includes('my-linter'), 'must not clobber existing hooks');
    assert.equal(commands.length, 2);
  });

  it('replaces a previous ClaudeDeck entry instead of stacking them', () => {
    let hooks = mergeHooks({}, '/old/path/claudedeck.js hook');
    hooks = mergeHooks(hooks, '/new/path/claudedeck.js hook');
    const commands = hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    assert.equal(commands.length, 1);
    assert.match(commands[0], /^\/new\/path/);
  });

  it('only sets a matcher on the events that take one', () => {
    const hooks = mergeHooks({}, 'cmd');
    assert.equal(hooks.PreToolUse[0].matcher, '*');
    assert.equal(hooks.Stop[0].matcher, undefined);
  });

  it('gives PreToolUse and Stop room to wait for a human', () => {
    const hooks = mergeHooks({}, 'cmd');
    assert.ok(hooks.PreToolUse[0].hooks[0].timeout >= 120);
    assert.ok(hooks.Stop[0].hooks[0].timeout >= 120);
  });
});

describe('install', () => {
  it('writes .mcp.json and .claude/settings.json into the project', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedeck-install-'));
    try {
      const result = install({ cwd: dir });
      assert.equal(result.files.length, 2);

      const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
      assert.match(mcp.mcpServers.claudedeck.args[0], /claudedeck\.js$/);
      assert.equal(mcp.mcpServers.claudedeck.args[1], 'mcp');

      const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
      assert.ok(settings.hooks.PreToolUse);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is safe to run twice and preserves unrelated config', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedeck-install-'));
    try {
      fs.writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({ mcpServers: { other: { command: 'x' } } }),
      );
      install({ cwd: dir });
      install({ cwd: dir });

      const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
      assert.ok(mcp.mcpServers.other, 'other MCP servers must survive');
      assert.ok(mcp.mcpServers.claudedeck);

      const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
      assert.equal(settings.hooks.PreToolUse.length, 1, 'reinstalling must not stack hooks');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
