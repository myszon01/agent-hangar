/**
 * The dashboard end to end in a real browser (docs/architecture.md, section 14, step 5): the launcher page's
 * code, the exchange, a session from the launcher, its terminal, the agent's hooks reaching the inbox, Ready for
 * review, a reload (signs out: the credential is in memory only) and replay, and the CSP. Runs against the built SPA (npm run build).
 *
 * Run with `npm run test:ui`. It needs Chromium: AGENT_HANGAR_CHROMIUM names a binary, otherwise the one
 * `npx playwright-core install chromium` installed.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
import { stopLiveHosts, type TestPaths } from '../coordinator/live-hosts.ts';
import { fixturePack, writeFixture } from '../packs/fixture-packs.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const WEB = fileURLToPath(new URL('../../dist/web', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-ui-'));
const paths = { state: path.join(root, 'state'), runtime: path.join(root, 'run'), config: path.join(root, 'config') };
const work = realpathSync.native(mkdtempSync(path.join(root, 'cwd-')));
/** Every set of paths a coordinator here used: their hosts are asked at the end what still runs. */
const allPaths = new Set<TestPaths>([paths]);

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
    hostConnector: connect,
  });
  const executablePath = process.env['AGENT_HANGAR_CHROMIUM'];
  browser = await chromium.launch(executablePath !== undefined && executablePath !== '' ? { executablePath } : {});
});

after(async () => {
  await browser?.close();
  await coordinator?.close();
  await stopLiveHosts(allPaths);
  const unlock = (dir: string) => {
    chmodSync(dir, 0o755);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(path.join(dir, e.name));
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function eventually(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Every web storage entry of the page (session, local, IndexedDB names) that looks like a credential. */
async function webStorage(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const found: string[] = [];
    const looks = (v: string | null) => v !== null && /[A-Za-z0-9_-]{43}/.test(v);
    for (const [name, store] of [['session', sessionStorage], ['local', localStorage]] as const) {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i)!;
        if (looks(store.getItem(key))) found.push(`${name}:${key}`);
      }
    }
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const db of dbs) found.push(`indexedDB:${db.name ?? ''}`);
    return found;
  });
}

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
async function ownCoordinator(dir: { state: string; runtime: string; config: string }, port = 0): Promise<RunningCoordinator> {
  allPaths.add(dir);
  const fake = fakeAdapters();
  const connect = defaultHostConnector(dir, { version: '0.0.0', log: () => {}, distRoot: SRC });
  return startCoordinator(dir, {
    version: '0.0.0',
    log: () => {},
    flags: { bind: { port } },
    adapters: fake.adapters,
    hostConnector: connect,
  });
}

const terminalText = (page: Page) => page.locator('[data-testid="terminal"] .xterm-rows').innerText();

