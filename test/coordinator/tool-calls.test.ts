import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { LOOKUP_DEADLINE_MS, MAX_OPEN_TOOL_CALLS, ToolCalls, isRemoteLooking, riskRequest } from '../../src/coordinator/tool-calls.ts';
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
  symlinkSync(outside, path.join(repo, 'link'), 'dir'); // absolute target
  symlinkSync(path.join('..', 'elsewhere'), path.join(repo, 'rel'), 'dir'); // relative, out
  symlinkSync(path.join('..', 'elsewhere', 'new'), path.join(repo, 'dang'), 'file'); // dangling, out
  symlinkSync('sub', path.join(repo, 'inner'), 'dir'); // relative, in
  symlinkSync('loop', path.join(repo, 'loop'), 'file');
  symlinkSync('//evil.example/s', path.join(repo, 'share'), 'dir');
} catch {
  symlinked = false; // Windows without the symlink privilege
}

const permission: AttentionSignal = { type: 'permission', title: 'Claude needs your permission to use Bash', detail: { text: 'Claude needs your permission to use Bash' }, forTool: 'Bash' };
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

  it('a permission naming another tool than the open call gets no preview (a lost start)', async () => {
    // The Bash call's start never arrived; the Read call is open. The prompt is for Bash: not the Read's.
    const calls = new ToolCalls();
    calls.track('s', repo, [start('r1')], { agentRequestId: 'r1', tool: 'Read', path: 'a' });
    assert.deepEqual(await settled(calls.track('s', repo, [permission], undefined)), [permission]);
    const unnamed: AttentionSignal = { ...permission };
    delete (unnamed as { forTool?: string }).forTool;
    calls.track('s', repo, [end('r1')], undefined);
    calls.track('s', repo, [start('b1')], { agentRequestId: 'b1', tool: 'Bash', command: 'ls' });
    assert.deepEqual(await settled(calls.track('s', repo, [unnamed], undefined)), [unnamed], 'no tool named: no preview');
  });

  it('a call too big to read still owns its wait: no command shown, unknown, closed by its own end', async () => {
    const calls = new ToolCalls();
    let state: SessionInboxState = { lifecycle: 'running', items: [] };
    let n = 0;
    const apply = async (signals: AttentionSignal[], call?: Parameters<ToolCalls['track']>[3]) => {
      for (const signal of await settled(calls.track('s', repo, signals, call))) {
        state = applySignal('s_01JH0000000000000000000000', state, signal, { now: Date.parse('2027-01-01T12:00:00Z') + ++n * 1000, newId: (kind) => makeId(kind, Date.parse('2027-01-01T12:00:00Z') + n * 1000, new Uint8Array(10).fill(n)) }).state;
      }
    };
    await apply([start('toolu_big')], { agentRequestId: 'toolu_big', tool: 'Bash', inexact: true });
    await apply([permission]);
    const item = state.items.find((i) => i.kind === 'permission')!;
    assert.equal(item.agentRequestId, 'toolu_big');
    assert.equal(item.detail?.command, undefined);
    assert.equal(item.detail?.truncated, true);
    assert.equal(item.risk, 'unknown');
    await apply([end('toolu_big')]);
    assert.equal(isOpen(state.items.find((i) => i.id === item.id)!), false, "its PostToolUse closes it");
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
  const tier = async (call: Parameters<typeof riskRequest>[0], cwd = repo) => classifyRisk(await riskRequest(call, cwd));

  it('rates a file tool inside the folder writes-local, and a plain read read-only', async () => {
    assert.equal(await tier({ tool: 'Write', path: 'sub/new.txt', cwd: repo }), 'writes-local');
    assert.equal(await tier({ tool: 'Write', path: 'sub/deeper/new.txt' }), 'writes-local', 'missing folders');
    assert.equal(await tier({ tool: 'Edit', path: path.join(repo, 'a') }), 'writes-local');
    assert.equal(await tier({ tool: 'Bash', command: 'ls -la', cwd: path.join(repo, 'sub') }), 'read-only');
    assert.equal(await tier({ tool: 'Bash', command: 'git status', cwd: path.join(repo, 'sub') }), 'unknown', 'git runs repository-configured programs');
    if (!symlinked) return;
    const request = await riskRequest({ tool: 'Write', path: 'inner/x' }, repo);
    assert.deepEqual(request.paths, [path.join(repo, 'sub', 'x')], 'a link inside the folder is followed');
    assert.equal(classifyRisk(request), 'writes-local');
  });

  it('never rates a shell command writes-local, whatever its paths', async () => {
    for (const command of ['cp a sub/b', 'echo hi > out.txt', 'touch new', 'git commit -m x']) {
      assert.equal(await tier({ tool: 'Bash', command }), 'unknown', command);
    }
    for (const command of ['cp a link/new', 'echo hi > link/new', 'echo hi >link/existing', 'tee link/new', 'cp -tlink a', 'touch "link/new"', 'echo hi > dang', 'touch dang', 'tee dang', 'cp -vtlink a', 'mv -ftlink a', 'ln -sftlink a', 'cp -atlink a', 'touch x\u00a0y/new', 'npm rm -g x', 'npm i -g x', 'pip install --user x']) {
      assert.equal(await tier({ tool: 'Bash', command }), 'unknown', command);
    }
    assert.equal(await tier({ tool: 'Bash', command: 'rm -rf x' }), 'destructive');
  });

  it('is unknown outside the folder, through any link out of it, or when not settled', async () => {
    assert.equal(await tier({ tool: 'Write', path: path.join(outside, 'x') }), 'unknown');
    assert.equal(await tier({ tool: 'Write', path: '../elsewhere/x' }), 'unknown');
    assert.equal(await tier({ tool: 'Bash', command: 'git status', cwd: outside }), 'unknown');
    assert.equal(await tier({ tool: 'Write', path: 'sub/x', inexact: true }), 'unknown');
    assert.equal(await tier({ command: 'ls' }), 'unknown', 'no tool name');
    assert.equal(await tier({ tool: 'Write', path: 'a/x' }), 'unknown', 'a file is no folder');
    if (!symlinked) return;
    for (const file of ['link/x.txt', 'link/new', 'rel/x', 'dang', 'rel/../z', 'link/../z', 'inner/../rel/x', 'loop', 'share/x']) {
      assert.equal(await tier({ tool: 'Write', path: file }), 'unknown', file);
    }
    assert.equal(await tier({ tool: 'Bash', command: 'git status', cwd: path.join(repo, 'rel') }), 'unknown');
  });

  it('never calls realpath, and never looks up a UNC, device or network path, even behind a link', async () => {
    assert.equal(isRemoteLooking('\\\\evil.example\\s\\x', 'win32'), true);
    assert.equal(isRemoteLooking('//evil.example/s/x', 'linux'), true);
    assert.equal(isRemoteLooking('\\\\?\\C:\\x', 'win32'), true);
    assert.equal(isRemoteLooking('/net/host/x', 'darwin'), true);
    assert.equal(isRemoteLooking('/Volumes/share', 'darwin'), true);
    assert.equal(isRemoteLooking('/mnt/share', 'linux'), true);
    assert.equal(isRemoteLooking('sub/x', 'win32'), false);

    const seen: string[] = [];
    const real = mock.method(fsp, 'realpath', async (p: string) => {
      seen.push(`realpath ${p}`);
      return p;
    });
    const lstat = mock.method(fsp, 'lstat');
    const readlink = mock.method(fsp, 'readlink');
    try {
      for (const platform of ['win32', 'linux', 'darwin'] as const) {
        const cwd = platform === 'win32' ? 'C:\\repo' : '/repo';
        for (const call of [
          { tool: 'Write', path: '\\\\evil.example\\s\\x' },
          { tool: 'Write', path: '//evil.example/s/x' },
          { tool: 'Bash', command: 'ls', cwd: '//evil.example/s' },
        ]) {
          assert.equal(classifyRisk(await riskRequest(call, cwd, platform)), 'unknown', `${platform} ${JSON.stringify(call)}`);
        }
      }
      assert.equal(await tier({ tool: 'Write', path: 'sub/x' }), 'writes-local');
      if (symlinked) assert.equal(await tier({ tool: 'Write', path: 'share/x' }), 'unknown', 'a link to a UNC path');
      const looked = [...lstat.mock.calls, ...readlink.mock.calls].map((c) => String(c.arguments[0]));
      assert.deepEqual(looked.filter((p) => p.includes('evil')), [], 'no lookup of a remote path');
      assert.deepEqual(seen, [], 'no realpath at all');
    } finally {
      real.mock.restore();
      lstat.mock.restore();
      readlink.mock.restore();
    }

    // A lookup that never answers (a hung mount): unknown at the deadline, and the event loop keeps running.
    const hang = mock.method(fsp, 'lstat', () => new Promise(() => {}));
    try {
      let ticks = 0;
      const ticker = setInterval(() => ticks++, 10);
      const started = Date.now();
      const request = await riskRequest({ tool: 'Write', path: 'sub/x' }, repo);
      clearInterval(ticker);
      assert.equal(classifyRisk(request), 'unknown');
      assert.ok(Date.now() - started < LOOKUP_DEADLINE_MS + 150, `gave up at the deadline (${Date.now() - started} ms)`);
      assert.ok(ticks >= 5, `the event loop kept ticking (${ticks})`);
    } finally {
      hang.mock.restore();
    }
  });

  it("treats a path through a file as no path, also where lstat says ENOENT there (Windows)", async () => {
    const original = fsp.lstat.bind(fsp);
    const lstat = mock.method(fsp, 'lstat', async (p: string) => {
      if (p === path.join(repo, 'a', 'x')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return original(p);
    });
    try {
      assert.equal(await tier({ tool: 'Write', path: 'a/x' }), 'unknown');
    } finally {
      lstat.mock.restore();
    }
  });

  it('never rates a path with `..` local, and climbs back to looking things up after a missing component', async () => {
    assert.equal(await tier({ tool: 'Write', path: 'sub/../a' }), 'unknown');
    assert.equal(await tier({ tool: 'Write', path: `${repo}${path.sep}nothere${path.sep}..${path.sep}a` }), 'unknown');
    if (!symlinked) return;
    // The security re-check's repros: a missing folder, `..`, then a link out.
    for (const file of ['nothere/../link/passwd', [repo, 'nothere', '..', 'link', 'passwd'].join(path.sep), 'nothere/../rel/x']) {
      assert.equal(await tier({ tool: 'Write', path: file }), 'unknown', file);
    }
    // The same through a link's own target, where `..` is allowed: it climbs back, and the link out is seen.
    symlinkSync(path.join('nothere', '..', 'rel'), path.join(repo, 'via'), 'dir');
    assert.equal(await tier({ tool: 'Write', path: 'via/x' }), 'unknown');
  });

  it('rates a write to git or agent configuration unknown, with its own note', async () => {
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(repo, 'sub', 'nested', '.git'), { recursive: true });
    for (const file of ['.git/config', '.git/hooks/pre-commit', 'sub/nested/.git/config', '.claude/settings.json', '.codex/config.toml', '.opencode/plugin/x.js', '.pi/extensions/x.ts', '.GIT/config', 'opencode.json', 'opencode.jsonc', '.mcp.json', 'OpenCode.JSON', '.MCP.json']) {
      assert.equal(await tier({ tool: 'Write', path: file }), 'unknown', file);
    }
    assert.equal(await tier({ tool: 'Write', path: 'sub/.claude-notes.md' }), 'writes-local', 'only the folders themselves');
    assert.equal(await tier({ tool: 'Write', path: 'sub/opencode.json' }), 'writes-local', 'config files at the top only');
    const calls = new ToolCalls();
    calls.track('s', repo, [start('w1')], { agentRequestId: 'w1', tool: 'Write', path: '.git/config' });
    const [signal] = await settled(calls.track('s', repo, [{ ...permission, forTool: 'Write' } as AttentionSignal], undefined));
    assert.equal(signal?.type === 'permission' && signal.detail?.note, 'tool-config');
    // Another name for a file (a hard link) may be one of those.
    linkSync(path.join(repo, 'a'), path.join(repo, 'hard'));
    assert.equal(await tier({ tool: 'Write', path: 'hard' }), 'unknown');
    assert.equal(await tier({ tool: 'Write', path: 'a' }), 'unknown', 'both names');
    rmSync(path.join(repo, 'hard'));
    assert.equal(await tier({ tool: 'Write', path: 'a' }), 'writes-local');
  });

  it('accepts the folder named through a link to it (the folder itself is not resolved)', async () => {
    if (!symlinked) return;
    const alias = path.join(root, 'alias');
    symlinkSync(repo, alias, 'dir');
    assert.equal(await tier({ tool: 'Bash', command: 'ls', cwd: alias }, alias), 'read-only');
    assert.equal(await tier({ tool: 'Write', path: path.join(alias, 'sub', 'n.txt') }, alias), 'writes-local');
    assert.equal(await tier({ tool: 'Write', path: path.join(alias, 'link', 'n.txt') }, alias), 'unknown');
  });
});
