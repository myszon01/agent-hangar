import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readUserStatusLine, runUserStatusLine, STATUSLINE_LIMITS, usageFields, userCommandEnv } from '../../src/agents/claude-statusline.ts';
import { PassThrough } from 'node:stream';
import { claudeSettings } from '../../src/agents/claude.ts';
import { hookProofInput, parseHookIngress } from '../../src/protocol/events.ts';

const SCRIPT = fileURLToPath(new URL('../../src/agents/claude-statusline.ts', import.meta.url));
const SESSION = 's_01JH0000000000000000000000';
const TOKEN = 'b'.repeat(43);
const posix = process.platform !== 'win32';
const RESET = Math.floor(Date.now() / 1000) + 3600;

let server: Server;
let port = 0;
const posts: string[] = [];
let dir = '';

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url?.endsWith('/challenge') === true) {
        const { nonce } = JSON.parse(body) as { nonce: string };
        const proof = createHmac('sha256', createHash('sha256').update(TOKEN).digest()).update(hookProofInput(SESSION, nonce, port)).digest('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return void res.end(JSON.stringify({ proof }));
      }
      posts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());
beforeEach(() => {
  posts.length = 0;
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(path.join(os.tmpdir(), 'hangar-statusline-'));
});

function run(stdin: string, env: Record<string, string>, args: string[] = [path.join(dir, 'last.json')]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env['PATH'] ?? '', HOME: dir, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.end(stdin);
  });
}
async function waitFor<T>(check: () => T | undefined, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const hangarEnv = () => ({ AGENT_HANGAR_SESSION_ID: SESSION, AGENT_HANGAR_URL: `http://127.0.0.1:${port}/`, AGENT_HANGAR_HOOK_TOKEN: TOKEN, CLAUDE_CONFIG_DIR: dir });
const userLine = (command: string, extra: Record<string, unknown> = {}) => writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command, ...extra } }));
// A synthetic status line input (fixtures/claude-statusline-synthetic.json), with its windows set relative to now.
const fixture = (JSON.parse(readFileSync(new URL('./fixtures/claude-statusline-synthetic.json', import.meta.url), 'utf8')) as { payload: Record<string, unknown> }).payload;
const input = (used: number) => JSON.stringify({ ...fixture, rate_limits: { five_hour: { used_percentage: used, resets_at: RESET }, seven_day: { used_percentage: 41.2, resets_at: RESET + 86_400 } } });

describe('Claude Code status line wrapper', { skip: !posix && 'runs the user command through /bin/sh' }, () => {
  it("runs the person's own status line with the same input and prints its output unchanged, exit code included", async () => {
    // Echoes stdin and its environment: the hook token must not reach it.
    userLine('cat; printf "\\n\\033[32m%s\\033[0m|%s|%s" "$COLUMNS" "${AGENT_HANGAR_HOOK_TOKEN:-none}" "$(env | grep -c ^AGENT_HANGAR_)"; exit 3');
    const stdin = input(10);
    const result = await run(stdin, { ...hangarEnv(), COLUMNS: '80' });
    // No Hangar variable at all reaches it (the hook token least of all), and Hangar's argv holds no token.
    assert.equal(result.out, `${stdin}\n\u001b[32m80\u001b[0m|none|0`);
    assert.equal(result.code, 3);
  });

  it('with no status line of their own, prints nothing', async () => {
    const result = await run(input(10), hangarEnv());
    assert.deepEqual(result, { code: 0, out: '' });
  });

  it('reports only rate_limits and the cost, and only when they changed', async () => {
    await run(input(10), hangarEnv());
    assert.equal(posts.length, 1);
    const parsed = parseHookIngress(posts[0]!);
    assert.ok(parsed.ok);
    assert.equal(parsed.body.event, 'statusline');
    assert.deepEqual(Object.keys(parsed.body.payload as object).sort(), ['cost', 'rate_limits']);
    // Nothing but the usage fields leaves: no path, folder, model or session ID of the input.
    for (const leak of ['/home/someone', 'transcript', 'example-model', '00000000-0000-4000', 'context_window', 'total_lines_added']) assert.ok(!posts[0]!.includes(leak), leak);
    await run(input(10), hangarEnv());
    assert.equal(posts.length, 1, 'unchanged: not sent again');
    await run(input(11), hangarEnv());
    assert.equal(posts.length, 2);
  });

  it("passes Claude Code's whole input to the person's line, past the 64 KiB hook limit", async () => {
    userLine('wc -c | tr -d " "');
    const big = JSON.stringify({ ...fixture, padding: 'x'.repeat(300_000) });
    const result = await run(big, hangarEnv());
    assert.deepEqual(result, { code: 0, out: `${Buffer.byteLength(big)}\n` });
  });

  it("cuts the person's output at 64 KiB and ends the command", async () => {
    userLine('yes');
    const started = Date.now();
    const result = await run(input(10), hangarEnv());
    assert.equal(Buffer.byteLength(result.out), STATUSLINE_LIMITS.maxOutputBytes);
    assert.ok(Date.now() - started < 5000);
  });

  it('a cancel from Claude Code (SIGTERM) ends the whole command, grandchildren included, and the wrapper exits', async () => {
    const pidFile = path.join(dir, 'grandchild.pid');
    userLine(`sh -c 'echo $$ > "${pidFile}"; exec sleep 300' | cat`);
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env['PATH'] ?? '', HOME: dir, ...hangarEnv() }, stdio: ['pipe', 'ignore', 'inherit'] });
    child.stdin.end(input(10));
    const pid = await waitFor(() => (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '' ? Number(readFileSync(pidFile, 'utf8')) : undefined));
    const started = Date.now();
    child.kill('SIGTERM');
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    assert.equal(code, 143);
    assert.ok(Date.now() - started < 1500, 'exits at once');
    await waitFor(() => (alive(pid) ? undefined : true));
    assert.equal(posts.length, 0, 'cancelled: nothing reported');
  });

  it('at the deadline it ends the whole command, not only the shell', async () => {
    const pidFile = path.join(dir, 'grandchild.pid');
    const started = Date.now();
    const result = await runUserStatusLine({ command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 300' | cat` }, '{}', { PATH: process.env['PATH'] ?? '' }, new PassThrough(), { userCommandMs: 500, maxOutputBytes: 1024 });
    assert.deepEqual(result, { code: 1 });
    assert.ok(Date.now() - started < 1500, 'within the deadline + 1 s');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitFor(() => (alive(pid) ? undefined : true));
  });

  it('outside Hangar (no hook token) it only runs the status line', async () => {
    userLine('echo hi');
    const result = await run(input(10), { CLAUDE_CONFIG_DIR: dir });
    assert.deepEqual(result, { code: 0, out: 'hi\n' });
    assert.equal(posts.length, 0);
    assert.equal(existsSync(path.join(dir, 'last.json')), false);
  });
});

