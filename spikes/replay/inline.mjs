// Spike stand-in (docs/spikes/replay.md): an inline TUI like an Ink app, not shipped.
// Like an Ink app (Claude Code): history printed above, a box at the bottom redrawn in place; full redraw on resize.
let n = 0, frame = 0, drawn = 0;
process.stdout.write('\x1b[?2004h\x1b[?25l');
const box = () => { const w = Math.min(process.stdout.columns, 60); return ['┌' + '─'.repeat(w - 2) + '┐', `│ thinking ${'.'.repeat(frame % 4).padEnd(3)} turn ${n}`.padEnd(w - 1) + '│', `│ ✻ tokens ${frame * 37}`.padEnd(w - 1) + '│', '└' + '─'.repeat(w - 2) + '┘']; };
const draw = () => { let out = drawn ? `\x1b[${drawn}A\x1b[J` : ''; const b = box(); out += b.join('\r\n') + '\r\n'; drawn = b.length; process.stdout.write(out); };
setInterval(() => { frame++; if (frame % 5 === 0) { process.stdout.write(`\x1b[${drawn}A\x1b[J` + `● turn ${n++}: édité ${'word '.repeat(n % 12)}\r\n`); drawn = 0; } draw(); }, 40);
process.on('SIGWINCH', () => { process.stdout.write('\x1b[2J\x1b[3J\x1b[H'); drawn = 0; draw(); });
process.stdin.setRawMode?.(true); process.stdin.resume();
