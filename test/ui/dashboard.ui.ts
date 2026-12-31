/**
 * The dashboard end to end in a real browser (docs/architecture.md, section 14, step 5): the launcher page's
 * code, the exchange, a session from the launcher, its terminal, the agent's hooks reaching the inbox, Ready for
 * review, a reload (sessionStorage and replay), and the CSP. Runs against the built SPA (npm run build).
 *
 * Run with `npm run test:ui`. It needs Chromium: AGENT_HANGAR_CHROMIUM names a binary, otherwise the one
 * `npx playwright-core install chromium` installed.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { findCoordinator, openDashboard } from '../../src/cli/dashboard.ts';
import { defaultHostConnector } from '../../src/coordinator/hosts.ts';
import { startCoordinator, type RunningCoordinator } from '../../src/coordinator/main.ts';
import { fakeAdapters, type FakeAgentControl } from '../coordinator/fake-adapter.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const WEB = fileURLToPath(new URL('../../dist/web', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-ui-'));
const paths = { state: path.join(root, 'state'), runtime: path.join(root, 'run'), config: path.join(root, 'config') };
const work = realpathSync.native(mkdtempSync(path.join(root, 'cwd-')));
const hostPids = new Set<number>();

let browser: Browser;
let coordinator: RunningCoordinator;
let control: FakeAgentControl;

before(async () => {
  assert.ok(existsSync(path.join(WEB, 'index.html')), 'build the dashboard first: npm run build');
  const fake = fakeAdapters();
  control = fake.control;
  control.hooks = true;
  const connect = defaultHostConnector(paths, { version: '0.0.0', log: () => {}, distRoot: SRC });
  coordinator = await startCoordinator(paths, {
    version: '0.0.0',
    log: () => {},
    flags: { bind: { port: 0 } },
    adapters: fake.adapters,
    hostConnector: async (o) => {
      const host = await connect(o);
      hostPids.add(host.info.pid);
      return host;
    },
  });
  const executablePath = process.env['AGENT_HANGAR_CHROMIUM'];
  browser = await chromium.launch(executablePath !== undefined && executablePath !== '' ? { executablePath } : {});
});

after(async () => {
  await browser?.close();
  await coordinator?.close();
  for (const pid of hostPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  const unlock = (dir: string) => {
    chmodSync(dir, 0o755);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(path.join(dir, e.name));
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Records CSP violations and page errors from the first script on. */
async function watch(page: Page): Promise<{ violations: () => Promise<string[]>; errors: string[] }> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __violations: string[] };
    w.__violations = [];
    document.addEventListener('securitypolicyviolation', (e: SecurityPolicyViolationEvent) => w.__violations.push(`${e.violatedDirective}: ${e.blockedURI || e.sample}`));
  });
  return { violations: () => page.evaluate(() => (window as unknown as { __violations: string[] }).__violations), errors };
}

/** A coordinator of its own (state under `dir`), for tests that stop and restart one. */
async function ownCoordinator(dir: { state: string; runtime: string; config: string }): Promise<RunningCoordinator> {
  const fake = fakeAdapters();
  const connect = defaultHostConnector(dir, { version: '0.0.0', log: () => {}, distRoot: SRC });
  return startCoordinator(dir, {
    version: '0.0.0',
    log: () => {},
    flags: { bind: { port: 0 } },
    adapters: fake.adapters,
    hostConnector: async (o) => {
      const host = await connect(o);
      hostPids.add(host.info.pid);
      return host;
    },
  });
}

const terminalText = (page: Page) => page.locator('[data-testid="terminal"] .xterm-rows').innerText();