/** Runs axe-core in the page (through the debugger, so the page's CSP needn't allow it): no serious or critical findings. */
const AXE = readFileSync(fileURLToPath(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url)), 'utf8');
async function axeCheck(page: Page, what: string): Promise<void> {
  const found = await page.evaluate(async (source) => {
    const w = window as unknown as { axe?: { run: (ctx: Document, opts: object) => Promise<{ violations: { id: string; impact: string | null; nodes: { target: string[] }[] }[] }> } };
    if (w.axe === undefined) (0, eval)(source);
    const result = await w.axe!.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } });
    return result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).slice(0, 5).join(', ')}`);
  }, AXE);
  assert.deepEqual(found, [], `axe on ${what}`);
}

describe('dashboard (browser)', () => {
  it('signs in with a launch code, runs a session end to end and stays inside its CSP', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext();
    let page = await context.newPage();
    const { violations, errors } = await watch(page);

    const response = await page.goto(link.codeUrl!);
    const csp = response?.headers()['content-security-policy'] ?? '';
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /style-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));

    // Signed in; the spent code is gone from the address bar.
    await page.getByRole('button', { name: 'New session' }).waitFor();
    assert.equal(new URL(page.url()).hash, '');

    // First run: no sessions yet, so the main pane offers the first one.
    if (coordinator.sessions.views().length === 0) {
      await page.getByRole('button', { name: 'Start your first session' }).waitFor();
      await page.locator('.state-card').getByText(/^✓ Found: Claude Code/).waitFor();
    }
    await page.getByRole('button', { name: 'New session' }).click();
    // Esc closes the launcher.
    await page.keyboard.press('Escape');
    await page.getByRole('form', { name: 'New session' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'New session' }).click();
    // The agents the coordinator offers, and a model for the agent's own flag.
    assert.deepEqual(await page.getByLabel('Agent').locator('option').allTextContents(), ['Claude Code']);
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('ui-test');
    // A model the coordinator would refuse is named at the field, with the rule, and nothing is launched.
    await page.getByLabel('Model (optional)').fill('bad model');
    await page.getByRole('alert').filter({ hasText: /^Model: letters, digits/ }).waitFor();
    assert.equal(await page.getByLabel('Model (optional)').getAttribute('aria-invalid'), 'true');
    await page.getByRole('button', { name: 'Start session' }).click();
    assert.equal(coordinator.sessions.views().length, 0, 'an invalid model launches nothing');
    await page.getByLabel('Model (optional)').fill('opus');
    assert.equal(await page.getByRole('alert').filter({ hasText: /^Model:/ }).count(), 0);
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    assert.ok(coordinator.sessions.views().some((v) => v.name === 'ui-test' && coordinator.sessions.record(v.id)?.model === 'opus'), 'the model reached the session');
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
    // The header shows the PTY's size; the footer says this window types and sets it.
    assert.match((await page.locator('.terminal-size').textContent()) ?? '', /^\d+×\d+$/);
    await page.getByTestId('terminal-footer').filter({ hasText: /^Typing on here/ }).waitFor();

    // xterm.js's own <style> elements carry the page's nonce, so the CSP lets them apply.
    const styles = await page.evaluate(() => [...document.querySelectorAll('style')].map((s) => s.nonce !== ''));
    assert.ok(styles.length >= 2 && styles.every(Boolean), `xterm.js styles have the nonce: ${JSON.stringify(styles)}`);

    // The agent's hooks reach the inbox: a permission request, then a finished turn for review.
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('permission');
    await page.keyboard.press('Enter');
    const inbox = page.getByRole('complementary', { name: 'Inbox' });
    await inbox.getByText('Fake agent needs your permission to use Bash').waitFor();
    await page.locator('.session-row').getByText('Needs you').waitFor();
    // The top bar's pill counts it.
    await page.getByRole('button', { name: '◆ 1 needs you' }).waitFor();
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('stop');
    await page.keyboard.press('Enter');
    await inbox.getByRole('button', { name: 'Review' }).waitFor();
    assert.equal(await inbox.getByText('Fake agent needs your permission to use Bash').count(), 0, 'the turn ended, so the permission is superseded');
    assert.equal(await page.locator('.needs-you-pill').count(), 0, 'nothing needs you now');
    await inbox.getByRole('button', { name: 'Review' }).click();
    await inbox.getByText('No finished turns.').waitFor();
    // The undo toast: Review is undone within its window, and done again.
    await inbox.getByRole('status').getByText('Reviewed: Claude Code finished its turn').waitFor();
    await inbox.getByRole('status').getByRole('button', { name: 'Undo' }).click();
    await inbox.getByRole('button', { name: 'Review' }).click();
    await inbox.getByText('No finished turns.').waitFor();

    // A tool call, then the permission prompt: the item previews the call, with the classifier's reason (6.3, 6.10).
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('tool');
    await page.keyboard.press('Enter');
    await inbox.locator('.item-command', { hasText: 'git push origin main' }).waitFor();
    await inbox.getByText('Why: Touches a remote: it reaches the network or another machine.').waitFor();
    assert.match(await inbox.locator('.item-context').innerText(), /^Bash · in \//);

    // The pill takes you to the inbox: focus on its first item.
    await page.getByRole('button', { name: '◆ 1 needs you' }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('item-open')), true, 'focus is on the first inbox item');
    // Snooze: it leaves the list and the count, under "1 snoozed"; the session still says Needs you.
    await inbox.getByRole('button', { name: /^Snooze: / }).click();
    await inbox.getByRole('group', { name: 'Snooze for' }).getByRole('button', { name: '15 minutes' }).click();
    await inbox.getByText('Nothing needs you now.').waitFor();
    assert.equal(await page.locator('.needs-you-pill').count(), 0, 'a snoozed wait leaves the count');
    await page.locator('.session-row').getByText('Needs you').waitFor();
    await inbox.getByRole('button', { name: '1 snoozed' }).click();
    await inbox.getByText(/^Snoozed until /).waitFor();
    await inbox.getByRole('button', { name: 'Unsnooze' }).click();
    await inbox.locator('.item-command', { hasText: 'git push origin main' }).waitFor();
    // The keys: d dismisses the focused item, and Undo brings it back; ] moves to the next item.
    await page.getByRole('button', { name: '◆ 1 needs you' }).click();
    await page.keyboard.press('d');
    await inbox.getByRole('status').getByText('Dismissed: Fake agent needs your permission to use Bash').waitFor();
    await inbox.getByText('Nothing needs you.').waitFor();
    await inbox.getByRole('status').getByRole('button', { name: 'Undo' }).click();
    await inbox.locator('.item-command', { hasText: 'git push origin main' }).waitFor();
    await inbox.locator('.item-open').first().focus();
    await page.keyboard.press(']');
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('item-open')), true, '] stays on an item (it wraps)');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-testid="terminal"]') !== null), true, 'Esc goes back to the terminal');
    // Dismissed, then the call ends (answered in the terminal): Undo is refused, the agent has moved on.
    await inbox.getByRole('button', { name: 'Dismiss' }).click();
    await inbox.getByRole('status').getByRole('button', { name: 'Undo' }).waitFor();
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('tool-done');
    await page.keyboard.press('Enter');
    await page.locator('.session-head .badge', { hasText: 'Running' }).waitFor();
    await inbox.getByRole('status').getByRole('button', { name: 'Undo' }).click();
    await inbox.getByRole('status').getByText("Can't undo: the agent has moved on.").waitFor();
    await inbox.getByText('Nothing needs you.').waitFor();
    // Items arriving out of view: "N new ↓" takes you to them. A short window, several waits.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width, height: 420 });
    for (let i = 0; i < 6; i++) {
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.type('permission');
      await page.keyboard.press('Enter');
      await inbox.locator('.item').nth(i).waitFor();
    }
    await inbox.getByRole('button', { name: /^\d+ new ↓$/ }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('item-open')), true, 'focus on the first new item');
    // A tab that loads with those waits out of view counts none as new; one that arrives after is "1 new ↓",
    // and the click shows and focuses that one.
    const later = await context.newPage();
    await later.setViewportSize({ width: size.width, height: 420 });
    await later.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
    const laterInbox = later.getByRole('complementary', { name: 'Inbox' });
    await laterInbox.locator('.item').nth(5).waitFor({ state: 'attached' });
    await later.waitForTimeout(300);
    assert.equal(await laterInbox.locator('.new-items').count(), 0, 'waits there at load are not new');
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('permission');
    await page.keyboard.press('Enter');
    await laterInbox.locator('.item').nth(6).waitFor({ state: 'attached' });
    await laterInbox.getByRole('button', { name: '1 new ↓' }).click();
    const newest = laterInbox.locator('.item').nth(6);
    assert.equal(await newest.evaluate((el) => el.contains(document.activeElement)), true, 'the new one is focused');
    const inView = await newest.evaluate((el) => {
      const box = el.closest('.inbox')!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
    });
    assert.equal(inView, true, 'and scrolled into view');
    await later.close();
    await page.setViewportSize(size);
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('stop');
    await page.keyboard.press('Enter');
    await inbox.getByText('Nothing needs you.').waitFor();
    assert.match(await terminalText(page), /got permission[\s\S]*got stop/);
    if (process.env['AGENT_HANGAR_SCREENSHOT'] !== undefined) await page.screenshot({ path: process.env['AGENT_HANGAR_SCREENSHOT'] });

    // The credential is in this tab's memory only: no web storage holds it, and another tab of the same origin
    // can't get it, over the old channel or otherwise.
    const credential = await page.evaluate(() => (window as unknown as { __credential?: string }).__credential ?? null);
    assert.equal(credential, null, 'not exposed on window either');
    assert.deepEqual(await webStorage(page), [], 'no web storage holds a credential');
    const second = await context.newPage();
    await second.goto(new URL('/', link.codeUrl!).href);
    const overChannel = await second.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          const got: string[] = [];
          const channel = new BroadcastChannel('agent-hangar.auth');
          channel.onmessage = (event) => got.push(JSON.stringify(event.data));
          channel.postMessage({ type: 'request' });
          setTimeout(() => resolve(got), 800);
        }),
    );
    assert.deepEqual(overChannel, [], 'no tab answers a request for the credential');
    await second.getByText('This tab is not signed in').waitFor();
    // Copy says whether it worked: Copied, or (clipboard denied) how to copy by hand. Never silent.
    await second.getByRole('button', { name: 'Copy' }).click();
    await second.getByText(/^Copied$|Couldn't copy; select the command/).first().waitFor();
    // "Copied" goes back to "Copy" after a moment.
    if ((await second.getByRole('button', { name: 'Copied' }).count()) > 0) await second.getByRole('button', { name: 'Copy', exact: true }).waitFor({ timeout: 5000 });
    await second.close();

    // A reload signs the tab out (nothing survives it); a fresh `open` link signs it in, and the terminal replays.
    await page.reload();
    await page.getByText('This tab is not signed in').waitFor();
    await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
    await page.getByRole('button', { name: /^ui-test/ }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got stop'));

    // try-it step 6: every tab closed, then a sign-in link (`agent-hangar open`) in a new tab of the same browser
    // shows the same session, still selected.
    const firstViolations = await violations();
    await page.close();
    const reopened = await context.newPage();
    const watched = await watch(reopened);
    await reopened.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
    await reopened.locator('.session-head').getByText('ui-test').waitFor();
    await reopened.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got stop'));
    page = reopened;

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
    await stranger.getByRole('button', { name: /^ui-test/ }).waitFor();
    await stranger.close();

    // Stop, then Close & remove asks first; the last output stays on screen meanwhile.
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByText(/This session has ended/).waitFor();
    assert.match(await terminalText(page), /got stop/, 'the last output is still shown');
    await page.getByRole('button', { name: 'Close & remove' }).click();
    await page.getByRole('group', { name: 'Confirm removal' }).getByRole('button', { name: 'Keep' }).click();
    await page.getByRole('button', { name: /^ui-test/ }).waitFor();

    assert.deepEqual([...firstViolations, ...(await watched.violations())], [], 'no CSP violations');
    // One 409 is expected: the refused Undo once the agent had moved on. The browser logs any error response.
    const conflict = 'Failed to load resource: the server responded with a status of 409 (Conflict)';
    const all = [...errors, ...watched.errors];
    assert.equal(all.filter((e) => e === conflict).length, 1, 'the refused Undo, once');
    assert.deepEqual(all.filter((e) => e !== conflict), [], 'no page errors');
    await context.close();
  });

  it('a crashed session: its card says so, Open full log shows its output as text, and Restart fresh runs it again', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const { errors } = await watch(page);
      await page.goto(link.codeUrl!);
      control.extra = ['--exit', '137'];
      await page.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByLabel('Name (optional)').fill('crashes');
      await page.getByRole('button', { name: 'Start session' }).click();
      const card = page.getByRole('region', { name: /The agent stopped unexpectedly \(exit code 137\)/ });
      await card.waitFor();
      control.extra = [];
      await card.getByText(/Tip from Hangar: Ended by SIGKILL/).waitFor();

      await card.getByRole('button', { name: 'Open full log' }).click();
      const log = card.getByRole('dialog', { name: 'Full log' });
      await log.getByText("All of this run's output, as plain text.").waitFor();
      assert.match((await log.locator('pre').textContent()) ?? '', /fake agent ready/);
      await page.keyboard.press('Escape');
      await log.waitFor({ state: 'detached' });

      // A double-click starts one run, and this tab keeps its launch token: its terminal sends it.
      const restarts: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().endsWith('/restart')) restarts.push(r.url());
      });
      const sentLaunch = new Promise<boolean>((resolve) => {
        page.on('websocket', (ws) => ws.on('framesent', (f) => {
          const text = typeof f.payload === 'string' ? f.payload : '';
          if (text.includes('"type":"auth"')) resolve(/"launch":"[A-Za-z0-9_-]{43}"/.test(text));
        }));
      });
      await card.getByRole('button', { name: 'Restart fresh' }).dblclick();
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      assert.equal(await sentLaunch, true, 'the terminal sent the launch token');
      assert.equal(restarts.length, 1, 'one start for a double-click');
      await page.getByTestId('terminal-footer').filter({ hasText: /^Typing on here/ }).waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
      assert.equal(await card.count(), 0, 'running again: no card');
      const id = coordinator.sessions.views().find((v) => v.name === 'crashes')!.id;
      await coordinator.sessions.stop(id);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('groups: create, rename (F2 and double-click), colour, collapse across a reload, reorder, move sessions by menu, keyboard and drag, delete', async () => {
    const dirA = realpathSync.native(mkdtempSync(path.join(root, 'alpha-')));
    const dirB = realpathSync.native(mkdtempSync(path.join(root, 'beta-')));
    const one = await coordinator.sessions.launch({ kind: 'claude', cwd: dirA, name: 'g-one', cols: 80, rows: 24 });
    const two = await coordinator.sessions.launch({ kind: 'claude', cwd: dirA, name: 'g-two', cols: 80, rows: 24 });
    const three = await coordinator.sessions.launch({ kind: 'claude', cwd: dirB, name: 'g-three', cols: 80, rows: 24 });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const { errors } = await watch(page);
      await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      const side = page.locator('.sidebar');
      const group = (name: string) => side.getByRole('region', { name, exact: true });
      const row = (name: string) => side.getByRole('button', { name: new RegExp(`^${name}\\b`) });
      const said = (text: string) => side.getByRole('status').filter({ hasText: text }).waitFor();
      const bucketA = path.basename(dirA);
      const bucketB = path.basename(dirB);
      await group(bucketA).locator('.group-summary').filter({ hasText: /2 (working|idle)|working|idle/ }).waitFor();
      await row('g-one').waitFor();
      assert.equal(await row('g-one').locator('.agent-tag').innerText(), 'claude', 'the agent tag, as in the mock');

      // Create: the counter and the reason a name can't be used show as you type.
      await side.getByRole('button', { name: '+ New group' }).click();
      const field = side.getByLabel('New group name');
      // Enter on nothing says why, and the field stays.
      await field.press('Enter');
      await side.getByRole('alert').filter({ hasText: 'A group needs a name.' }).waitFor();
      assert.equal(await field.isVisible(), true);
      await field.fill('x'.repeat(61));
      await side.getByText(/At most 60 characters\. 61\/60/).waitFor();
      await field.fill('Focus');
      await field.press('Enter');
      await said('Created group Focus.');
      await group('Focus').getByText('Drag a session here').waitFor();
      assert.equal(await side.locator('[data-group-toggle]').first().evaluate((el) => el === document.activeElement), true, 'focus is on the new group');
      await side.getByRole('button', { name: '+ New group' }).click();
      await side.getByLabel('New group name').fill('Later');
      await side.getByLabel('New group name').press('Enter');
      await group('Later').waitFor();

      // Rename with F2: a taken name is refused in place, Esc keeps the old one, Enter saves.
      const toggleOf = (name: string) => group(name).locator('.group-toggle');
      await toggleOf('Later').focus();
      await page.keyboard.press('F2');
      const rename = side.getByLabel('Rename Later');
      await rename.fill('focus');
      await side.getByText('Another group has this name.').waitFor();
      await rename.press('Enter');
      assert.equal(await rename.isVisible(), true, 'a refused name stays in the field');
      await rename.press('Escape');
      await group('Later').waitFor();
      await toggleOf('Later').press('F2');
      await side.getByLabel('Rename Later').fill('Soon');
      await side.getByLabel('Rename Later').press('Enter');
      await said('Renamed Later to Soon.');
      // Double-click renames, and doesn't collapse the group on the way.
      await toggleOf('Soon').dblclick();
      await side.getByLabel('Rename Soon').fill('Next');
      await side.getByLabel('Rename Soon').press('Enter');
      await group('Next').waitFor();
      assert.equal(await toggleOf('Next').getAttribute('aria-expanded'), 'true');

      // Colour from the group's ⋯ menu, keyboard only.
      await side.getByRole('button', { name: 'Actions for group Next' }).press('Enter');
      await side.getByRole('menuitem', { name: 'Colour…' }).press('Enter');
      await side.getByRole('menuitem', { name: 'Teal' }).press('Enter');
      await said('Next is teal now.');
      assert.match((await group('Next').getAttribute('class')) ?? '', /colour-teal/);

      // An open menu keeps its focus when the list re-renders (here: a session update arrives).
      await side.getByRole('button', { name: 'Actions for g-two' }).click();
      // From the end: Close & remove…, Hide from sidebar, then the last move.
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowUp');
      const focused = () => page.evaluate(() => document.activeElement?.textContent ?? '');
      const before = await focused();
      assert.equal(before, 'Move to new group…');
      await coordinator.sessions.patch(two.id, { colour: 'pink' });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(await focused(), before, 'focus stayed on the same item');
      await page.keyboard.press('Escape');
      assert.equal(await side.getByRole('button', { name: 'Actions for g-two' }).evaluate((el) => el === document.activeElement), true, 'Esc goes back to the ⋯ button');

      // Sessions move: by the row's ⋯ menu, by Alt+↑/↓ (one group at a time, never into another repository's), by drag.
      await side.getByRole('button', { name: 'Actions for g-one' }).click();
      await side.getByRole('menuitem', { name: 'Move to Focus' }).click();
      await said('Moved g-one to Focus.');
      await group('Focus').getByRole('button', { name: /^g-one/ }).waitFor();
      assert.equal(await group('Focus').getByRole('button', { name: /^g-one/ }).evaluate((el) => el === document.activeElement), true, 'focus follows the row');
      await page.keyboard.press('Alt+ArrowDown');
      await said('Moved g-one to Next.');
      await page.keyboard.press('Alt+ArrowDown');
      await said(`Moved g-one to ${bucketA}.`);
      await page.keyboard.press('Alt+ArrowDown');
      await said('g-one is already in the last group it can go to.');
      await group(bucketA).getByRole('button', { name: /^g-one/ }).waitFor();
      await row('g-three').dragTo(group('Focus'));
      await said('Moved g-three to Focus.');
      await group('Focus').getByRole('button', { name: /^g-three/ }).waitFor();
      // Another repository's group is no drop target: g-three stays where it is.
      await group('Focus').getByRole('button', { name: /^g-three/ }).dragTo(group(bucketA));
      await new Promise((r) => setTimeout(r, 300));
      await group('Focus').getByRole('button', { name: /^g-three/ }).waitFor();
      // "Move to new group…" makes the group and moves the session there.
      await side.getByRole('button', { name: 'Actions for g-two' }).click();
      await side.getByRole('menuitem', { name: 'Move to new group…' }).click();
      await side.getByLabel('New group for g-two').fill('Reviews');
      await side.getByLabel('New group for g-two').press('Enter');
      await said('Moved g-two to Reviews.');

      // Reorder: Alt+↑ on a group's head, and drag.
      const order = async () => (await side.locator('.group[data-group^="g_"] .group-name').allTextContents()).filter((n) => ['Focus', 'Next', 'Reviews'].includes(n));
      assert.deepEqual(await order(), ['Focus', 'Next', 'Reviews']);
      await toggleOf('Reviews').press('Alt+ArrowUp');
      await said('Moved group Reviews up.');
      assert.deepEqual(await order(), ['Focus', 'Reviews', 'Next']);
      await group('Next').locator('.group-head').dragTo(group('Focus').locator('.group-head'));
      await said('Moved group Next before Focus.');
      assert.deepEqual(await order(), ['Next', 'Focus', 'Reviews']);

      // From the terminal, Shift+F6 comes back to the session's row, where Alt+↑ moves it.
      await row('g-one').click();
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.press('Shift+F6');
      assert.equal(await group(bucketA).getByRole('button', { name: /^g-one/ }).evaluate((el) => el === document.activeElement), true, 'Shift+F6 focuses the row');
      await page.keyboard.press('Alt+ArrowUp');
      await said('Moved g-one to Reviews.');
      await page.keyboard.press('Alt+ArrowDown');
      await said(`Moved g-one to ${bucketA}.`);

      // Collapse: the summary stays, the rows go, and it stays collapsed after a reload (it is saved).
      await toggleOf('Focus').click();
      await said('Focus collapsed.');
      assert.equal(await toggleOf('Focus').getAttribute('aria-expanded'), 'false');
      assert.equal(await group('Focus').getByRole('button', { name: /^g-three/ }).count(), 0);
      // An automatic bucket too.
      await toggleOf(bucketA).click();
      await said(`${bucketA} collapsed.`);
      await page.reload();
      await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      await toggleOf('Focus').waitFor();
      assert.equal(await toggleOf('Focus').getAttribute('aria-expanded'), 'false');
      assert.match(await group('Focus').locator('.group-summary').innerText(), /1 (working|idle)/);
      assert.equal(await toggleOf(bucketA).getAttribute('aria-expanded'), 'false');
      await toggleOf(bucketA).click();
      await toggleOf('Focus').click();
      await group('Focus').getByRole('button', { name: /^g-three/ }).waitFor();

      // Delete: an empty group goes at once; one with sessions asks first, and its sessions go back to their buckets.
      await side.getByRole('button', { name: 'Actions for group Next' }).click();
      await side.getByRole('menuitem', { name: 'Delete group', exact: true }).click();
      await said('Deleted group Next.');
      await side.getByRole('button', { name: 'Actions for group Focus' }).click();
      await side.getByRole('menuitem', { name: 'Delete group…' }).click();
      const confirm = side.getByRole('alertdialog', { name: 'Delete group Focus?' });
      await confirm.getByText('Its session goes back to its repository group; nothing is stopped.').waitFor();
      await page.keyboard.press('Escape');
      await confirm.waitFor({ state: 'detached' });
      assert.equal(await side.getByRole('button', { name: 'Actions for group Focus' }).evaluate((el) => el === document.activeElement), true, 'Esc closes it, back on the ⋯ button');
      await side.getByRole('button', { name: 'Actions for group Focus' }).click();
      await side.getByRole('menuitem', { name: 'Delete group…' }).click();
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await group('Focus').waitFor();
      await side.getByRole('button', { name: 'Actions for group Focus' }).click();
      await side.getByRole('menuitem', { name: 'Delete group…' }).click();
      await confirm.getByRole('button', { name: 'Delete group' }).click();
      await said('Deleted group Focus; its session is back in its repository group.');
      await group(bucketB).waitFor();
      assert.equal(coordinator.sessions.views().find((v) => v.id === three.id)?.status, 'running', 'nothing was stopped');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      for (const s of [one, two, three]) await coordinator.sessions.stop(s.id).catch(() => {});
    }
  });

  it('groups: in a 260px or 235px sidebar names keep their room, and statuses and summaries shorten to whole words', async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(root, 'narrow-')));
    const started = await Promise.all(['s-oc', 'a-much-longer-session-name', 'emp'].map((name) => coordinator.sessions.launch({ kind: 'claude', cwd: dir, name, cols: 80, rows: 24 })));
    const G = 'g_01JH00000000000000000NRW01';
    coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: G, name: 'Café' }, { id: 'g_01JH00000000000000000NRW02', name: 'A group with a long name' }], collapsedBuckets: [] });
    for (const s of started) coordinator.sessions.patch(s.id, { groupId: G });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      const side = page.locator('.sidebar');
      await side.getByRole('region', { name: 'Café', exact: true }).waitFor();
      // Finished turns, so the rows say "✓ Ready for review" and the group "✓ 3 to review": the longest there are.
      for (const s of started) {
        await new Promise((r) => setTimeout(r, 300));
        coordinator.hosts.current!.client.write(coordinator.sessions.record(s.id)!.hostTarget!.hostId, 'stop\r');
      }
      await page.waitForFunction(() => [...document.querySelectorAll('.sidebar .badge')].filter((b) => b.getAttribute('data-full') === '✓ Ready for review').length >= 3);
      for (const width of [260, 235]) {
        // The page's CSP refuses a style tag; the style property is allowed.
        if (width !== 260) await page.evaluate((w) => ((document.querySelector('.app') as HTMLElement).style.gridTemplateColumns = `${w}px 1fr 280px`), width);
        await page.waitForFunction((w) => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().width) === w, width);
        await new Promise((r) => setTimeout(r, 200));
        const names = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('.sidebar .session-name, .sidebar .group-name')].map((el) => ({ text: el.textContent ?? '', shown: el.clientWidth, full: el.scrollWidth, ch: parseFloat(getComputedStyle(el).fontSize) * 0.5 })),
        );
        for (const w of names) {
          if ([...w.text].length <= 8) assert.ok(w.shown >= w.full, `${width}px: ${w.text} shown whole (${w.shown} of ${w.full}px)`);
          else assert.ok(w.shown >= 8 * w.ch, `${width}px: ${w.text} keeps about 8 characters (${w.shown}px)`);
        }
        const fits = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('.sidebar .fit')].map((el) => ({
            full: el.dataset['full'] ?? '',
            title: el.title,
            spoken: el.querySelector('.visually-hidden')?.textContent ?? '',
            shown: el.querySelector('[aria-hidden="true"]')?.textContent ?? '',
            fits: el.scrollWidth <= el.clientWidth,
          })),
        );
        assert.ok(fits.length >= 5, JSON.stringify(fits));
        for (const f of fits) {
          assert.ok(!f.shown.endsWith('…'), `${width}px: "${f.shown}" is not cut`);
          assert.ok(f.full.startsWith(f.shown) || ['✓ Review', '? Unknown'].includes(f.shown) || /^([◆✕◌✓○■]\d+ ?)+$/.test(f.shown), `${width}px: "${f.shown}" is a form of "${f.full}"`);
          assert.equal(f.spoken, f.full, 'a screen reader hears the full text');
          assert.equal(f.title, f.full);
          assert.ok(f.fits, `${width}px: "${f.shown}" fits`);
        }
        const rows = fits.filter((f) => f.full === '✓ Ready for review').map((f) => f.shown);
        assert.ok(rows.length >= 3 && rows.every((t) => ['✓ Ready for review', '✓ Review', '✓'].includes(t)), JSON.stringify(rows));
        assert.equal(await side.getByRole('button', { name: /^s-oc.*Ready for review/ }).count(), 1, "the row's name says the full status");
      }
    } finally {
      await context.close();
      for (const s of started) await coordinator.sessions.stop(s.id).catch(() => {});
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [], collapsedBuckets: [] });
    }
  });

  it('groups: quick Alt+↓ presses on a row (key repeat speed) each move it a group, with focus on it and an announcement each', async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(root, 'quick-')));
    const s = await coordinator.sessions.launch({ kind: 'claude', cwd: dir, name: 'quick-one', cols: 80, rows: 24 });
    const ids = ['g_01JH00000000000000000QK001', 'g_01JH00000000000000000QK002', 'g_01JH00000000000000000QK003', 'g_01JH00000000000000000QK004', 'g_01JH00000000000000000QK005', 'g_01JH00000000000000000QK006'];
    coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: ids.map((id, i) => ({ id, name: `Q${i + 1}` })), collapsedBuckets: [] });
    coordinator.sessions.patch(s.id, { groupId: ids[0]! });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      const side = page.locator('.sidebar');
      const inGroup = (name: string) => side.getByRole('region', { name, exact: true }).getByRole('button', { name: /^quick-one/ });
      await inGroup('Q1').focus();
      // A slower machine: the list takes a while to refresh after each move.
      await page.route('**/api/state', async (route) => {
        const response = await route.fetch();
        await new Promise((r) => setTimeout(r, 300));
        await route.fulfill({ response });
      });
      const announced: string[] = [];
      await page.exposeFunction('__said', (t: string) => announced.push(t));
      await page.evaluate(() => {
        const status = document.querySelector('.sidebar [role="status"]')!;
        new MutationObserver(() => (window as unknown as { __said: (t: string) => void }).__said(status.textContent ?? '')).observe(status, { childList: true, characterData: true, subtree: true });
      });
      // Five presses with nothing between them, then five back; each burst is pressed while the moves of the one
      // before may still be on their way.
      const burst = async (key: string, to: string, expected: string[]) => {
        announced.length = 0;
        for (let i = 0; i < 5; i++) await page.keyboard.press(key, { delay: 0 });
        await inGroup(to).waitFor();
        await page.waitForFunction((name) => document.activeElement?.closest('[data-group]')?.getAttribute('aria-label') === name, to);
        await new Promise((r) => setTimeout(r, 400));
        assert.deepEqual(announced.map((t) => t.trim()).filter((t) => t !== ''), expected);
      };
      await burst('Alt+ArrowDown', 'Q6', ['Q2', 'Q3', 'Q4', 'Q5', 'Q6'].map((g) => `Moved quick-one to ${g}.`));
      assert.equal(coordinator.sessions.views().find((v) => v.id === s.id)?.groupId, ids[5]);
      await page.unroute('**/api/state');
      await burst('Alt+ArrowUp', 'Q1', ['Q5', 'Q4', 'Q3', 'Q2', 'Q1'].map((g) => `Moved quick-one to ${g}.`));
      assert.equal(coordinator.sessions.views().find((v) => v.id === s.id)?.groupId, ids[0]);
      // Five keydowns in the same tick, as a stuck key's repeat can deliver them: each still moves one group.
      announced.length = 0;
      await page.evaluate(() => {
        for (let i = 0; i < 5; i++) document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
      });
      await inGroup('Q6').waitFor();
      await page.waitForFunction(() => document.activeElement?.closest('[data-group]')?.getAttribute('aria-label') === 'Q6');
      await new Promise((r) => setTimeout(r, 400));
      assert.deepEqual(announced.map((t) => t.trim()).filter((t) => t !== ''), ['Q2', 'Q3', 'Q4', 'Q5', 'Q6'].map((g) => `Moved quick-one to ${g}.`));
    } finally {
      await context.close();
      await coordinator.sessions.stop(s.id).catch(() => {});
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [], collapsedBuckets: [] });
    }
  });

  it('groups: an edit made after another window changed them is refused and says so; the launcher puts a session in a group, a new one too', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      const side = page.locator('.sidebar');
      await side.getByRole('button', { name: '+ New group' }).waitFor();
      // Another window renames a group between this tab's last refresh and its edit: hold back the refresh.
      await coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [...coordinator.sessions.groups.groups, { id: 'g_01JH0000000000000000000ABC', name: 'Shared' }], collapsedBuckets: coordinator.sessions.groups.collapsedBuckets });
      await side.getByRole('region', { name: 'Shared', exact: true }).waitFor();
      await page.route('**/api/state', (route) => route.abort());
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs' }], collapsedBuckets: [] });
      await new Promise((r) => setTimeout(r, 300));
      await page.unroute('**/api/state');
      await side.getByRole('region', { name: 'Shared', exact: true }).locator('.group-toggle').press('F2');
      await side.getByLabel('Rename Shared').fill('Mine');
      await side.getByLabel('Rename Shared').press('Enter');
      await side.getByRole('alert').filter({ hasText: 'The groups were changed in another window, so that change was not saved.' }).waitFor();
      await side.getByRole('region', { name: 'Theirs', exact: true }).waitFor();
      assert.equal(coordinator.sessions.groups.groups[0]!.name, 'Theirs', 'the other window\'s change stands');
      // The field is open again with what was typed, on the groups as they are now: Enter saves it, Esc keeps theirs.
      const again = side.getByLabel('Rename Theirs');
      assert.equal(await again.inputValue(), 'Mine');
      assert.equal(await again.evaluate((el) => el === document.activeElement), true);
      await again.press('Escape');
      await side.getByRole('region', { name: 'Theirs', exact: true }).waitFor();

      // Edits queued behind the refused one are dropped too, and the note stays until the person acts.
      await page.route('**/api/state', (route) => route.abort());
      const rev = coordinator.sessions.groups.revision;
      coordinator.sessions.putGroups(`"${rev}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs again' }], collapsedBuckets: [] });
      const theirs = side.getByRole('region', { name: 'Theirs', exact: true }).locator('.group-toggle');
      await theirs.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      // Presses after the refusal has arrived, while this tab still shows the old groups, are refused too. Until
      // their groups are shown, the note says they are being loaded, not that they are shown.
      const loading = side.getByRole('alert').filter({ hasText: 'Another window changed the groups; loading their version…' });
      await loading.waitFor();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await new Promise((r) => setTimeout(r, 800));
      assert.equal(coordinator.sessions.groups.revision, rev + 1, 'only the other window\'s change was saved');
      assert.equal(coordinator.sessions.groups.groups[0]!.collapsed, undefined);
      await loading.waitFor();
      await page.unroute('**/api/state');
      await side.getByRole('region', { name: 'Theirs again', exact: true }).waitFor();
      await side.getByRole('alert').filter({ hasText: 'The groups were changed in another window' }).waitFor();
      await side.getByRole('button', { name: 'Dismiss' }).click();
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs' }], collapsedBuckets: [] });
      await side.getByRole('region', { name: 'Theirs', exact: true }).waitFor();

      // A reload that fails after a refusal is retried, saying so; a rename queued behind the refused edit comes
      // back with its text; once the list is current, edits work again.
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs' }, { id: 'g_01JH0000000000000000000ABE', name: 'Other' }], collapsedBuckets: [] });
      await side.getByRole('region', { name: 'Other', exact: true }).waitFor();
      // Held (the tab misses the other window's change), then one 500, then through.
      let mode: 'hold' | 'fail-once' | 'through' = 'hold';
      await page.route('**/api/state', async (route) => {
        if (mode === 'hold') return route.abort();
        if (mode === 'fail-once') {
          mode = 'through';
          return route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
        }
        return route.continue();
      });
      await new Promise((r) => setTimeout(r, 100));
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs' }, { id: 'g_01JH0000000000000000000ABE', name: 'Other' }, { id: 'g_01JH0000000000000000000ABD', name: 'Another' }], collapsedBuckets: [] });
      await new Promise((r) => setTimeout(r, 300));
      const toggle = side.getByRole('region', { name: 'Theirs', exact: true }).locator('.group-toggle');
      await toggle.press('F2');
      await side.getByLabel('Rename Theirs').fill('Renamed');
      mode = 'fail-once';
      // A collapse that will be refused, and the rename queued behind it.
      await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('.sidebar input[aria-label="Rename Theirs"]')!;
        const toggleEl = document.querySelector<HTMLElement>('.sidebar [data-group-toggle="g_01JH0000000000000000000ABE"]')!;
        toggleEl.click();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      // The queued rename is back at once, while the reload is still being retried, and says so; Enter there
      // saves nothing until the reloaded groups are shown.
      await side.getByRole('status').filter({ hasText: "Couldn't reload the groups; retrying…" }).waitFor();
      await side.getByRole('alert').filter({ hasText: 'Another window changed the groups; loading their version…' }).waitFor();
      assert.equal(await side.getByLabel('Rename Theirs').inputValue(), 'Renamed', 'the queued rename is back with its text');
      assert.equal(await side.getByRole('region', { name: 'Another', exact: true }).count(), 0, 'before the reload lands');
      await side.getByLabel('Rename Theirs').press('Enter');
      assert.equal(await side.getByLabel('Rename Theirs').inputValue(), 'Renamed', 'still open');
      await side.getByRole('region', { name: 'Another', exact: true }).waitFor();
      await side.getByRole('status').filter({ hasText: "Couldn't reload the groups" }).waitFor({ state: 'detached' });
      await side.getByRole('alert').filter({ hasText: 'The groups were changed in another window' }).waitFor();
      assert.equal(await side.getByLabel('Rename Theirs').inputValue(), 'Renamed');
      assert.equal(coordinator.sessions.groups.groups.some((g) => g.collapsed === true) || coordinator.sessions.groups.collapsedBuckets.length > 0, false, 'nothing from before the reload was saved');
      await side.getByLabel('Rename Theirs').press('Enter');
      await side.getByRole('region', { name: 'Renamed', exact: true }).waitFor();
      assert.equal(coordinator.sessions.groups.groups[0]!.name, 'Renamed');
      await page.unroute('**/api/state');
      await side.getByRole('button', { name: 'Dismiss' }).click().catch(() => {});
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [{ id: 'g_01JH0000000000000000000ABC', name: 'Theirs' }], collapsedBuckets: [] });
      await side.getByRole('region', { name: 'Theirs', exact: true }).waitFor();

      // The launcher: an existing group, then a new one made on the way.
      const dir = realpathSync.native(mkdtempSync(path.join(root, 'gamma-')));
      await side.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(dir);
      await page.getByLabel('Name (optional)').fill('in-theirs');
      await page.getByLabel(/^Group/).selectOption({ label: 'Theirs' });
      await page.getByRole('button', { name: 'Start session' }).click();
      await side.getByRole('region', { name: 'Theirs', exact: true }).getByRole('button', { name: /^in-theirs/ }).waitFor();
      await side.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(dir);
      await page.getByLabel('Name (optional)').fill('in-new');
      await page.getByLabel(/^Group/).selectOption({ label: 'New group…' });
      await page.getByLabel('New group name').fill('theirs');
      await page.getByText('Another group has this name.').waitFor();
      // A launch that fails leaves no group behind; the same name works on the next try.
      await page.getByLabel('New group name').fill('Launched');
      await page.getByLabel(/^Folder/).fill(path.join(dir, 'missing'));
      await page.getByRole('button', { name: 'Start session' }).click();
      // The refusal shows inside the launcher's modal dialog, announced, and describes Start; nothing behind it.
      const refusal = page.locator('dialog[open]').getByRole('alert').filter({ hasText: /^Not started: .*(folder|directory|exist)/i });
      await refusal.waitFor();
      assert.equal(await page.getByRole('button', { name: 'Start session' }).getAttribute('aria-describedby'), 'launch-error');
      assert.equal(await page.locator('main > .error').count(), 0, 'no banner behind the dialog');
      assert.equal(coordinator.sessions.groups.groups.some((g) => g.name === 'Launched'), false, 'no empty group left');
      await page.getByLabel(/^Folder/).fill(dir);
      await page.getByRole('button', { name: 'Start session' }).click();
      await side.getByRole('region', { name: 'Launched', exact: true }).getByRole('button', { name: /^in-new/ }).waitFor();
      for (const v of coordinator.sessions.views().filter((s) => s.name === 'in-theirs' || s.name === 'in-new')) await coordinator.sessions.stop(v.id).catch(() => {});
      coordinator.sessions.putGroups(`"${coordinator.sessions.groups.revision}"`, { groups: [], collapsedBuckets: [] });
    } finally {
      await context.close();
    }
  });

  it('the launcher says whether git has uncommitted work and takes a spend cap; a row\'s ⋯ menu renames, colours, hides and removes', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const { errors } = await watch(page);
      await page.goto(link.codeUrl!);
      const repo = realpathSync.native(mkdtempSync(path.join(root, 'repo-')));
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
      git('init', '-q');
      writeFileSync(path.join(repo, 'new.txt'), 'x');

      await page.getByRole('button', { name: 'New session' }).click();
      const gitNote = page.locator('#git-note');
      await page.getByLabel(/^Folder/).fill(repo);
      await gitNote.filter({ hasText: '✓ Folder exists. Git: 1 untracked file is not committed yet. The agent will work on top of it.' }).waitFor();
      await page.getByText("✓ Claude Code found on PATH. Hangar's hooks are added at launch, for this session only.").waitFor();
      await page.getByLabel(/^Folder/).fill(path.join(repo, 'missing'));
      await gitNote.filter({ hasText: /^Folder: .*does not exist/ }).waitFor();
      await page.getByLabel(/^Folder/).fill(work);
      await gitNote.filter({ hasText: /^✓ Folder exists\. (Not a git repository: nothing to check\.|Git: )/ }).waitFor();

      // The cap: checked at the field, and said what it is and isn't.
      await page.getByText(/may overshoot by one turn\. A convenience, not a security control/).waitFor();
      await page.getByLabel('Spend cap in US dollars (optional)').fill('lots');
      await page.getByRole('alert').filter({ hasText: /^Spend cap: dollars and cents/ }).waitFor();
      await page.getByLabel('Name (optional)').fill('capped');
      await page.getByRole('button', { name: 'Start session' }).click();
      assert.equal(coordinator.sessions.views().some((v) => v.name === 'capped'), false, 'nothing launched');
      await page.getByLabel('Spend cap in US dollars (optional)').fill('2.50');
      await page.getByRole('button', { name: 'Start session' }).click();
      const head = page.locator('.session-head');
      await head.getByText('Spend cap $2.50: $0.00 used').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.type('spend 1.25');
      await page.keyboard.press('Enter');
      await head.getByText('Spend: $1.25 as reported by Claude Code').waitFor();
      await head.getByText('Spend cap $2.50: $1.25 used').waitFor();
      // Account usage: the card shows the window and says "near limit" in words; the warning is an inbox item.
      await page.keyboard.type('usage 93');
      await page.keyboard.press('Enter');
      const card = page.getByRole('region', { name: 'Claude Code usage' });
      await card.getByText('5-hour limit').waitFor();
      await card.getByText('93%').waitFor();
      await card.getByText('near limit').waitFor();
      await card.getByText(/^resets .+ \(in (1 h 5\d|2 h 0) min\)$/).waitFor();
      await card.getByText(/Updated just now\.$/).waitFor();
      await page.getByRole('list').getByText('Claude Code: 5-hour limit at 93%').waitFor();
      assert.equal(await card.getByRole('meter', { name: '5-hour limit' }).getAttribute('aria-valuetext'), '93% used, near limit');
      // The Codex switch, with its note; it saves.
      const codexSwitch = page.getByLabel('Read Codex plan limits from its local session log (unofficial)');
      assert.equal(await codexSwitch.isChecked(), false, 'off by default');
      // Inline with its text: the box is small and the text starts right after it.
      const box = (await codexSwitch.boundingBox())!;
      const text = (await page.locator('.usage-switch span').boundingBox())!;
      assert.ok(box.width < 30 && text.x - (box.x + box.width) <= 12, JSON.stringify({ box, text }));
      await page.getByText(/That file also holds your conversation with Codex/).waitFor();
      await codexSwitch.check();
      await eventually(() => coordinator.usage.prefs.codexPlanLimits);
      await codexSwitch.uncheck();
      await eventually(() => !coordinator.usage.prefs.codexPlanLimits);
      // The threshold: out of range says so and keeps the saved value; in range saves.
      const threshold = page.locator('.usage-threshold input');
      for (const bad of ['49', '101']) {
        await threshold.fill(bad);
        await threshold.blur();
        await page.getByText('Warn at: a whole number from 50 to 100. Still warning at 90%.').waitFor();
        assert.equal(await threshold.inputValue(), bad, 'not put back silently');
        assert.equal(await threshold.getAttribute('aria-invalid'), 'true');
        assert.equal(coordinator.usage.prefs.warnPercent, 90);
      }
      await threshold.fill('90');
      await threshold.blur();
      await page.locator('#usage-threshold-help').filter({ hasText: /^A whole number from 50 to 100\.$/ }).waitFor();
      // The panel collapses to one line.
      await page.getByRole('button', { name: 'Account usage' }).click();
      await page.locator('.usage-summary').filter({ hasText: 'Claude Code: 5-hour 93% near limit' }).waitFor();
      await page.getByRole('button', { name: 'Account usage' }).click();
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.type('spend 2.75');
      await page.keyboard.press('Enter');
      await head.getByText('Stopped at its spend cap of $2.50. Raise the cap to resume, or Restart fresh to count from $0.').waitFor();
      await page.getByRole('list').getByText('Stopped at its spend cap: $2.75 of $2.50, as reported by Claude Code').waitFor();
      const id = coordinator.sessions.views().find((v) => v.name === 'capped')!.id;
      await head.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'detached' });
      assert.equal(coordinator.sessions.view(id).status, 'exited');
      // The card and the terminal's strip give the reason, not "stopped from Hangar" or the signal; the item's
      // text is labelled as Hangar's, not the agent's.
      await page.getByRole('region', { name: '■ Stopped at its spend cap ($2.75 of $2.50)' }).waitFor();
      await page.locator('.terminal-status').filter({ hasText: 'Exited: Stopped at its spend cap ($2.75 of $2.50)' }).waitFor();
      await page.locator('.item-detail').filter({ hasText: /^Hangar: Spend is reported when a turn ends/ }).waitFor();
      // It stays capped: Resume is off, with the reason, until the cap is raised above the $2.75 used.
      const capCard = page.getByRole('region', { name: '■ Stopped at its spend cap ($2.75 of $2.50)' });
      const resumeButton = capCard.getByRole('button', { name: 'Resume' });
      assert.equal(coordinator.sessions.view(id).resumable, true);
      assert.equal(await resumeButton.isDisabled(), true);
      await capCard.getByText('It stays capped: Resume is off until the cap is above the $2.75 it has used. Restart fresh starts a new conversation that counts from $0.').waitFor();
      await capCard.getByLabel('Raise the spend cap to (US dollars)').fill('2.75');
      assert.equal(await resumeButton.isDisabled(), true, 'not above the use');
      await capCard.getByLabel('Raise the spend cap to (US dollars)').fill('3');
      await capCard.getByText('Resume carries on with a cap of $3.00; $2.75 of it is used.').waitFor();
      assert.equal(await resumeButton.isDisabled(), false);
      await capCard.getByRole('button', { name: 'Restart fresh (the cap counts from $0)' }).waitFor();

      // The row's ⋯ menu.
      const side = page.locator('.sidebar');
      const menuButton = side.getByRole('button', { name: 'Actions for capped' });
      await menuButton.click();
      await side.getByRole('menuitem', { name: 'Rename…' }).click();
      // The sidebar's name rules: an invisible name is refused as you type, and Enter saves nothing.
      await side.getByLabel('Rename capped').fill('\u00AD');
      await side.getByText('Use visible characters only: no control, invisible or direction-changing ones.').waitFor();
      await page.keyboard.press('Enter');
      assert.equal(coordinator.sessions.view(id).name, 'capped');
      await side.getByLabel('Rename capped').fill('budget');
      await page.keyboard.press('Enter');
      await side.getByRole('button', { name: /^budget/ }).waitFor();
      assert.equal(coordinator.sessions.view(id).name, 'budget');

      await side.getByRole('button', { name: 'Actions for budget' }).click();
      await side.getByRole('menuitem', { name: 'Colour…' }).click();
      await side.getByRole('menu', { name: 'Colour for budget' }).getByRole('menuitem', { name: 'Teal' }).click();
      await side.locator('.session-row.colour-teal').waitFor();
      assert.equal(coordinator.sessions.view(id).colour, 'teal');

      await side.getByRole('button', { name: 'Actions for budget' }).click();
      await side.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
      await side.getByRole('button', { name: /^budget/ }).waitFor({ state: 'detached' });
      assert.equal(coordinator.sessions.view(id).hidden, true);
      // Still counted in its group's summary, which says one is hidden.
      await side.locator('.group-summary').filter({ hasText: /\(1 hidden\)/ }).first().waitFor();
      await side.getByRole('button', { name: /^Show \d+ hidden sessions?$/ }).click();
      await side.locator('.session-row.hidden-row [data-session]').filter({ hasText: 'budget, hidden' }).waitFor();
      await side.getByRole('button', { name: 'Actions for budget' }).click();
      await side.getByRole('menuitem', { name: 'Show in sidebar' }).click();
      await side.locator('.session-row:not(.hidden-row) [data-session]').filter({ hasText: 'budget' }).waitFor();
      assert.equal(coordinator.sessions.view(id).hidden, false);

      // Close & remove asks first; Keep it is the first choice, and Esc goes back to the button.
      await side.getByRole('button', { name: 'Actions for budget' }).click();
      await side.getByRole('menuitem', { name: 'Close & remove…' }).click();
      const confirm = side.getByRole('menu', { name: 'Remove budget? Its inbox items go too' });
      assert.equal(await confirm.getByRole('menuitem').first().textContent(), 'Keep it');
      await confirm.getByRole('menuitem', { name: 'Keep it' }).click();
      await side.getByRole('menu', { name: 'Actions for budget' }).waitFor();
      await side.getByRole('menuitem', { name: 'Close & remove…' }).click();
      await side.getByRole('menuitem', { name: 'Remove budget' }).click();
      await side.getByRole('button', { name: /^budget/ }).waitFor({ state: 'detached' });
      assert.equal(coordinator.sessions.views().some((v) => v.id === id), false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('one owner when another tab types while the launching tab\'s start is still on its way: one answer per query', async () => {
    const found = await findCoordinator(paths);
    const context = await browser.newContext();
    try {
      const x = await context.newPage();
      await x.goto((await openDashboard(paths, found!, { print: true })).codeUrl!);
      await x.getByRole('button', { name: 'New session' }).click();
      await x.getByLabel(/^Folder/).fill(work);
      await x.getByLabel('Name (optional)').fill('two-owners');
      await x.getByRole('button', { name: 'Start session' }).click();
      await x.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await x.locator('[data-testid="terminal"]').click();
      await x.keyboard.type('quit');
      await x.keyboard.press('Enter');
      await x.getByRole('button', { name: 'Restart fresh' }).waitFor();
      const id = coordinator.sessions.views().find((v) => v.name === 'two-owners')!.id;

      // Y starts the new run, and its answer (with the launch token) is held back 2.5 s; X types into the new run meanwhile.
      const y = await context.newPage();
      await y.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
      await y.locator('.sidebar').getByRole('button').filter({ hasText: 'two-owners' }).first().click();
      await y.route('**/api/sessions/*/restart', async (route) => {
        const response = await route.fetch();
        await new Promise((r) => setTimeout(r, 2500));
        await route.fulfill({ response });
      });
      await y.getByRole('button', { name: 'Restart fresh' }).click();
      await x.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await x.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
      await x.locator('[data-testid="terminal"]').click();
      await x.keyboard.type('hello');
      await x.keyboard.press('Enter');
      await x.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got hello'));
      // Y's terminal connects with its token now, after X took the size.
      await y.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await y.getByTestId('terminal-footer').filter({ hasText: /^Typing on in another window/ }).waitFor();
      await x.getByTestId('terminal-footer').filter({ hasText: /^Typing on here/ }).waitFor();

      await x.keyboard.type('queries');
      await x.keyboard.press('Enter');
      await x.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got queries'));
      // The agent reads its terminal a line at a time: the replies reach it with the next Enter.
      await new Promise((r) => setTimeout(r, 500));
      await x.keyboard.type('end');
      await x.keyboard.press('Enter');
      await x.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got end'));
      const footers = [...(await x.getByTestId('terminal-footer').allTextContents()), ...(await y.getByTestId('terminal-footer').allTextContents())];
      assert.equal(footers.filter((f) => f.startsWith('Typing on here')).length, 1, `one owner: ${JSON.stringify(footers)}`);
      // The new run's input: after its `queries`, each query answered exactly once.
      const dir = path.join(paths.state, 'sessions', id);
      const newest = readdirSync(dir).filter((f) => f.startsWith('input-')).map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
      const received = readFileSync(newest, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string).join('');
      const after = received.slice(received.indexOf('queries'), received.indexOf('end'));
      /* eslint-disable-next-line no-control-regex -- terminal replies */
      const replies = (after.match(/\x1b\[[0-9;?]*[Rc]|\x1b\]11;[^\x07\x1b]*(\x07|\x1b\\)/g) ?? []).map((r) => (r.endsWith('R') ? 'CPR' : r.endsWith('c') ? 'DA1' : 'OSC11'));
      assert.deepEqual(replies, ['CPR', 'OSC11', 'DA1'], `each query answered once: ${JSON.stringify(after)}`);
      await coordinator.sessions.stop(id);
    } finally {
      await context.close();
    }
  });

  it('at 1440 px the shown session gets the window size, the one left keeps its own, and Resume reattaches', async () => {
    const found = await findCoordinator(paths);
    const link = await openDashboard(paths, found!, { print: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(link.codeUrl!);
    // Waits on the launch's own response, not on what the page shows: "Connected" and "fake agent ready" can
    // already be on screen from another session, and then the new one isn't in views() yet.
    const ids = new Map<string, string>();
    const launch = async (name: string) => {
      await page.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByLabel('Name (optional)').fill(name);
      const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions' && r.request().method() === 'POST');
      await page.getByRole('button', { name: 'Start session' }).click();
      const launched = await response;
      assert.equal(launched.status(), 201, `launching ${name}: ${await launched.text()}`);
      const id = ((await launched.json()) as { session: { id: string } }).session.id;
      ids.set(name, id);
      assert.ok(coordinator.sessions.views().some((v) => v.id === id), `${name} is in views()`);
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
    };
    // The PTY size as the session host holds it, by session name.
    const ptySize = async (name: string) => {
      const id = ids.get(name)!;
      const stored = JSON.parse(readFileSync(path.join(paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget?: { hostId: string } }[] };
      const hostId = stored.sessions.find((s) => s.id === id)?.hostTarget?.hostId;
      const info = (await coordinator.hosts.current!.client.list()).find((s) => s.hostId === hostId);
      return info === undefined ? 'none' : `${info.cols}x${info.rows}`;
    };
    const xtermSize = () => page.evaluate(() => document.querySelectorAll('[data-testid="terminal"] .xterm-rows > div').length);
    await launch('wide-a');
    await coordinator.sessions.flush();
    // The size the window gives: the rows xterm draws, and a width well past the spawn default of 120x32.
    const windowSize = async (name: string) => {
      let size = '';
      for (let i = 0; i < 50; i++) {
        size = await ptySize(name);
        if (size !== '120x32' && Number(size.split('x')[1]) === (await xtermSize())) return size;
        await new Promise((r) => setTimeout(r, 100));
      }
      return size;
    };
    const a = await windowSize('wide-a');
    assert.ok(a !== '120x32' && Number(a.split('x')[0]) > 60 && Number(a.split('x')[1]) === (await xtermSize()), `the shown session follows the window: ${a} (${await xtermSize()} rows drawn)`);
    await launch('wide-b');
    await coordinator.sessions.flush();
    const b = await windowSize('wide-b');
    assert.equal(b, a, 'the new shown session follows the window too');
    assert.equal(await ptySize('wide-a'), a, 'the session left keeps its size');

    // A new sign-in in this tab (a reload signs out), select A from the sidebar: A follows the window (it was
    // already this size), B keeps its own.
    await page.goto((await openDashboard(paths, (await findCoordinator(paths))!, { print: true })).codeUrl!);
    await page.getByRole('button', { name: /^wide-a/ }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    await new Promise((r) => setTimeout(r, 500));
    const drawn = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="terminal"]') as HTMLElement;
      return { width: el.clientWidth, screen: (el.querySelector('.xterm-screen') as HTMLElement | null)?.clientWidth };
    });
    assert.equal(await ptySize('wide-a'), a, `after a reload and reselecting, A has the window's size ${JSON.stringify(drawn)}`);
    assert.equal(await ptySize('wide-b'), b, 'and B is untouched');

    // A smaller window: the shown session follows, the other keeps its size.
    await page.setViewportSize({ width: 1100, height: 700 });
    let smaller = a;
    for (let i = 0; i < 50 && smaller === a; i++) {
      await new Promise((r) => setTimeout(r, 100));
      smaller = await ptySize('wide-a');
    }
    assert.notEqual(smaller, a, 'the shown session follows a window resize');
    assert.equal(await ptySize('wide-b'), b, 'the other session does not');
    await page.getByRole('button', { name: /^wide-b/ }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();

    // Resume reattaches the terminal: once B has reported (its conversation is known), stop it, resume it, and
    // type into the new run.
    await page.locator('.session-head .badge').filter({ hasText: 'Idle' }).waitFor();
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByText(/This session has ended/).waitFor();
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.getByRole('button', { name: 'Stop' }).waitFor();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.type('again');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got again'));
    await context.close();
  });

  it('reconnects through a coordinator restart: input typed meanwhile is dropped and said so, the terminal reattaches, and an ended session keeps its last output', async () => {
    const dir = { state: path.join(root, 's3'), runtime: path.join(root, 'r3'), config: path.join(root, 'c3') };
    const first = await ownCoordinator(dir);
    const port = first.port;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    const term = page.locator('[data-testid="terminal"]');
    const shows = (text: string) => page.waitForFunction((t) => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes(t), text);
    await term.click();
    await page.keyboard.type('before');
    await page.keyboard.press('Enter');
    await shows('got before');

    // The coordinator stops (the session keeps running in the host): the pane says so, and typing goes nowhere.
    await first.close();
    const overlay = page.getByRole('alert').filter({ hasText: 'What you type now is not sent.' });
    await overlay.waitFor();
    // With the backoff it counts down to the next attempt.
    await overlay.filter({ hasText: /Reconnecting in \d+s… Agents keep running\./ }).waitFor({ timeout: 20_000 });
    // Retry now is readable on the black terminal in both colour schemes (WCAG AA, 4.5:1).
    const retryButton = overlay.getByRole('button', { name: 'Retry now' });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      const ratio = await retryButton.evaluate((el) => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const lum = (c: string) => {
          const [r, g, b] = rgb(c).map((v) => {
            const x = v / 255;
            return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const style = getComputedStyle(el);
        const [a, b] = [lum(style.color), lum(style.backgroundColor)].sort((x, y) => y - x);
        return (a! + 0.05) / (b! + 0.05);
      });
      assert.ok(ratio >= 4.5, `Retry now contrast ${ratio.toFixed(1)}:1 in ${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: null });
    await page.keyboard.type('lost');
    await page.keyboard.press('Enter');
    await overlay.filter({ hasText: 'Some keystrokes were not sent' }).waitFor();

    // It comes back on the same port: the tab (its credential still in memory) reattaches by itself.
    const second = await ownCoordinator(dir, port);
    try {
      // Retry now doesn't wait out the countdown.
      await overlay.getByRole('button', { name: 'Retry now' }).click({ timeout: 2000 }).catch(() => {});
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor({ timeout: 20_000 });
      assert.equal(await overlay.count(), 0, 'the overlay is gone');
      await page.getByText('Lost connection to Hangar').waitFor({ state: 'detached' });
      await term.click();
      await page.keyboard.type('after');
      await page.keyboard.press('Enter');
      await shows('got after');
      assert.ok(!(await terminalText(page)).includes('got lost'), 'keystrokes typed while disconnected never reach the agent');
      assert.equal((await terminalText(page)).split('got before').length, 2, 'the output before the restart is not repeated');

      // A second tab replays the agent's opening terminal queries: neither tab answers them into the agent's input
      // (only live queries, and only in the tab that owns the terminal, get an answer).
      const other = await context.newPage();
      await other.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
      await other.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await term.click();
      // A TUI's probe with this tab owning the terminal: the tab answers all three, DA1 last, as a terminal does.
      await page.keyboard.type('queries');
      await page.keyboard.press('Enter');
      await shows('got queries');
      await page.keyboard.type('probe');
      await page.keyboard.press('Enter');
      await shows('got probe');
      const sessions = path.join(dir.state, 'sessions');
      const inputs = readdirSync(sessions).flatMap((id) => readdirSync(path.join(sessions, id)).filter((f) => f.startsWith('input-')).map((f) => readFileSync(path.join(sessions, id, f), 'utf8')));
      const received = inputs.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string).join('');
      // The agent's startup queries (ESC[6n, ESC[c) were answered once, by this tab, which launched it, in order;
      // nothing else (the host, the reconnect after the restart, the second tab) answered again. Then the probe's
      // three, in order, DA1 last.
      /* eslint-disable no-control-regex -- terminal replies */
      const replies = (received.match(/\x1b\[[0-9;?]*[Rc]|\x1b\]11;[^\x07\x1b]*(\x07|\x1b\\)/g) ?? []).map((r) => (r.endsWith('R') ? 'CPR' : r.endsWith('c') ? r : 'OSC11'));
      assert.deepEqual(replies, ['CPR', '\x1b[?1;2c', 'CPR', 'OSC11', '\x1b[?1;2c'], `each query answered once, in order: ${JSON.stringify(received)}`);
      assert.equal(received.replace(/\x1b\[[0-9;?]*[Rc]|\x1b\]11;[^\x07\x1b]*(\x07|\x1b\\)/g, '').includes('\x1b'), false, `nothing else: ${JSON.stringify(received)}`);
      /* eslint-enable no-control-regex */
      assert.match(received, /before[\r\n].*after[\r\n].*queries[\r\n].*probe[\r\n]/s);
      await other.close();

      // Stopped, the session keeps its last output: after a reload (a new sign-in), selecting it shows it.
      await page.getByRole('button', { name: 'Stop' }).click();
      await page.getByText(/This session has ended/).waitFor();
      await page.reload();
      await page.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
      await page.locator('.sidebar').getByRole('button').filter({ hasText: path.basename(work) }).first().click();
      await shows('got after');
      // Hangar's own Stop: the strip says so, not the signal it sent.
      await page.getByRole('status').filter({ hasText: 'Exited: Stopped from Hangar' }).waitFor();
    } finally {
      await context.close();
      await second.close();
    }
  });

  it('packs: the launcher lists each with what runs as code, brings crew-core with a language pack, says why an agent gets none; the palette lists them', async () => {
    const dir = { state: path.join(root, 's9'), runtime: path.join(root, 'r9'), config: path.join(root, 'c9') };
    allPaths.add(dir);
    const dev = path.join(root, 'dev-packs');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core', { scripts: true }));
    writeFixture(path.join(dev, 'crew-java'), fixturePack('crew-java', { requires: ['crew-core'], extra: { 'agents/deployer.md': '---\nname: deployer\ndescription: Deploys.\n---\n\nDeploy.\n' } }));
    // Markup in a pack's text stays text.
    writeFixture(path.join(dev, 'crew-html'), fixturePack('crew-html', { manifest: { description: '<img src=x onerror="window.__packXss=1">' } }));
    writeFixture(path.join(dev, 'crew-bad'), fixturePack('crew-bad', { extra: { 'hooks/hooks.json': '{}' } }));
    // A pack that only adds a usage provider (usage-provider/1): not offered in the launcher, turned on in Account usage.
    writeFixture(path.join(dev, 'crew-usage-fake'), fixturePack('crew-usage-fake', {
      bare: true,
      manifest: { hangar: { requires: [], usageProviders: [{ id: 'fake', label: 'Fake proxy', command: ['usage/fake.mjs'], env: ['FAKE_PROXY_URL'] }] } },
      extra: { 'usage/fake.mjs': "process.stdout.write(JSON.stringify({ protocol: 'usage-provider/1', note: 'Key from FAKE_KEY (less safe) \u202e<b>x</b>', accounts: [{ id: 'team-a', label: 'key team-a', spend: { usd: 12.5, budgetUsd: 50, resetsAt: Math.round(Date.now() / 1000) + 3600 }, limits: { rpm: 60 } }] }));\n" },
    }));
    mkdirSync(dir.config, { recursive: true });
    writeFileSync(path.join(dir.config, 'settings.json'), JSON.stringify({ developmentPacks: dev, runUnverifiedDevelopmentScripts: true }));
    const fake = fakeAdapters();
    const own = await startCoordinator(dir, { version: '0.0.0', log: () => {}, flags: { bind: { port: 0 } }, adapters: fake.adapters, hostConnector: defaultHostConnector(dir, { version: '0.0.0', log: () => {}, distRoot: SRC }) });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const { errors } = await watch(page);
      await page.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
      // The packs load when the coordinator starts: Account usage lists the provider before New session is opened.
      {
        const panel = page.locator('.usage-panel');
        if ((await panel.getByRole('button', { name: /Account usage/ }).getAttribute('aria-expanded')) !== 'true') await panel.getByRole('button', { name: /Account usage/ }).click();
        await panel.getByRole('checkbox', { name: 'Fake proxy (from crew-usage-fake, third-party)' }).waitFor();
      }
      await page.getByRole('button', { name: 'New session' }).click();
      const packs = page.getByRole('group', { name: 'Packs (optional)' });
      await packs.getByRole('checkbox', { name: /crew-core 0\.1\.0/ }).waitFor();
      assert.equal(await packs.getByText('development, not verified').count(), 4);
      assert.ok(await packs.getByRole('checkbox', { name: /crew-bad/ }).isDisabled(), 'a pack with hooks can\'t be chosen');
      await packs.getByText(/Can't be used: it declares hooks/).waitFor();
      await packs.getByText('<img src=x onerror="window.__packXss=1">', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => (window as unknown as { __packXss?: number }).__packXss), undefined);
      // What runs as code, listed by path.
      await packs.getByText('What crew-core adds').click();
      await packs.getByText('skills/crew-core-skill/scripts/run.mjs').waitFor();
      await packs.getByText(/Your own unverified scripts, allowed by runUnverifiedDevelopmentScripts/).waitFor();
      const java = packs.locator('.pack').filter({ hasText: 'What crew-java adds' });
      await java.getByText('What crew-java adds').click();
      await java.getByText('Nothing: no scripts, shell in its text, hooks or MCP servers.').waitFor();
      // OpenCode keys agents by name and would merge a pack's into the person's own, so the card says what it's called there.
      await java.getByText('(in OpenCode: crew-java-deployer)').waitFor();

      // A language pack brings crew-core, which then can't be unticked on its own.
      await packs.getByRole('checkbox', { name: /crew-java/ }).check();
      const core = packs.getByRole('checkbox', { name: /crew-core/ });
      assert.ok(await core.isChecked());
      assert.ok(await core.isDisabled());
      await packs.getByText('Added because a chosen pack requires it.').waitFor();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByLabel('Name (optional)').fill('with-packs');
      await page.getByRole('button', { name: 'Start session' }).click();
      await page.locator('.session-head').getByText('Packs: crew-core, crew-java').waitFor();
      const record = own.sessions.views().find((v) => v.name === 'with-packs')!;
      assert.deepEqual(record.packs, ['crew-core', 'crew-java']);
      assert.ok(existsSync(path.join(dir.state, 'sessions', record.id, 'packs', 'crew-java')));

      // An agent that takes no packs: the choice is off, and says why, next to it.
      fake.control.packs = false;
      await page.getByRole('button', { name: 'New session' }).click();
      await packs.getByText('fake: no packs').waitFor();
      assert.ok(await packs.getByRole('checkbox', { name: /crew-java/ }).isDisabled());
      await page.getByRole('button', { name: 'Cancel' }).click();
      fake.control.packs = true;

      // The palette lists the packs; one opens the launcher with it chosen.
      await page.keyboard.press('Control+k');
      await page.getByRole('combobox').fill('>pack crew-java');
      await page.getByRole('option', { name: /New session with pack crew-java 0\.1\.0/ }).click();
      await packs.getByRole('checkbox', { name: /crew-java/ }).waitFor();
      assert.ok(await packs.getByRole('checkbox', { name: /crew-java/ }).isChecked());
      assert.ok(await packs.getByRole('checkbox', { name: /crew-core/ }).isChecked());
      await page.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await page.getByRole('option', { name: /crew-usage-fake/ }).count(), 0);

      // The provider-only pack: in Account usage, off until turned on, then its card, labelled third-party.
      const usagePanel = page.locator('.usage-panel');
      if ((await usagePanel.getByRole('button', { name: /Account usage/ }).getAttribute('aria-expanded')) !== 'true') await usagePanel.getByRole('button', { name: /Account usage/ }).click();
      const toggle = usagePanel.getByRole('checkbox', { name: 'Fake proxy (from crew-usage-fake, third-party)' });
      await toggle.waitFor();
      assert.equal(await toggle.isChecked(), false, 'never on by itself');
      await usagePanel.getByText(/Third-party code: Hangar runs its script usage\/fake\.mjs every 60 s once you turn it on\. It gets your PATH, home, locale and proxy settings and FAKE_PROXY_URL, none of your other environment/).waitFor();
      await toggle.check();
      const card = usagePanel.getByRole('region', { name: 'Fake proxy: key team-a usage' });
      await card.getByText('Reported by crew-usage-fake, third-party').waitFor();
      await card.getByText('25%').waitFor();
      await card.getByText('Rate limits: 60 requests/min.').waitFor();
      // Its text is text: markup shown as typed, the bidi override gone.
      await card.getByText('From the extension: Key from FAKE_KEY (less safe) <b>x</b>', { exact: false }).waitFor();
      assert.equal(await card.locator('b').count(), 0);
      await toggle.uncheck();
      await card.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await own.close();
    }
  });

  it('says in a strip that stays, not in terminal text, when earlier output is gone: live, and in an ended session', async () => {
    const dir = { state: path.join(root, 's4'), runtime: path.join(root, 'r4'), config: path.join(root, 'c4') };
    mkdirSync(dir.config, { recursive: true });
    writeFileSync(path.join(dir.config, 'settings.json'), JSON.stringify({ ringBufferBytes: 64 * 1024 }));
    const coordinator = await ownCoordinator(dir);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
      await page.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByRole('button', { name: 'Start session' }).click();
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      const note = page.getByRole('note').filter({ hasText: 'Earlier output is no longer available' });
      assert.equal(await note.count(), 0, 'no strip while nothing is trimmed');
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.type('flood 200'); // about 200 KiB, past the 64 KiB buffer
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got flood 200'), undefined, { timeout: 30_000 });

      // A reload (a new sign-in) replays what is kept: the strip says the rest is gone, and stays after the replay.
      // A real reload (the sign-in link alone only changes the hash), then a new sign-in.
      const signIn = async () => {
        await page.reload();
        await page.goto((await openDashboard(dir, (await findCoordinator(dir))!, { print: true })).codeUrl!);
      };
      await signIn();
      await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
      await note.waitFor();
      await page.waitForTimeout(500);
      assert.equal(await note.count(), 1, 'still there once the replay is drawn');
      await note.getByRole('button', { name: 'Dismiss' }).click();
      assert.equal(await note.count(), 0);

      // Ended, its last 64 KiB are kept: shown again, with the strip.
      await page.locator('[data-testid="terminal"]').click();
      await page.keyboard.type('quit');
      await page.keyboard.press('Enter');
      await page.getByText(/This session has ended/).waitFor();
      await signIn();
      await page.locator('.sidebar').getByRole('button').filter({ hasText: path.basename(work) }).first().click();
      await page.getByRole('status').filter({ hasText: /Exited/ }).waitFor();
      await note.waitFor();
      assert.ok((await terminalText(page)).includes('flood'), 'the kept output is shown');
    } finally {
      await context.close();
      await coordinator.close();
    }
  });

  it('an open tab never sends its credential to a squatter on the old port after Hangar restarts elsewhere', async () => {
    const dir = { state: path.join(root, 's2'), runtime: path.join(root, 'r2'), config: path.join(root, 'c2') };
    const first = await ownCoordinator(dir);
    const link = await openDashboard(dir, (await findCoordinator(dir))!, { print: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const exchanged = page.waitForResponse((r) => r.url().endsWith('/api/auth/exchange'));
    await page.goto(link.codeUrl!);
    const credential = ((await (await exchanged).json()) as { credential: string }).credential;
    await page.getByRole('button', { name: 'New session' }).waitFor();
    assert.ok(credential.length === 43);
    assert.deepEqual(await webStorage(page), [], 'nothing for a later program on this port to read');
    const oldPort = first.port;
    await first.close();

    // Something else takes the port; it answers everything, like a dev server would.
    const seen: { url: string; authorization?: string; body: string }[] = [];
    const squatter = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', ...(req.headers.authorization !== undefined && { authorization: req.headers.authorization }), body });
        if (req.method === 'GET' && !(req.url ?? '').startsWith('/api/')) {
          // Its own page: whatever the browser keeps for this origin is now its to read.
          res.writeHead(200, { 'Content-Type': 'text/html' });
          return void res.end('<!doctype html><title>not hangar</title>');
        }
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
      await page.getByRole('alert').filter({ hasText: "This tab's sign-in no longer works here" }).waitFor({ timeout: 15_000 });
      assert.equal(await page.getByRole('status').filter({ hasText: 'Reconnecting' }).count(), 0, 'no terminal strip promises a reconnect');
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

      // The squatter's own page, in a new tab of the same origin, asks the dashboard tabs for the credential, and
      // then the old tab is reloaded (now showing the squatter's page): neither the channel nor storage has it.
      const thief = await context.newPage();
      await thief.goto(`http://127.0.0.1:${oldPort}/steal.html`);
      const overChannel = await thief.evaluate(
        () =>
          new Promise<string[]>((resolve) => {
            const got: string[] = [];
            const channel = new BroadcastChannel('agent-hangar.auth');
            channel.onmessage = (event) => got.push(JSON.stringify(event.data));
            channel.postMessage({ type: 'request' });
            setTimeout(() => resolve(got), 1000);
          }),
      );
      assert.ok(!overChannel.some((m) => m.includes(credential)), `the channel gave nothing away: ${overChannel.join(', ')}`);
      await page.reload();
      assert.deepEqual(await webStorage(page), [], 'the reloaded tab (now the squatter\'s page) finds nothing');

      // And the credential would be useless anyway: it was issued for the old port, so the coordinator now on
      // another one refuses it.
      const replay = await fetch(`http://127.0.0.1:${second.port}/api/state`, {
        headers: { Authorization: `Bearer ${credential}`, Origin: `http://127.0.0.1:${second.port}` },
      });
      assert.equal(replay.status, 401, 'a credential from the old port is refused at the new one');
    } finally {
      await context.close();
      squatter.close();
      await second.close();
    }
  });

  it('keyboard only: the terminal keeps its keys, the palette and the shortcuts work elsewhere, and axe finds nothing serious', async () => {
    const link = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const page = await context.newPage();
    const { errors } = await watch(page);
    await page.goto(link.codeUrl!);
    await page.getByRole('button', { name: 'New session' }).waitFor();
    // Everything from the keyboard: Alt+N opens the launcher, Esc closes it and focus goes back where it was.
    await page.locator('body').focus();
    await page.keyboard.press('Alt+KeyN');
    await page.getByRole('form', { name: 'New session' }).waitFor();
    await axeCheck(page, 'the launcher');
    await page.keyboard.press('Escape');
    await page.getByRole('form', { name: 'New session' }).waitFor({ state: 'detached' });
    // Ctrl+N as well, where the browser passes it on (it does here; a normal Chrome tab keeps it for a new window).
    await page.keyboard.press('Control+KeyN');
    await page.getByRole('form', { name: 'New session' }).waitFor();
    // A name written like markup stays text, in the sidebar and in the palette.
    const markup = '<img src=x onerror="window.__owned=1">a11y';
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill(markup);
    await page.keyboard.press('Enter');
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));

    // In the terminal every key goes to the agent: Ctrl+K, Alt+N, Alt+Z and ? open nothing.
    await page.locator('[data-testid="terminal"]').click();
    for (const key of ['Control+KeyK', 'Alt+KeyN', 'Alt+KeyZ', 'Shift+Slash', 'Control+KeyN']) await page.keyboard.press(key);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await page.locator('dialog[open]').count(), 0, 'no shortcut acts in the terminal');
    assert.equal(await page.locator('.app.focus-mode').count(), 0);
    // (They went to the agent: end that line.) A permission request reaches the inbox; the live region says so.
    await page.keyboard.press('Enter');
    await page.keyboard.type('permission');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: '◆ 1 needs you' }).waitFor();
    // In Hangar's words only: the session's name and the total, never the agent's title ("…needs your permission…").
    // (The name is read as the person wrote it, cut to 40 characters.)
    const said = `${[...markup].slice(0, 40).join('')} needs you. 1 needs you.`;
    await page.waitForFunction((want) => document.querySelector('[data-testid="announcer"]')?.textContent === want, said, { timeout: 10_000 });
    assert.ok(!(await page.getByTestId('announcer').textContent())!.includes('permission'), 'no agent text is read out');
    // F6 leaves the terminal, to the session's buttons; then the shortcuts work.
    await page.keyboard.press('F6');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Stop');
    await page.keyboard.press('Control+KeyK');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.waitFor();
    await axeCheck(page, 'the palette');
    await page.keyboard.type('a11y');
    const option = palette.getByRole('option').first();
    assert.equal(await option.locator('.palette-label').textContent(), markup, 'the name is text');
    assert.equal(await page.evaluate(() => (window as unknown as { __owned?: number }).__owned), undefined);
    // Tab lists its actions; Stop never runs from here: it goes to the session's own Stop button.
    await page.keyboard.press('Tab');
    await palette.getByRole('listbox', { name: `Actions for ${markup}` }).waitFor();
    assert.deepEqual(
      (await palette.getByRole('option').locator('.palette-label').allTextContents()).map((t) => t.replace(markup, 'S')),
      ['Open S', 'Stop S… (goes to its Stop button)', 'More for S: rename, colour, hide… (its ⋯ menu)'],
    );
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await palette.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-action') === 'stop');
    const id = coordinator.sessions.views().find((v) => v.name === markup)!.id;
    assert.equal(coordinator.sessions.views().find((v) => v.id === id)?.status, 'running', 'the palette did not stop it');
    // Esc closes the palette and focus goes back where it was.
    await page.keyboard.press('Control+KeyK');
    await palette.waitFor();
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-action') === 'stop');
    // `>` lists the commands, each with its shortcut; focus mode hides the sidebar and the inbox.
    await page.keyboard.press('Control+KeyK');
    await page.keyboard.type('>');
    const commands = await palette.getByRole('option').allTextContents();
    assert.ok(commands.some((c) => c.startsWith('New session') && c.includes('Alt+N')), JSON.stringify(commands));
    assert.ok(commands.some((c) => c.startsWith('Keyboard shortcuts') && c.endsWith('?')), JSON.stringify(commands));
    await page.keyboard.type('focus');
    await page.keyboard.press('Enter');
    await page.locator('.app.focus-mode').waitFor();
    assert.equal(await page.getByRole('complementary', { name: 'Sessions' }).count(), 0, 'the sidebar is hidden');
    assert.equal(await page.getByRole('complementary', { name: 'Inbox' }).count(), 0, 'the inbox is hidden');
    await page.locator('.focus-bar').getByText('◆ 1 needs you', { exact: false }).waitFor();
    await axeCheck(page, 'focus mode');
    await page.keyboard.press('Alt+KeyZ');
    await page.getByRole('complementary', { name: 'Inbox' }).waitFor();
    // ? lists every shortcut; Esc closes it and focus goes back.
    await page.locator('.session-head [data-action="stop"]').focus();
    await page.keyboard.press('Shift+Slash');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await help.waitFor();
    assert.ok((await help.locator('dt').count()) >= 13);
    await axeCheck(page, 'the shortcuts');
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-action') === 'stop');
    // Moving on at once is not undone: focus stays where the person put it after the dialog closed.
    await page.keyboard.press('Shift+Slash');
    await help.waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New session' }).focus();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'New session', 'focus was not pulled back');

    // Tab through the whole page from its start: every stop has a name and a visible focus ring.
    await page.getByRole('button', { name: 'New session' }).focus();
    const stops: string[] = ['New session'];
    for (let i = 0; i < 80; i++) {
      await page.keyboard.press('Tab');
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (el === null || el === document.body) return { name: 'body', ring: true, terminal: false };
        const terminal = el.closest('[data-testid="terminal"]') !== null;
        const style = getComputedStyle(el);
        const ring = (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none';
        const labelledBy = el.getAttribute('aria-labelledby');
        const labels = (el as HTMLInputElement).labels;
        const name = el.getAttribute('aria-label') ?? (labelledBy !== null ? document.getElementById(labelledBy)?.textContent : undefined) ?? (labels !== null && labels !== undefined && labels.length > 0 ? labels[0]!.textContent : el.textContent);
        return { name: (name ?? '').trim(), ring, terminal };
      });
      if (stop.terminal) {
        // The terminal takes Tab as a key for the agent: F6 is the way on.
        stops.push('terminal');
        await page.keyboard.press('F6');
        break;
      }
      assert.ok(stop.name !== '', `stop ${i} has a name`);
      assert.ok(stop.ring, `stop ${i} (${stop.name}) shows focus`);
      stops.push(stop.name);
    }
    for (const name of ['New session', 'Commands Ctrl+K', 'Shortcuts ?', 'Focus mode', '◆ 1 needs you', 'terminal']) assert.ok(stops.includes(name), `${name} in ${JSON.stringify(stops)}`);
    // F6 left the terminal for its buttons; F6 again moves to the next pane, the inbox, then the sessions, and Tab
    // goes on from there. Shift+F6 goes back.
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-action')), 'stop');
    await page.keyboard.press('F6');
    assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('item-open')), 'F6: the inbox\'s first item');
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => document.activeElement?.closest('.inbox') !== null), 'Tab stays in the inbox');
    await page.keyboard.press('F6');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-current')), 'true', 'F6: the shown session\'s row');
    await page.keyboard.press('Shift+F6');
    assert.ok(await page.evaluate(() => document.activeElement?.closest('.inbox') !== null), 'Shift+F6: back to the inbox');
    await page.keyboard.press('Shift+F6');
    assert.ok(await page.evaluate(() => document.activeElement?.closest('[data-testid="terminal"]') !== null), 'Shift+F6: the terminal');
    await page.keyboard.press('F6');
    await axeCheck(page, 'the dashboard');

    // Reduced motion: no transitions, and the cursor doesn't blink.
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('button')!).transitionDuration), '1e-06s');
    assert.deepEqual(errors, []);
    await page.getByRole('button', { name: 'Stop' }).click();
    await eventually(() => coordinator.sessions.views().find((v) => v.id === id)?.status !== 'running');
    // Close & remove from the palette only opens the session's own confirmation; Esc there keeps the session.
    await page.getByRole('button', { name: 'Close & remove' }).waitFor();
    await page.getByRole('button', { name: 'Close & remove' }).focus();
    await page.keyboard.press('Control+KeyK');
    await page.keyboard.type('a11y');
    await page.keyboard.press('Tab');
    await palette.getByRole('option', { name: /^Close & remove .*\(asks first\)$/ }).click();
    await page.getByRole('group', { name: 'Confirm removal' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Keep');
    assert.ok(coordinator.sessions.views().some((v) => v.id === id), 'nothing removed yet');
    await page.keyboard.press('Escape');
    await page.getByRole('group', { name: 'Confirm removal' }).waitFor({ state: 'detached' });
    assert.ok(coordinator.sessions.views().some((v) => v.id === id), 'kept');
    // Esc puts focus back on Close & remove, as a dialog returns it to its opener (not on the page).
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Close & remove');
    await context.close();
  });

  it('a held key acts only where it went down: held Enter never reaches the agent, Stop or Remove after a palette entry or a button moved focus', async () => {
    const link = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const { errors } = await watch(page);
    await page.goto(link.codeUrl!);
    /** Enter pressed and held: the first keydown, `repeats` auto-repeat keydowns ~30 ms apart, then the keyup. */
    const holdEnter = async (repeats = 5) => {
      await page.keyboard.down('Enter');
      await new Promise((resolve) => setTimeout(resolve, 550));
      for (let i = 0; i < repeats; i++) {
        await page.keyboard.down('Enter'); // already down: Playwright sends it as a repeat
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await page.keyboard.up('Enter');
    };
    const gots = async () => ((await terminalText(page)).match(/got/g) ?? []).length;

    // A held Enter on New session opens the launcher once and doesn't submit it.
    await page.getByRole('button', { name: 'New session' }).focus();
    await holdEnter();
    await page.getByRole('form', { name: 'New session' }).waitFor();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('held-keys');
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.getByRole('status').filter({ hasText: 'Connected' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
    const id = coordinator.sessions.views().find((v) => v.name === 'held-keys')!.id;

    // In the terminal a held key still repeats for the agent.
    await page.locator('[data-testid="terminal"]').click();
    await page.keyboard.down('x');
    for (let i = 0; i < 4; i++) await page.keyboard.down('x');
    await page.keyboard.up('x');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got xxxxx'));

    // 1. Palette, Tab, Open with a held Enter: focus lands in the terminal, and no repeat reaches the agent.
    await page.keyboard.press('F6');
    const before = await gots();
    await page.keyboard.press('Control+KeyK');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.waitFor();
    await page.keyboard.type('held-keys');
    await page.keyboard.press('Tab');
    await palette.getByRole('option').filter({ hasText: /^Open held-keys/ }).waitFor();
    await holdEnter();
    await palette.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="terminal"]') !== null);
    await page.keyboard.type('marker');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('got marker'));
    assert.equal(await gots(), before + 1, 'only the line typed afterwards reached the agent');

    // 2. Palette, Stop… with a held Enter: focus on Stop, and the session still runs.
    await page.keyboard.press('F6');
    await page.keyboard.press('Control+KeyK');
    await page.keyboard.type('held-keys');
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    await holdEnter();
    await palette.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-action') === 'stop');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(coordinator.sessions.views().find((v) => v.id === id)?.status, 'running', 'a held Enter did not press Stop');

    // IME: an Enter that commits composed text runs nothing in the palette, and a composing key is no shortcut.
    await page.keyboard.press('Control+KeyK');
    await page.keyboard.type('held');
    await page.locator('#palette-input').dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229, bubbles: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await palette.count(), 1, 'the palette is still open');
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    await page.locator('.session-head [data-action="stop"]').dispatchEvent('keydown', { key: '?', code: 'Slash', shiftKey: true, isComposing: true, keyCode: 229, bubbles: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await page.locator('dialog[open]').count(), 0, 'no shortcut while composing');

    // 3. Stopped: a held Enter on Close & remove opens the confirmation with Keep focused, and removes nothing;
    // holding Enter on Remove itself needs a fresh press there.
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByRole('button', { name: 'Close & remove' }).waitFor();
    await page.getByRole('button', { name: 'Close & remove' }).focus();
    await holdEnter();
    const confirm = page.getByRole('group', { name: 'Confirm removal' });
    await confirm.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Keep');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(coordinator.sessions.views().some((v) => v.id === id), 'a held Enter removed nothing');
    await confirm.getByRole('button', { name: 'Keep' }).click();
    await confirm.waitFor({ state: 'detached' });
    assert.ok(coordinator.sessions.views().some((v) => v.id === id), 'kept');
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('Cancel during a hung launch frees Start, and the late answer closes nothing; a launch gives up after 30 s', async () => {
    const link = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
    const context = await browser.newContext();
    // The 30 s the launch waits, made 1.5 s here: the page's own AbortSignal.timeout, shortened for that one value.
    await context.addInitScript(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms: number) => timeout(ms === 30_000 ? 1500 : ms);
    });
    const page = await context.newPage();
    const { errors } = await watch(page);
    await page.goto(link.codeUrl!);
    let release: () => void = () => {};
    let hang = true;
    await page.route('**/api/sessions', async (route) => {
      if (route.request().method() !== 'POST' || !hang) return route.continue();
      // The coordinator gets the request at once; only its answer is held back, as from a slow launch.
      const response = await route.fetch();
      await new Promise<void>((resolve) => (release = resolve));
      return route.fulfill({ response }).catch(() => {}); // the page may have stopped waiting
    });
    const form = page.getByRole('form', { name: 'New session' });
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('hung-first');
    await page.getByRole('button', { name: /^Start session/ }).click();
    await page.getByRole('button', { name: 'Starting…' }).waitFor();
    await form.getByRole('button', { name: 'Cancel' }).click();
    await form.waitFor({ state: 'detached' });
    // Reopened, Start works at once, and what is typed stays when the first request ends.
    await page.getByRole('button', { name: 'New session' }).click();
    const start = page.getByRole('button', { name: 'Start session' });
    assert.equal(await start.getAttribute('aria-disabled'), null, 'Start is free again');
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('reopened-launch');
    hang = false;
    release();
    await eventually(() => coordinator.sessions.views().some((v) => v.name === 'hung-first'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await form.count(), 1, 'the late answer did not close the new launcher');
    assert.equal(await page.getByLabel('Name (optional)').inputValue(), 'reopened-launch', 'nor drop what was typed');
    await start.click();
    await form.waitFor({ state: 'detached' });
    await eventually(() => coordinator.sessions.views().some((v) => v.name === 'reopened-launch'));
    // A launch nobody answers gives up with a message, and Start is free again.
    hang = true;
    await page.getByRole('button', { name: 'New session' }).click();
    await page.getByLabel(/^Folder/).fill(work);
    await page.getByLabel('Name (optional)').fill('never-answered');
    await page.getByRole('button', { name: /^Start session/ }).click();
    await page.getByText(/Hangar didn't answer within 30 s\. The session may still start: check the sidebar\./).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start session' }).getAttribute('aria-disabled'), null);
    hang = false;
    release();
    assert.deepEqual(errors.filter((e) => !/Failed to load resource|ERR_FAILED|aborted/i.test(e)), []);
    await context.close();
  });

  it('a slow launch starts one session: a held Enter on Start or in a field, and Enter pressed again, all wait for it', async () => {
    const link = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const { errors } = await watch(page);
    await page.goto(link.codeUrl!);
    let posts = 0;
    // Every launch's request takes 800 ms, more than a key's repeat delay.
    await page.route('**/api/sessions', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      await new Promise((resolve) => setTimeout(resolve, 800));
      return route.continue();
    });
    const holdEnter = async () => {
      await page.keyboard.down('Enter');
      await new Promise((resolve) => setTimeout(resolve, 550));
      for (let i = 0; i < 8; i++) {
        await page.keyboard.down('Enter');
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await page.keyboard.up('Enter');
    };
    const named = (name: string) => coordinator.sessions.views().filter((v) => v.name === name).length;
    const launch = async (name: string, press: () => Promise<void>) => {
      await page.getByRole('button', { name: 'New session' }).click();
      await page.getByLabel(/^Folder/).fill(work);
      await page.getByLabel('Name (optional)').fill(name);
      const before = posts;
      await press();
      await page.getByRole('form', { name: 'New session' }).waitFor({ state: 'detached' });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(named(name), 1, `${name}: one session`);
      assert.equal(posts - before, 1, `${name}: one request`);
    };
    await launch('slow-held-start', async () => {
      await page.getByRole('button', { name: /^Start session/ }).focus();
      await holdEnter();
    });
    await launch('slow-held-field', async () => {
      await page.getByLabel('Name (optional)').focus();
      await holdEnter();
    });
    // Enter pressed twice (not held: no repeat for the key guard to drop), and a double click: the launcher waits
    // for the first request, and says so.
    await launch('slow-twice', async () => {
      await page.getByRole('button', { name: /^Start session/ }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Starting…' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Starting…' }).getAttribute('aria-disabled'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Starting…', 'focus stays on the button');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
    });
    await launch('slow-double-click', () => page.getByRole('button', { name: /^Start session/ }).dblclick());
    assert.deepEqual(errors, []);
    await context.close();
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
    // Stacked, the terminal is below the sidebar (many sessions by now): scroll to it as a person would, since
    // xterm draws nothing while it is off screen.
    await page.locator('[data-testid="terminal"]').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('[data-testid="terminal"] .xterm-rows')?.textContent?.includes('fake agent ready'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal page scroll');
    // Stacked, the usage panel starts as one line.
    assert.equal(await page.getByRole('button', { name: 'Account usage' }).getAttribute('aria-expanded'), 'false');
    const summary = await page.locator('.usage-summary').boundingBox();
    assert.ok(summary !== null && summary.height < 30, `one line: ${JSON.stringify(summary)}`);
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
