import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_OPEN_TOOL_CALLS, ToolCalls, riskRequest } from '../../src/coordinator/tool-calls.ts';
import type { AttentionSignal } from '../../src/protocol/inbox.ts';
import { classifyRisk } from '../../src/protocol/risk.ts';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hangar-toolcalls-')));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = path.join(root, 'repo');
const outside = path.join(root, 'elsewhere');
mkdirSync(path.join(repo, 'sub'), { recursive: true });
mkdirSync(outside);
let symlinked = true;
try {
  symlinkSync(outside, path.join(repo, 'out'), 'dir');
} catch {
  symlinked = false; // Windows without the symlink privilege
}

const permission: AttentionSignal = { type: 'permission', title: 'Claude needs your permission to use Bash', detail: { text: 'Claude needs your permission to use Bash' } };
const start = (id?: string): AttentionSignal => ({ type: 'tool-started', ...(id !== undefined && { agentRequestId: id }) });

describe('ToolCalls', () => {
  it('gives a permission after one open call that call\'s preview, ID and risk', () => {
    const calls = new ToolCalls();
    calls.track('s', repo, [start('t1')], { agentRequestId: 't1', tool: 'Bash', command: 'git push origin main', cwd: repo });
    const [signal] = calls.track('s', repo, [permission], undefined);
    assert.equal(signal?.type, 'permission');
    if (signal?.type !== 'permission') return;
    assert.equal(signal.agentRequestId, 't1');
    assert.deepEqual(signal.detail, { text: 'Claude needs your permission to use Bash', tool: 'Bash', command: 'git push origin main', cwd: repo });
    assert.equal(classifyRisk(signal.request!), 'touches-remote');
  });

  it('guesses nothing with none or several calls open, and forgets calls that ended', () => {
    const calls = new ToolCalls();
    assert.deepEqual(calls.track('s', repo, [permission], undefined), [permission], 'no call open');
    calls.track('s', repo, [start('a')], { agentRequestId: 'a', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [start('b')], { agentRequestId: 'b', tool: 'Bash', command: 'rm -rf x' });
    assert.deepEqual(calls.track('s', repo, [permission], undefined), [permission], 'two open: whose is it?');
    calls.track('s', repo, [{ type: 'tool-finished', agentRequestId: 'a' }], undefined);
    const [one] = calls.track('s', repo, [permission], undefined);
    assert.equal(one?.type === 'permission' && one.detail?.command, 'rm -rf x');
    // An end without an ID, a new prompt or the end of the turn clears them all.
    for (const clear of [{ type: 'tool-finished' }, { type: 'prompt-submitted' }, { type: 'turn-finished' }] as AttentionSignal[]) {
      calls.track('s', repo, [start('c')], { agentRequestId: 'c', tool: 'Bash', command: 'ls' });
      calls.track('s', repo, [clear], undefined);
      assert.deepEqual(calls.track('s', repo, [permission], undefined), [permission], clear.type);
    }
    // Another session's calls are its own; forget drops a session's.
    calls.track('s', repo, [start('d')], { agentRequestId: 'd', tool: 'Bash', command: 'ls' });
    assert.deepEqual(calls.track('other', repo, [permission], undefined), [permission]);
    calls.forget('s');
    assert.deepEqual(calls.track('s', repo, [permission], undefined), [permission]);
  });

  it('counts an unreadable call as open, and loses count safely past the limit', () => {
    const calls = new ToolCalls();
    calls.track('s', repo, [start('a')], { agentRequestId: 'a', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [start()], {}); // too big for notify: nothing in it
    assert.deepEqual(calls.track('s', repo, [permission], undefined), [permission]);

    const many = new ToolCalls();
    for (let i = 0; i <= MAX_OPEN_TOOL_CALLS; i++) many.track('s', repo, [start(`t${i}`)], { agentRequestId: `t${i}`, tool: 'Bash', command: 'ls' });
    for (let i = 0; i < MAX_OPEN_TOOL_CALLS; i++) many.track('s', repo, [{ type: 'tool-finished', agentRequestId: `t${i}` }], undefined);
    assert.deepEqual(many.track('s', repo, [permission], undefined), [permission], 'lost count: still guesses nothing');
  });
});

describe('riskRequest (paths resolved on disk)', () => {
  const tier = (call: Parameters<typeof riskRequest>[0]) => classifyRisk(riskRequest(call, repo));

  it('classifies a local write and a read as such', () => {
    assert.equal(tier({ tool: 'Write', path: 'sub/new.txt', cwd: repo }), 'writes-local');
    assert.equal(tier({ tool: 'Edit', path: path.join(repo, 'a.txt') }), 'writes-local');
    assert.equal(tier({ tool: 'Bash', command: 'git status', cwd: path.join(repo, 'sub') }), 'read-only');
  });

  it('is unknown outside the folder, through a symlink, or for an inexact call', () => {
    assert.equal(tier({ tool: 'Write', path: path.join(outside, 'x') }), 'unknown');
    assert.equal(tier({ tool: 'Write', path: 'nowhere/deep/x' }), 'unknown', 'a parent that does not exist');
    assert.equal(tier({ tool: 'Bash', command: 'git status', cwd: outside }), 'unknown');
    assert.equal(tier({ tool: 'Bash', command: 'git status', inexact: true }), 'unknown');
    assert.equal(tier({ command: 'ls' }), 'unknown', 'no tool name');
    if (symlinked) {
      assert.equal(tier({ tool: 'Write', path: 'out/x.txt' }), 'unknown');
      assert.equal(tier({ tool: 'Bash', command: 'git -C out status' }), 'unknown');
      assert.equal(tier({ tool: 'Bash', command: 'cp a "out"' }), 'unknown');
    }
  });
});
