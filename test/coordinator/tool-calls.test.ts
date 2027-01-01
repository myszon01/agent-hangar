import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { LOOKUP_DEADLINE_MS, MAX_OPEN_TOOL_CALLS, ToolCalls, commandOperands, isRemoteLooking, riskRequest } from '../../src/coordinator/tool-calls.ts';
import { applySignal, isOpen, type AttentionSignal, type SessionInboxState } from '../../src/protocol/inbox.ts';
import { makeId } from '../../src/protocol/ids.ts';
import { classifyRisk } from '../../src/protocol/risk.ts';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hangar-toolcalls-')));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = path.join(root, 'repo');
const outside = path.join(root, 'elsewhere');
mkdirSync(path.join(repo, 'sub'), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(outside, 'existing'), '');
writeFileSync(path.join(repo, 'a'), '');
let symlinked = true;
try {
  symlinkSync(outside, path.join(repo, 'link'), 'dir');
} catch {
  symlinked = false; // Windows without the symlink privilege
}

const permission: AttentionSignal = { type: 'permission', title: 'Claude needs your permission to use Bash', detail: { text: 'Claude needs your permission to use Bash' } };
const start = (id?: string): AttentionSignal => ({ type: 'tool-started', ...(id !== undefined && { agentRequestId: id }) });
const end = (id?: string): AttentionSignal => ({ type: 'tool-finished', ...(id !== undefined && { agentRequestId: id }) });
const settled = async (out: AttentionSignal[] | Promise<AttentionSignal[]>) => await out;

describe('ToolCalls', () => {
  it("gives a permission after one open call that call's preview, ID and risk", async () => {
    const calls = new ToolCalls();
    await settled(calls.track('s', repo, [start('t1')], { agentRequestId: 't1', tool: 'Bash', command: 'git push origin main', cwd: repo }));
    const [signal] = await settled(calls.track('s', repo, [permission], undefined));
    assert.equal(signal?.type, 'permission');
    if (signal?.type !== 'permission') return;
    assert.equal(signal.agentRequestId, 't1');
    assert.deepEqual(signal.detail, { text: 'Claude needs your permission to use Bash', tool: 'Bash', command: 'git push origin main', cwd: repo });
    assert.equal(classifyRisk(signal.request!), 'touches-remote');
  });

  it('guesses nothing with none or several calls open, and forgets calls that ended', async () => {
    const calls = new ToolCalls();
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission], 'no call open');
    calls.track('s', repo, [start('a')], { agentRequestId: 'a', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [start('b')], { agentRequestId: 'b', tool: 'Bash', command: 'rm -rf x' });
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission], 'two open: whose is it?');
    calls.track('s', repo, [end('a')], undefined);
    const [one] = await settled(calls.track('s', repo, [permission], undefined));
    assert.equal(one?.type === 'permission' && one.detail?.command, 'rm -rf x');
    for (const clear of [{ type: 'prompt-submitted' }, { type: 'turn-finished' }] as AttentionSignal[]) {
      calls.track('s', repo, [start('c')], { agentRequestId: 'c', tool: 'Bash', command: 'ls' });
      calls.track('s', repo, [clear], undefined);
      assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission], clear.type);
    }
    calls.track('s', repo, [start('d')], { agentRequestId: 'd', tool: 'Bash', command: 'ls' });
    assert.deepEqual(await settled(calls.track('other', repo, [permission], undefined)), [permission]);
    calls.forget('s');
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission]);
  });

  it('an end with no ID makes the calls ambiguous, never clears them (the security review repro)', async () => {
    // Parallel subagents: Pre rm (toolu_rm), Pre Read (r1), a Post whose payload notify couldn't read, Pre Read
    // (r2), then the permission: no preview, and r2's end must not close the item while Claude still waits.
    const calls = new ToolCalls();
    let state: SessionInboxState = { lifecycle: 'running', items: [] };
    let now = Date.parse('2027-01-01T12:00:00Z');
    let n = 0;
    const apply = async (signals: AttentionSignal[], call?: Parameters<ToolCalls['track']>[3]) => {
      for (const signal of await settled(calls.track('s', repo, signals, call))) {
        now += 1000;
        state = applySignal('s_01JH0000000000000000000000', state, signal, { now, newId: (kind) => makeId(kind, now, new Uint8Array(10).fill(++n)) }).state;
      }
    };
    await apply([start('toolu_rm')], { agentRequestId: 'toolu_rm', tool: 'Bash', command: 'rm -rf ~' });
    await apply([start('r1')], { agentRequestId: 'r1', tool: 'Read', path: 'a' });
    await apply([end()]);
    await apply([start('r2')], { agentRequestId: 'r2', tool: 'Read', path: 'a' });
    await apply([permission]);
    const item = state.items.find((i) => i.kind === 'permission')!;
    assert.equal(item.detail?.tool, undefined, 'no preview: the calls are ambiguous');
    assert.equal(item.agentRequestId, undefined);
    assert.equal(item.risk, 'unknown');
    await apply([end('r2')]);
    assert.ok(isOpen(state.items.find((i) => i.id === item.id)!), "r2's end doesn't close the wait");
    // Accounted for once nothing is open: then a preview again.
    await apply([end('toolu_rm')]);
    await apply([end('r1')]);
    await apply([start('x')], { agentRequestId: 'x', tool: 'Bash', command: 'ls' });
    const [next] = await settled(calls.track('s', repo, [permission], undefined));
    assert.equal(next?.type === 'permission' && next.agentRequestId, 'x');
  });

  it("an end whose ID matches no open call is unmatched too, and a preview's item closes only on its own call's end", async () => {
    const calls = new ToolCalls();
    calls.track('s', repo, [start('a')], { agentRequestId: 'a', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [start('b')], { agentRequestId: 'b', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [end('zzz')], undefined);
    calls.track('s', repo, [end('a')], undefined);
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission], 'zzz may have been b');
  });

  it('counts an unreadable call as open, and loses count safely past the limit', async () => {
    const calls = new ToolCalls();
    calls.track('s', repo, [start('a')], { agentRequestId: 'a', tool: 'Bash', command: 'ls' });
    calls.track('s', repo, [start()], {});
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission]);
    const many = new ToolCalls();
    for (let i = 0; i <= MAX_OPEN_TOOL_CALLS; i++) many.track('s', repo, [start(`t${i}`)], { agentRequestId: `t${i}`, tool: 'Bash', command: 'ls' });
    for (let i = 0; i < MAX_OPEN_TOOL_CALLS; i++) many.track('s', repo, [end(`t${i}`)], undefined);
    assert.deepEqual(await settled(many.track('s', repo, [permission], undefined)), [permission], 'lost count: still guesses nothing');
  });
});

