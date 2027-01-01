import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { LaunchRefusedError } from '../../src/agents/adapter.ts';
import { CLAUDE_HOOKS, claudeAdapter, claudeHookCommand, claudeSettings, claudeToolCall, parseClaudeHook, resolveNpmShim } from '../../src/agents/claude.ts';
import { firstUnsafeBatchArgument, isUuid, posixQuote } from '../../src/protocol/argv.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-claude-'));
after(() => rmSync(root, { recursive: true, force: true }));
const fixtures = new URL('../fixtures/hooks/claude-code/2.1.358/', import.meta.url);
const UUID = '7d085423-3fd0-4a87-bef0-8c2587e65bc0';

describe('the POSIX hook encoder', () => {
  it('makes $, backticks, quotes, % and spaces inert in a real shell', { skip: process.platform === 'win32' }, () => {
    // Each value is passed to printf as one quoted word; the shell must print it unchanged.
    const hostile = ["it's", '$HOME', '`echo injected`', '"q"', '100%', 'a b', 'ünï', 'x\ny', '; echo injected', '$(echo injected)', "'; echo injected; '"];
    for (const value of hostile) {
      const out = execFileSync('/bin/sh', ['-c', `printf '%s' ${posixQuote(value)}`], { encoding: 'utf8' });
      assert.equal(out, value, value);
    }
  });

  it('writes each element single-quoted, and refuses $ or a backtick on Windows until tested there', () => {
    assert.equal(claudeHookCommand(['/usr/bin/node', "/h/o'k/notify.js"], 'stop', 'linux'), `'/usr/bin/node' '/h/o'\\''k/notify.js' 'claude:stop'`);
    assert.equal(
      claudeHookCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\a b\\notify.js'], 'stop', 'win32'),
      `'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\a b\\notify.js' 'claude:stop'`,
    );
    assert.throws(() => claudeHookCommand(['C:\\$x\\node.exe', 'n.js'], 'stop', 'win32'), LaunchRefusedError);
    assert.throws(() => claudeHookCommand(['C:\\`x\\node.exe', 'n.js'], 'stop', 'win32'), LaunchRefusedError);
    assert.doesNotThrow(() => claudeHookCommand(['/a$b/node', 'n.js'], 'stop', 'darwin'));
  });
});

