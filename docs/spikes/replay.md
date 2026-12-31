# Spike: replay boundaries (before delivery step 6)

Date: 2026-12-31. Code: `spikes/replay/` (throwaway). Decides the open question of
[architecture §7](../architecture.md#7-reconnect-and-resync): when a viewer's replay can't start at the
beginning of the stream (its bytes were evicted from the 2 MiB ring), how does its terminal end up right?

1. **Terminal-state snapshot**: a headless terminal emulator (`@xterm/headless` + the serialize addon) per session
   in the coordinator, fed from the stream; a late viewer gets a serialized screen, then live output.
2. **Safe boundary + forced repaint**: the host notes offsets where the output was between escape sequences and
   UTF-8 characters (checkpoints); replay starts at one, and the program is asked to repaint (resize by one
   column and back, which full-screen programs answer with a redraw).

## Method

`replay.mjs` runs five programs in an 100×30 PTY (`@homebridge/node-pty-prebuilt-multiarch`, as the host does),
drives each with keystrokes, and records the output stream:

- **inline (Ink-like)**: `inline.mjs`, a stand-in for Claude Code's renderer (Ink): history printed above, a box
  at the bottom redrawn in place every 40 ms with relative cursor moves, bracketed paste on, cursor hidden, a full
  redraw on resize. Claude Code itself (and Codex, OpenCode, pi) need a logged-in account, which this spike
  doesn't use; see [What this didn't test](#what-this-didnt-test).
- **vim** (paging, an edit with non-ASCII, a vertical split), **less** (paging, a search), **top** (refreshing
  every 0.3 s) and **tmux** (two panes, `less` in one, a shell command in the other): full-screen programs on the
  alternate screen, with application cursor keys, bracketed paste and focus events between them.

It then resizes the PTY by one column and back and records the repaint. The truth is a fresh headless terminal fed
the whole stream, then the repaint. Each option is compared with it at 20 cut points spread over the second half
of the stream: the share of the 3,000 cells whose character matches, and whether the modes are right (alternate
screen, application cursor keys, bracketed paste, mouse tracking, focus events, cursor visibility). Option 2 uses
the real host code, `src/host/vt.ts` (`VtTracker`, `modePreamble`), with a checkpoint every 4 KiB.

## Results (Linux x64, Node 26)

Cells matching, % (average and worst of 20 cuts); modes right, out of 20 cuts.

| Program | Stream | Repaint | Cut, no repaint | Cut + repaint | Checkpoint + modes + repaint | Modes right: cut / checkpoint | Snapshot (alone / + repaint) | Checkpoint cost | Snapshot cost |
|---|---|---|---|---|---|---|---|---|---|
| inline (Ink-like) | 66 KiB | 11.6 KiB | 63.2 (61.2) | 100 (100) | 100 (100) | 0 / 19 | 100 / 100, cursor shown wrongly | 2.9 ms, 17 checkpoints | 8 ms, ~0.6 MiB |
| vim | 88 KiB | 6.4 KiB | 84.8 (63.7) | 100 (100) | 100 (100) | 0 / 19 | 100 / 100 | 3.7 ms, 22 | 9 ms, 0.5–1.3 MiB |
| less | 61 KiB | 3.7 KiB | 98.9 (82.5) | 100 (100) | 100 (100) | 0 / 20 | 100 / 100 | 2.9 ms, 16 | 4 ms, ~0.5 MiB |
| top | 26 KiB | 8.4 KiB | 80.7 (57.0) | 100 (100) | 100 (100) | 0 / 17 | 100 / 100, cursor shown wrongly | 0.8 ms, 7 | 3 ms, ~0.3 MiB |
| tmux | 58 KiB | 6.7 KiB | 97.9 (77.1) | 100 (100) | 100 (100) | 0 / 19 | 100 / 100 | 1.6 ms, 15 | 8 ms, ~1.4 MiB |

Costs are to process the whole stream once; the snapshot's memory is the heap growth of one headless terminal
with 1,000 lines of scrollback, and varies with garbage collection. Two runs gave the same match figures.

What the numbers say:

- **A cut alone is wrong**, by up to half the screen: replay that starts mid-stream draws onto a screen that never
  saw the clears, cursor moves and region set-up before it.
- **The repaint fixes the screen** in every program and at every cut, with or without a checkpoint: each answered
  the resize with a full redraw (3.7–11.6 KiB).
- **The repaint doesn't fix the modes**: a cut never had the right ones (0 of 20, in every program), so after
  a reconnect arrow keys, paste and the alternate screen would behave wrongly until the program happened to set
  them again. Starting at a checkpoint with its modes in front fixes that. The misses (1 to 3 of 20) are the cuts in
  the stream's last 4 KiB, after its last checkpoint, where the spike has nothing to start from; Hangar always
  does, because replay starts at the ring's first byte, which has checkpoints after it.
- **The snapshot gets the screen right but not all modes** (the serialize addon doesn't restore a hidden cursor),
  costs about half a megabyte to well over a megabyte of heap per session in the coordinator, adds a dependency
  (against L12), and is lost when the coordinator restarts. The checkpoints cost a few milliseconds per 100 KiB
  (about 30 MB/s on one core) and a few hundred bytes per session, live in the host, and survive a coordinator
  restart.

## Decision

**Option 2: checkpoints and modes in the host, a repaint from the coordinator.**

- The host runs each session's output through `VtTracker` and keeps a checkpoint (offset and modes) every 4 KiB
  of output, at a byte where no sequence or character is open. Only the latest 2,048 are kept.
- A viewer whose offset is still in the ring gets exactly the bytes after it: its own terminal already has the
  state, as before. A viewer that needs bytes the ring has evicted (a `gap`) gets replay from the first checkpoint
  in the ring, with that checkpoint's modes in front (`modePreamble`), and the coordinator then asks the program
  to repaint: resize by one column and back.
- A program that doesn't redraw on a resize (a plain shell printing lines) shows the history from the checkpoint
  on, which for line output is what the user expects.

## What this didn't test

- **The real agents.** Claude Code, Codex, OpenCode and pi need logged-in accounts, which this spike doesn't
  use. The Ink-like stand-in has the shape that matters (inline, relative redraws, a redraw on resize), and the
  client acceptance pass of the step 6 PR runs the real Claude Code through a reconnect with an evicted ring.
- **Windows and macOS.** The tracker is plain byte parsing, the same on every OS. ConPTY repaints on every
  resize by itself ([pty spike](pty.md)), which is the behaviour option 2 needs; macOS's PTY behaves like Linux's.