describe('dashboard (browser)', () => {
  it('signs in with a launch code, runs a session end to end and stays inside its CSP', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const { violations, errors } = await watch(page);

    const response = await page.goto(link.codeUrl!);
    const csp = response?.headers()['content-security-policy'] ?? '';
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /style-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));

    // Signed in; the spent code is gone from the address bar.
    await page.getByRole('button', { name: 'New session' }).waitFor();
    assert.equal(new URL(page.url()).hash, '');

    await page.getByRole('button', { name: 'New session' }).click();
    // Esc closes the launcher.
    await page.keyboard.press('Escape');
    await page.getByRole('form', { name: 'New session' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('ui-test');
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));

    // xterm.js's own <style> elements carry the page's nonce, so the CSP lets them apply.
    const styles = await page.evaluate(() => [...document.querySelectorAll('style')].map((s) => s.nonce !== ''));
    assert.ok(styles.length >= 2 && styles.every(Boolean), `xterm.js styles have the nonce: ${JSON.stringify(styles)}`);

    // The agent's hooks reach the inbox: a permission request, then a finished turn for review.
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('permission');
    await page.keyboard.press('Enter');
    const inbox = page.getByRole('complementary', { name: 'Inbox' });
    await inbox.getByText('Fake agent needs your permission to use Bash').waitFor();
    await page.getByRole('navigation').or(page.getByRole('complementary', { name: 'Sessions' })).getByText('Needs you').waitFor();
    await page.keyboard.type('stop');
    await page.keyboard.press('Enter');
    await inbox.getByRole('button', { name: 'Review' }).waitFor();
    assert.equal(await inbox.getByText('Fake agent needs your permission to use Bash').count(), 0, 'the turn ended, so the permission is superseded');
    await inbox.getByRole('button', { name: 'Review' }).click();
    await inbox.getByText('No finished turns.').waitFor();
    assert.match(await terminalText(page), /got permission[\s\S]*got stop/);
    if (process.env['AGENT_HANGAR_SCREENSHOT'] !== undefined) await page.screenshot({ path: process.env['AGENT_HANGAR_SCREENSHOT'] });

    // A reload keeps the credential (this tab's sessionStorage) and replays the terminal.
    await page.reload();
    await page.getByRole('button', { name: /ui-test/ }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got stop'));

    // A second tab of the dashboard gets the credential from this one (BroadcastChannel), not from a URL.
    const second = await context.newPage();
    await second.goto(new URL('/', link.codeUrl!).href);
    await second.getByRole('button', { name: /ui-test/ }).waitFor();
    await second.close();

    // The keyboard is never trapped: F6 leaves the terminal for the session's buttons.
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.press('F6');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Stop');

    // A different browser profile has no credential; pasting a fresh `open --print` link (a hash-only change)
    // signs it in without a reload.
    const stranger = await (await browser.newContext()).newPage();
    await stranger.goto(new URL('/', link.codeUrl!).href);
    await stranger.getByText('This tab is not signed in').waitFor();
    const fresh = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
    await stranger.goto(fresh.codeUrl!);
    await stranger.getByRole('button', { name: /ui-test/ }).waitFor();
    await stranger.close();

    // Stop, then Close & remove asks first; the last output stays on screen meanwhile.
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByText(/This session has ended/).waitFor();
    assert.match(await terminalText(page), /got stop/, 'the last output is still shown');
    await page.getByRole('button', { name: 'Close & remove' }).click();
    await page.getByRole('group', { name: 'Confirm removal' }).getByRole('button', { name: 'Keep' }).click();
    await page.getByRole('button', { name: /ui-test/ }).waitFor();

    assert.deepEqual(await violations(), [], 'no CSP violations');
    assert.deepEqual(errors, [], 'no page errors');
    await context.close();
  });

  it('an open tab never sends its credential to a squatter on the old port after Hangar restarts elsewhere', async () => {
    const dir = { state: path.join(root, 's2'), runtime: path.join(root, 'r2'), config: path.join(root, 'c2') };
    const first = await ownCoordinator(dir);
    const link = await openDashboard(dir, (await findCoordinator(dir))!, { print: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(link.codeUrl!);
    await page.getByRole('button', { name: 'New session' }).waitFor();
    const credential = await page.evaluate(() => sessionStorage.getItem('agent-hangar.credential'));
    assert.ok(credential !== null && credential.length === 43);
    const oldPort = first.port;
    await first.close();

    // Something else takes the port; it answers everything, like a dev server would.
    const seen: { url: string; authorization?: string; body: string }[] = [];
    const squatter = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', ...(req.headers.authorization !== undefined && { authorization: req.headers.authorization }), body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ proof: 'ab'.repeat(32), sessions: [] }));
      });
    });
    squatter.on('upgrade', (req, socket) => {
      seen.push({ url: `upgrade ${req.url ?? ''}`, body: '' });
      socket.destroy();
    });
    await new Promise<void>((r) => squatter.listen(oldPort, '127.0.0.1', r));
    const second = await ownCoordinator(dir);
    try {
      assert.notEqual(second.port, oldPort);
      await page.getByRole('alert').filter({ hasText: 'Something other than Hangar is answering' }).waitFor({ timeout: 15_000 });
      // A user action while the impostor answers sends nothing either.
      await page.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByRole('button', { name: 'Start session' }).click();
      await new Promise((r) => setTimeout(r, 1500));
      assert.ok(seen.length > 0, 'the tab did talk to the squatter');
      for (const r of seen) {
        assert.equal(r.authorization, undefined, `no credential in ${r.url}`);
        assert.ok(!r.body.includes(credential), `no credential in the body of ${r.url}`);
        assert.ok(r.url === '/api/auth/verify' || r.url.startsWith('/api/auth/verify'), `only the check reached it: ${r.url}`);
      }
    } finally {
      await context.close();
      squatter.close();
      await second.close();
    }
  });

  it('is usable at 390x844: panes stack, nothing scrolls sideways, and the PTY keeps a usable size', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const { errors } = await watch(page);
    await page.goto(link.codeUrl!);
    // The launcher is a modal above every pane: Cancel can be clicked.
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('form', { name: 'New session' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('phone');
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal page scroll');
    const box = await page.locator('[data-testid="terminal"]').boundingBox();
    assert.ok(box !== null && box.width > 300, `the terminal is usable: ${JSON.stringify(box)}`);
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('size');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /size \d+x\d+/.test(document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent ?? ''));
    const [, cols, rows] = /size (\d+)x(\d+)/.exec(await terminalText(page))!;
    assert.ok(Number(cols) >= 40 && Number(rows) >= 10, `PTY ${cols}x${rows}`);
    if (process.env['AGENT_HANGAR_SCREENSHOT'] !== undefined) await page.screenshot({ path: process.env['AGENT_HANGAR_SCREENSHOT'].replace(/\.png$/, '-390.png'), fullPage: true });
    assert.deepEqual(errors, []);

    // When Hangar stops, the open tab says so instead of showing stale state. (Last: it stops the coordinator.)
    await coordinator.close();
    await page.getByRole('alert').filter({ hasText: 'Lost connection to Hangar' }).waitFor();
    await context.close();
  });
});