describe('Claude settings and launch', () => {
  it('adds a hook per event, with the permission and idle matchers', () => {
    const settings = claudeSettings(['/n', '/notify.js'], 'linux') as { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> };
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['Notification', 'PostToolUse', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    // Every tool call, so no matcher.
    assert.equal(settings.hooks['PreToolUse']![0]!.matcher, undefined);
    assert.equal(settings.hooks['PreToolUse']![0]!.hooks[0]!.command, `'/n' '/notify.js' 'claude:tool-start'`);
    for (const entries of Object.values(settings.hooks)) for (const e of entries) assert.equal((e.hooks[0] as { timeout?: number }).timeout, 5);
    assert.deepEqual(settings.hooks['Notification']!.map((h) => h.matcher), ['permission_prompt', 'idle_prompt']);
    assert.equal(settings.hooks['Stop']![0]!.hooks[0]!.command, `'/n' '/notify.js' 'claude:stop'`);
    assert.equal(CLAUDE_HOOKS.length, 8);
  });

  it('builds an argument array with --settings, and --resume=<uuid> only for a valid UUID', () => {
    const adapter = claudeAdapter({ platform: 'linux' });
    const sessionDir = path.join(root, 's1');
    mkdirSync(sessionDir);
    const base = { install: { executable: '/usr/local/bin/claude' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n', '/notify.js'] };
    const spec = adapter.buildLaunch(base);
    const settingsFile = path.join(sessionDir, 'claude-settings.json');
    assert.deepEqual(spec.argv, ['/usr/local/bin/claude', '--settings', settingsFile]);
    assert.deepEqual(spec.env, {});
    const written = JSON.parse(readFileSync(settingsFile, 'utf8')) as { hooks: object };
    assert.ok('SessionStart' in written.hooks);
    if (process.platform !== 'win32') assert.equal(statSync(settingsFile).mode & 0o777, 0o600);

    assert.equal(adapter.buildLaunch({ ...base, resume: { kind: 'claude', value: UUID } }).argv.at(-1), `--resume=${UUID}`);
    for (const value of ['--dangerously-skip-permissions', `-${UUID.slice(1)}`, `${UUID} x`, 'not-a-uuid', '']) {
      assert.throws(() => adapter.buildLaunch({ ...base, resume: { kind: 'claude', value } }), LaunchRefusedError, value);
    }
    assert.throws(() => adapter.buildLaunch({ ...base, resume: { kind: 'codex', value: UUID } }), LaunchRefusedError);
    // The model goes with its flag in one argument, so it can never be read as a flag of its own.
    assert.deepEqual(adapter.buildLaunch({ ...base, model: 'opus' }).argv.slice(1), ['--settings', settingsFile, '--model=opus']);
    assert.deepEqual(adapter.buildLaunch({ ...base, resume: { kind: 'claude', value: UUID }, model: 'sonnet' }).argv.slice(-2), [`--resume=${UUID}`, '--model=sonnet']);
  });

  it('prepends a resolved shim script, and refuses an unresolved .cmd whose arguments cmd.exe would re-parse', () => {
    const adapter = claudeAdapter({ platform: 'win32' });
    const sessionDir = path.join(root, 's2');
    mkdirSync(sessionDir);
    const base = { sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['C:\\n.exe', 'C:\\notify.js'] };
    const viaNode = adapter.buildLaunch({ ...base, install: { executable: 'C:\\node.exe', prefixArgs: ['C:\\npm\\cli.js'] } });
    assert.deepEqual(viaNode.argv.slice(0, 3), ['C:\\node.exe', 'C:\\npm\\cli.js', '--settings']);
    const cmd = { executable: 'C:\\npm\\claude.cmd' };
    assert.doesNotThrow(() => adapter.buildLaunch({ ...base, install: cmd }));
    const percent = path.join(root, '100%');
    mkdirSync(percent);
    assert.throws(() => adapter.buildLaunch({ ...base, sessionDir: percent, install: cmd }), LaunchRefusedError);
    assert.equal(firstUnsafeBatchArgument(['ok', 'a!b']), 'a!b');
  });
});

describe('Claude tool calls (PreToolUse / PostToolUse)', () => {
  it('reads only the tool, the command or file, the folder and the ID', () => {
    const payload = {
      session_id: UUID,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01ABC',
      cwd: '/work/repo',
      transcript_path: '/home/me/.claude/projects/x.jsonl',
      tool_input: { command: 'git push\nnpm test', description: 'Push it', timeout: 5 },
    };
    const result = parseClaudeHook('tool-start', payload);
    assert.deepEqual(result.toolCall, { agentRequestId: 'toolu_01ABC', tool: 'Bash', cwd: '/work/repo', command: 'git push\nnpm test' });
    assert.deepEqual(result.signals, [{ type: 'tool-started', agentRequestId: 'toolu_01ABC' }]);
    // A file tool: the path, never the new contents.
    const write = claudeToolCall({ tool_name: 'Write', tool_use_id: 't2', tool_input: { file_path: '/work/repo/a.txt', content: 'secret contents' } });
    assert.deepEqual(write, { agentRequestId: 't2', tool: 'Write', path: '/work/repo/a.txt' });
    assert.ok(!JSON.stringify(write).includes('secret'));
    assert.deepEqual(parseClaudeHook('tool-end', { tool_use_id: 'toolu_01ABC', tool_response: { stdout: 'x' } }).signals, [{ type: 'tool-finished', agentRequestId: 'toolu_01ABC' }]);
  });

  it('marks a cut or cleaned field inexact, and gives an empty call for an unreadable payload', () => {
    assert.deepEqual(claudeToolCall(null), {});
    assert.deepEqual(parseClaudeHook('tool-start', null).signals, [{ type: 'tool-started' }]);
    assert.equal(claudeToolCall({ tool_name: 'Bash', tool_input: { command: 'x'.repeat(5000) } }).inexact, true);
    // A hidden character is shown, not dropped, and the call's risk stays unknown.
    assert.deepEqual(claudeToolCall({ tool_name: 'Bash', tool_input: { command: 'echo \u001b[2Jhi \u202eok' } }), { tool: 'Bash', command: 'echo <U+001B>[2Jhi <U+202E>ok', inexact: true });
    // A relative or odd cwd, or an ID with other characters, is left out.
    assert.deepEqual(claudeToolCall({ tool_name: 'Read', cwd: 'relative', tool_use_id: 'a b' }), { tool: 'Read' });
  });
});

describe('npm shims on Windows', () => {
  const shimText = (target: string) =>
    '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n' +
    'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\n' +
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;

  it('resolves a shim to node and its script, or to its .exe, inside its own directory only', { skip: process.platform !== 'win32' }, () => {
    const dir = path.join(root, 'npm');
    mkdirSync(path.join(dir, 'node_modules', 'cc', 'bin'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'cc', 'cli.js'), '');
    writeFileSync(path.join(dir, 'node_modules', 'cc', 'bin', 'claude.exe'), '');
    writeFileSync(path.join(dir, 'node.exe'), '');
    writeFileSync(path.join(dir, 'js.cmd'), shimText('node_modules\\cc\\cli.js'));
    writeFileSync(path.join(dir, 'exe.cmd'), shimText('node_modules\\cc\\bin\\claude.exe'));
    writeFileSync(path.join(dir, 'out.cmd'), shimText('..\\elsewhere.js'));
    writeFileSync(path.join(dir, 'gone.cmd'), shimText('node_modules\\cc\\missing.js'));
    assert.deepEqual(resolveNpmShim(path.join(dir, 'js.cmd'), {}), { executable: path.join(dir, 'node.exe'), prefixArgs: [path.join(dir, 'node_modules', 'cc', 'cli.js')] });
    assert.deepEqual(resolveNpmShim(path.join(dir, 'exe.cmd'), {}), { executable: path.join(dir, 'node_modules', 'cc', 'bin', 'claude.exe') });
    assert.equal(resolveNpmShim(path.join(dir, 'out.cmd'), {}), undefined);
    assert.equal(resolveNpmShim(path.join(dir, 'gone.cmd'), {}), undefined);
  });
});

describe('Claude hooks', () => {
  for (const os of ['linux', 'darwin', 'win32']) {
    it(`reads the recorded 2.1.358 payloads (${os})`, () => {
      const load = (name: string) => JSON.parse(readFileSync(new URL(`${os}/${name}.json`, fixtures), 'utf8')) as Record<string, unknown>;
      const start = parseClaudeHook('session-start', load('SessionStart'));
      assert.deepEqual(start.signals, [{ type: 'session-started' }]);
      assert.equal(start.conversation?.kind, 'claude');
      assert.ok(isUuid(start.conversation?.value));
      assert.deepEqual(parseClaudeHook('prompt', load('UserPromptSubmit')), { signals: [{ type: 'prompt-submitted' }] });
      assert.deepEqual(parseClaudeHook('session-end', load('SessionEnd')), { signals: [] });
    });
  }

  it('makes permission and idle items from a bounded, cleaned message; a stop finishes the turn', () => {
    const permission = parseClaudeHook('permission', { message: 'Claude needs your permission to use Bash\u0007\u001b[31m', session_id: UUID });
    assert.deepEqual(permission.signals, [{ type: 'permission', title: 'Claude needs your permission to use Bash[31m', detail: { text: 'Claude needs your permission to use Bash[31m' } }]);
    // A cut command keeps its whole length, so the preview counts what it leaves out from the real command.
    const long = parseClaudeHook('tool-start', { tool_use_id: 't9', tool_name: 'Bash', tool_input: { command: 'y'.repeat(10_000) } }).toolCall!;
    assert.equal(long.commandChars, 10_000);
    assert.equal(long.inexact, true);
    // A call notify could only scan (a 100 KB command): its ID and tool, no command, and inexact.
    assert.deepEqual(parseClaudeHook('tool-start', { tool_use_id: 'toolu_big', tool_name: 'Bash', hangar_cut: true }).toolCall, { agentRequestId: 'toolu_big', tool: 'Bash', inexact: true });
    assert.deepEqual(parseClaudeHook('tool-start', { tool_use_id: 'toolu_big', tool_name: 'Ba sh', hangar_cut: true }).toolCall, { agentRequestId: 'toolu_big', inexact: true });
    // The tool the prompt names, only from an exact tail: a preview must be for that tool's call.
    assert.deepEqual(parseClaudeHook('permission', { message: 'Claude needs your permission to use Bash' }).signals[0], { type: 'permission', title: 'Claude needs your permission to use Bash', detail: { text: 'Claude needs your permission to use Bash' }, forTool: 'Bash' });
    assert.equal((parseClaudeHook('permission', { message: 'Claude needs your permission to use mcp__gh__create_pr' }).signals[0] as { forTool?: string }).forTool, 'mcp__gh__create_pr');
    assert.equal((parseClaudeHook('permission', { message: 'Claude needs your permission to use Bash now' }).signals[0] as { forTool?: string }).forTool, undefined);
    assert.equal((parseClaudeHook('permission', { message: 'x'.repeat(5000) }).signals[0] as { title: string }).title.length, 300);
    assert.deepEqual(parseClaudeHook('permission', {}).signals, [{ type: 'permission', title: 'Claude Code needs your permission' }]);
    assert.equal(parseClaudeHook('idle', { message: 'Claude is waiting for your input' }).signals[0]!.type, 'question');
    assert.deepEqual(parseClaudeHook('stop', {}).signals, [{ type: 'turn-finished', title: 'Claude Code finished its turn' }]);
    assert.deepEqual(parseClaudeHook('nonsense', {}), { signals: [] });
  });

  it('ignores a session ID that is not a UUID (section 6.11)', () => {
    for (const session_id of ['--resume', '../../x', 42, null, `${UUID}\n`]) assert.equal(parseClaudeHook('session-start', { session_id }).conversation, undefined);
    assert.equal(parseClaudeHook('session-start', { session_id: UUID.toUpperCase() }).conversation?.value, UUID, 'stored lower-case');
  });

  it('detects claude on PATH, never in a relative PATH entry', async () => {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const exe = path.join(bin, process.platform === 'win32' ? 'claude.exe' : 'claude');
    writeFileSync(exe, '', { mode: 0o755 });
    const adapter = claudeAdapter();
    const found = (await adapter.detect({ PATH: bin, Path: bin }))?.executable;
    // On Windows the extension comes from PATHEXT (`.EXE`), and paths are case-insensitive.
    assert.equal(process.platform === 'win32' ? found?.toLowerCase() : found, process.platform === 'win32' ? exe.toLowerCase() : exe);
    assert.equal(await adapter.detect({ PATH: 'bin', Path: 'bin' }), undefined);
  });
});