describe('status line settings', () => {
  it('reads only the user settings, bounded, and keeps valid display options', () => {
    userLine('my-line', { padding: 2, refreshInterval: 5, hideVimModeIndicator: true, other: 'x' });
    assert.deepEqual(readUserStatusLine({ CLAUDE_CONFIG_DIR: dir }), { command: 'my-line', padding: 2, refreshInterval: 5, hideVimModeIndicator: true });
    userLine('my-line', { padding: -1, refreshInterval: 0.5 });
    assert.deepEqual(readUserStatusLine({ CLAUDE_CONFIG_DIR: dir }), { command: 'my-line' });
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'static', command: 'x' } }));
    assert.equal(readUserStatusLine({ CLAUDE_CONFIG_DIR: dir }), undefined);
    writeFileSync(path.join(dir, 'settings.json'), `{"statusLine":{"type":"command","command":"${'x'.repeat(300 * 1024)}"}}`);
    assert.equal(readUserStatusLine({ CLAUDE_CONFIG_DIR: dir }), undefined);
  });

  it('the usage fields are rate_limits and the cost figure alone', () => {
    assert.deepEqual(usageFields({ a: 1, cost: { total_cost_usd: 2, total_duration_ms: 5 }, rate_limits: { x: 1 } }), { cost: { total_cost_usd: 2 }, rate_limits: { x: 1 } });
    assert.equal(usageFields({ cost: {} }), undefined);
    assert.deepEqual(Object.keys(userCommandEnv({ AGENT_HANGAR_HOOK_TOKEN: 't', PATH: 'p' })), ['PATH']);
  });

  it("the settings file sets Hangar's status line with the person's display options", () => {
    const settings = claudeSettings(['/usr/bin/node', '/opt/hangar/cli/notify.js'], 'linux', { script: '/opt/hangar/agents/claude-statusline.js', cacheFile: '/s/last.json', own: { command: 'x', padding: 1, refreshInterval: 9 } }) as { statusLine: unknown };
    assert.deepEqual(settings.statusLine, { type: 'command', command: "'/usr/bin/node' '/opt/hangar/agents/claude-statusline.js' '/s/last.json'", padding: 1, refreshInterval: 9 });
    assert.equal('statusLine' in (claudeSettings(['/usr/bin/node', '/n.js'], 'linux') as object), false);
    assert.ok(!readFileSync(SCRIPT, 'utf8').includes('project'.concat('Settings')));
  });
});
