// Spike: replay boundaries (docs/spikes/replay.md, architecture section 7). Throwaway, not shipped.
// Runs real full-screen programs in a PTY, records their output, cuts the stream at 20 points and compares a
// fresh terminal after each option's replay with the truth (the whole stream).
//
// Needs Linux or macOS with vim, less, top and tmux, and two packages only this script uses:
//   npm i --no-save --prefix spikes/replay @xterm/headless@6 @xterm/addon-serialize
//   node spikes/replay/replay.mjs
import { createRequire } from 'node:module';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const pty = require(path.join(repo, 'node_modules/@homebridge/node-pty-prebuilt-multiarch'));
const { Terminal } = require(path.join(here, 'node_modules/@xterm/headless'));
const { SerializeAddon } = require(path.join(here, 'node_modules/@xterm/addon-serialize'));
const { VtTracker, modePreamble } = await import(pathToFileURL(path.join(repo, 'src/host/vt.ts')).href);

const COLS = 100, ROWS = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-spike-'));
const big = path.join(work, 'big.txt');
fs.writeFileSync(big, Array.from({ length: 3000 }, (_, i) => `line ${i} ${'é'.repeat(i % 7)} ${'x'.repeat(i % 60)}`).join('\n'));
const scripts = [
  { name: 'inline (Ink-like)', file: process.execPath, args: [path.join(here, 'inline.mjs')], steps: [5000] },
  { name: 'vim', file: 'vim', args: ['-u', 'NONE', '-N', '-n', '+syntax on', big], steps: [800, 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 300, 'ihello ✓ wörld\x1b', 300, ':vsplit\r', 400, 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', 200, '\x06', '\x17w', 200, 'Gk', 300] },
  { name: 'less', file: 'less', args: [big], steps: [500, 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 'G', 300, '/line 17\r', 400, 'n', 300] },
  { name: 'top', file: 'top', args: ['-d', '0.3'], steps: [6000] },
  { name: 'tmux', file: 'tmux', args: ['-L', 'spike', '-f', '/dev/null', 'new-session', `less ${big}`], steps: [1000, 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 150, ' ', 300, '\x02"', 500, 'ls -la /usr/bin | head -50\r', 600, '\x02o', 300, 'G', 400] },
];

function screen(term) {
  const out = [];
  const buf = term.buffer.active;
  for (let y = 0; y < ROWS; y++) out.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '');
  return out;
}
const write = (term, data) => new Promise((r) => term.write(data, r));
function modes(term) {
  const m = term.modes;
  return JSON.stringify([term.buffer.active.type, m.applicationCursorKeysMode, m.bracketedPasteMode, m.mouseTrackingMode, m.sendFocusMode, term._core?.coreService?.isCursorHidden]);
}
function match(a, b) {
  let same = 0, total = 0;
  for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) { total++; if ((a[y][x] ?? ' ') === (b[y][x] ?? ' ')) same++; }
  return same / total;
}

const results = [];
for (const s of scripts) {
  const p = pty.spawn(s.file, s.args, { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: '/tmp', env: { ...process.env, TERM: 'xterm-256color', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  const chunks = [];
  p.onData((d) => chunks.push(Buffer.from(d, 'utf8')));
  let exited = '';
  p.onExit((e) => (exited = JSON.stringify(e)));
  for (const step of s.steps) {
    if (typeof step === 'number') await sleep(step);
    else p.write(step);
  }
  await sleep(300);
  const stream = Buffer.concat(chunks);
  // The repaint each option relies on: resize by one column and back, then what the program sends.
  if (exited) { console.error(s.name, 'exited early', exited, Buffer.concat(chunks).toString().slice(-300)); continue; }
  const before = chunks.length;
  p.resize(COLS - 1, ROWS); await sleep(250); p.resize(COLS, ROWS); await sleep(600);
  const repaint = Buffer.concat(chunks.slice(before));
  p.kill(); await sleep(100);
  if (s.name === 'tmux') { try { require('node:child_process').execFileSync('tmux', ['-L', 'spike', 'kill-server']); } catch { /* already gone */ } }

  // Truth: the whole stream, then the repaint.
  const truth = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await write(truth, stream); await write(truth, repaint);
  const want = screen(truth);

  // Option 1 cost: a headless terminal fed the stream, serialized.
  const t0 = performance.now();
  const shadow = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  const ser = new SerializeAddon(); shadow.loadAddon(ser);
  const heap0 = process.memoryUsage().heapUsed;
  await write(shadow, stream);
  const feedMs = performance.now() - t0;
  const t1 = performance.now();
  const snapshot = ser.serialize();
  const serMs = performance.now() - t1;
  const heapKiB = Math.round((process.memoryUsage().heapUsed - heap0) / 1024);
  const snap = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await write(snap, snapshot); await write(snap, repaint);
  const snapMatch = match(screen(snap), want);
  const snapModes = modes(snap) === modes(truth);
  const snapNoRepaint = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await write(snapNoRepaint, snapshot);
  const truthNoRepaint = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await write(truthNoRepaint, stream);
  const snapOnly = match(screen(snapNoRepaint), screen(truthNoRepaint));

  // Option 2: the tracker's checkpoints; cuts at 20 points in the second half of the stream.
  const t2 = performance.now();
  const tracker = new VtTracker(); tracker.feed(stream);
  const trackMs = performance.now() - t2;
  const naive = [], naiveNoRepaint = [], safe = [];
  let naiveModes = 0, safeModes = 0;
  const wantModes = modes(truth);
  for (let k = 1; k <= 20; k++) {
    const cut = Math.floor(stream.length * (0.5 + k / 42));
    const a = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    await write(a, stream.subarray(cut));
    naiveNoRepaint.push(match(screen(a), screen(truthNoRepaint)));
    await write(a, repaint); naive.push(match(screen(a), want)); if (modes(a) === wantModes) naiveModes++;
    const cp = tracker.checkpointFrom(cut);
    const b = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    if (cp !== undefined) { await write(b, modePreamble(cp.modes)); await write(b, stream.subarray(cp.offset)); }
    await write(b, repaint); safe.push(match(screen(b), want)); if (modes(b) === wantModes) safeModes++;
  }
  const avg = (xs) => (100 * xs.reduce((x, y) => x + y, 0) / xs.length).toFixed(1);
  const min = (xs) => (100 * Math.min(...xs)).toFixed(1);
  results.push(`| ${s.name} | ${(stream.length / 1024).toFixed(0)} KiB | ${(repaint.length / 1024).toFixed(1)} KiB | ${avg(naiveNoRepaint)} (min ${min(naiveNoRepaint)}) | ${avg(naive)} (min ${min(naive)}) | ${avg(safe)} (min ${min(safe)}) | ${naiveModes}/20 vs ${safeModes}/20 (${wantModes}) | ${(100 * snapOnly).toFixed(1)} / ${(100 * snapMatch).toFixed(1)}${snapModes ? '' : ' (modes wrong)'} | ${trackMs.toFixed(1)} ms, ${tracker.checkpoints.length} cps | ${feedMs.toFixed(0)} ms + ${serMs.toFixed(0)} ms, ~${heapKiB} KiB, snapshot ${(snapshot.length / 1024).toFixed(0)} KiB |`);
}
console.log('| TUI | stream | repaint | cut, no repaint | cut + repaint | checkpoint + modes + repaint | modes right: cut vs checkpoint | snapshot (alone / + repaint) | tracker cost | headless cost |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const r of results) console.log(r);

process.exit(0);