describe('riskRequest (paths resolved on disk)', () => {
  const tier = async (call: Parameters<typeof riskRequest>[0]) => classifyRisk(await riskRequest(call, repo));

  it('classifies a local write and a read as such', async () => {
    assert.equal(await tier({ tool: 'Write', path: 'sub/new.txt', cwd: repo }), 'writes-local');
    assert.equal(await tier({ tool: 'Write', path: 'sub/deeper/new.txt' }), 'writes-local', 'nearest existing ancestor');
    assert.equal(await tier({ tool: 'Edit', path: path.join(repo, 'a') }), 'writes-local');
    assert.equal(await tier({ tool: 'Bash', command: 'git status', cwd: path.join(repo, 'sub') }), 'read-only');
    assert.equal(await tier({ tool: 'Bash', command: 'cp a sub/b && git status' }), 'writes-local');
  });

  it('accepts the folder named by another path to it (a Windows short name, a symlinked folder)', async () => {
    if (!symlinked) return;
    const alias = path.join(root, 'alias');
    symlinkSync(repo, alias, 'dir');
    assert.equal(classifyRisk(await riskRequest({ tool: 'Bash', command: 'git status', cwd: alias }, alias)), 'read-only');
    assert.equal(classifyRisk(await riskRequest({ tool: 'Write', path: path.join(alias, 'sub', 'n.txt') }, alias)), 'writes-local');
    assert.equal(classifyRisk(await riskRequest({ tool: 'Write', path: path.join(alias, 'link', 'n.txt') }, alias)), 'unknown', 'still by real path');
  });

  it('is unknown outside the folder, through a symlink (existing or not, attached or quoted), or for syntax it cannot read', async () => {
    assert.equal(await tier({ tool: 'Write', path: path.join(outside, 'x') }), 'unknown');
    assert.equal(await tier({ tool: 'Bash', command: 'git status', cwd: outside }), 'unknown');
    assert.equal(await tier({ tool: 'Bash', command: 'git status', inexact: true }), 'unknown');
    assert.equal(await tier({ command: 'ls' }), 'unknown', 'no tool name');
    for (const command of ['echo $(rm -rf x)', 'echo `id`', 'eval ls', 'cat <<EOF', 'cp a *', 'cp a ~/x', 'cp "a b', 'cp a\\ b c', 'cp a ../x']) {
      assert.equal(await tier({ tool: 'Bash', command }), 'unknown', command);
    }
    if (!symlinked) return;
    assert.equal(await tier({ tool: 'Write', path: 'link/x.txt' }), 'unknown');
    for (const command of ['cp a link/new', 'echo hi > link/new', 'echo hi >link/existing', 'tee link/new', 'cp -tlink a', 'touch "link/new"', 'cp --target-directory=link a', 'dd if=a of=link/x', 'git -C link status', 'ls; cp a link/new', 'echo hi 2>>link/log']) {
      assert.equal(await tier({ tool: 'Bash', command }), 'unknown', command);
    }
  });

  it('never looks up a UNC, device or network path, and gives up at its deadline without blocking', async () => {
    assert.equal(isRemoteLooking('\\\\evil.example\\s\\x', 'win32'), true);
    assert.equal(isRemoteLooking('//evil.example/s/x', 'linux'), true);
    assert.equal(isRemoteLooking('\\\\?\\C:\\x', 'win32'), true);
    assert.equal(isRemoteLooking('/net/host/x', 'darwin'), true);
    assert.equal(isRemoteLooking('/Volumes/share', 'darwin'), true);
    assert.equal(isRemoteLooking('/mnt/share', 'linux'), true);
    assert.equal(isRemoteLooking('sub/x', 'win32'), false);

    const seen: string[] = [];
    const spy = mock.method(fsp, 'realpath', async (p: string) => {
      seen.push(p);
      return p;
    });
    try {
      for (const platform of ['win32', 'linux', 'darwin'] as const) {
        const cwd = platform === 'win32' ? 'C:\\repo' : '/repo';
        for (const call of [
          { tool: 'Bash', command: 'cat //evil.example/s/x' },
          { tool: 'Write', path: '\\\\evil.example\\s\\x' },
          { tool: 'Write', path: '//evil.example/s/x' },
          { tool: 'Bash', command: 'ls', cwd: '//evil.example/s' },
        ]) {
          assert.equal(classifyRisk(await riskRequest(call, cwd, platform)), 'unknown', `${platform} ${JSON.stringify(call)}`);
        }
      }
      assert.deepEqual(seen.filter((p) => p.includes('evil')), [], 'no lookup of a remote path');
    } finally {
      spy.mock.restore();
    }

    // A lookup that never answers (a hung mount): unknown at the deadline, and the event loop keeps running.
    const hang = mock.method(fsp, 'realpath', () => new Promise(() => {}));
    try {
      let ticks = 0;
      const ticker = setInterval(() => ticks++, 10);
      const started = Date.now();
      const request = await riskRequest({ tool: 'Bash', command: 'cp a b' }, repo);
      clearInterval(ticker);
      assert.equal(classifyRisk(request), 'unknown');
      assert.ok(Date.now() - started < LOOKUP_DEADLINE_MS + 150, `gave up at the deadline (${Date.now() - started} ms)`);
      assert.ok(ticks >= 5, `the event loop kept ticking (${ticks})`);
    } finally {
      hang.mock.restore();
    }
  });

  it('extracts the words that could be paths', () => {
    assert.deepEqual(commandOperands('cp -tdir "a b" >out --x=y'), ['cp', '-tdir', 'dir', 'a b', 'out', '--x=y', 'y']);
    assert.equal(commandOperands('echo $HOME'), undefined);
  });
});
