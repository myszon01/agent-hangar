# Spike: PTY backend and agents on Windows, macOS and Linux (delivery step 1.5)

Date: 2026-12-30. Code: `spikes/pty/` (throwaway). Workflow: `.github/workflows/spike-pty.yml`, run on GitHub's
`ubuntu-latest`, `macos-latest` (arm64) and `windows-latest` with Node 24 and 26. The workflow only reports: it
never fails on a finding and is not part of `ci-ok`.

## Questions

From [architecture §14](../architecture.md#14-delivery-plan), step 1.5:

1. Do node-pty's prebuilt binaries load when installed the way `npx` installs (go/no-go for the easy install)?
2. ConPTY with `.cmd` shims, OSC 9 passthrough and resize.
3. Does each of the four agents honour its injected hook? Record real payloads as contract-test fixtures.
4. The replay-boundary question of [§7](../architecture.md#7-reconnect-and-resync).
5. Do Claude Code subagents share the parent's `session_id` in hook payloads?

## Method

`install-and-probe.mjs` installs a candidate into an empty directory with `npm install` and no lockfile, which is
what `npx` does. It runs in three variants:

- default, with install scripts;
- with `--ignore-scripts`;
- on Linux and macOS, with no build tools: `PATH` holds only `node` and `sh`, and `CC`/`CXX` point nowhere, as on a
  machine without python, make or a compiler.

`probe.mjs` then checks:

- **load**: the module loads.
- **spawn**: a Node child starts in an 80×24 PTY and sees a TTY.
- **osc9, osc777, bell**: OSC 9, OSC 777 and BEL written by the child reach the PTY output.
- **input**: a typed line reaches the child.
- **resize**: the child sees 120×40.
- **exitCode**: exit code 3 is reported.
- **args**: arguments with spaces, non-ASCII characters and an empty string arrive intact.
- **cmd shims (Windows)**: the same, through a `.cmd` shim spawned directly and through `cmd.exe /d /s /c`.
- **kill, killTree**: `pty.kill()` ends the child and its grandchild.
- **killGroup (Unix)**: signalling the process group, as the host would.

`agents.mjs` installs the pinned agent CLIs and starts each one through a PTY (on Windows through npm's `.cmd`
shim). It then tries the hooks Hangar would inject, **with no credentials**: credential-like environment variables
are dropped, and `HOME`, the config directories and `CODEX_HOME` are empty temporary directories.

Candidates: `node-pty@1.1.0` (upstream), `@homebridge/node-pty-prebuilt-multiarch@0.15.0` and
`@lydell/node-pty@1.2.0-beta.19`.

## Results: PTY

`ok` everywhere unless listed. Node 24 and 26 gave the same results on every OS.

Whether a candidate compiled is the probe's `compiled` check (a `build/Release` binary exists after install).

| Candidate | Linux x64 | macOS arm64 | Windows x64 |
|---|---|---|---|
| `node-pty@1.1.0` | Compiles from source at install (8–12 s). **Fails to install without build tools.** With `--ignore-scripts` it can't load (no Linux prebuild). | Installs and loads, but **every spawn fails** (`posix_spawnp failed`): the prebuilt `spawn-helper` is mode `644`, not executable. Same with and without scripts. | ok (prebuilds; install 7–21 s). |
| `@homebridge/node-pty-prebuilt-multiarch@0.15.0` | ok in every variant (bundled prebuild, no compile) | ok in every variant | ok in every variant |
| `@lydell/node-pty@1.2.0-beta.19` | ok in every variant | ok in every variant | ok in every variant |

Checks that behaved the same for every candidate that could spawn:

- **OSC 9, OSC 777 and BEL** pass through on all three OSes, ConPTY included. ConPTY reorders: it emits the BEL
  ahead of the text it was written with, injects an OSC 0 title (the program's path) at start, and answers a
  resize with `CSI 8;rows;cols t` plus a full repaint of the screen.
- **Resize** reaches the child on all OSes. On Windows a Node child sees console resizes only while its stdin is
  in raw mode (libuv's limitation); real agents run in raw mode.
- **Arguments** (spaces, non-ASCII, empty) arrive intact, directly and through a `.cmd` shim.
- **`.cmd` shims on Windows** run when spawned directly. `CreateProcess` starts `cmd.exe` for them implicitly,
  so a direct `.cmd` spawn is subject to cmd.exe's parsing, exactly like the explicit `cmd.exe /d /s /c` form.
  For the explicit form, node-pty re-quotes array arguments, so the command line must be passed as one string.
- **Kill**: on Windows, closing the PTY ended the child and its grandchild. On Linux the kernel's hangup took
  the grandchild down as well. On **macOS, `pty.kill()` (SIGHUP to the leader only) left the grandchild running in
  every run**. Signalling the process group (`-pid`, SIGHUP then SIGKILL after 500 ms) ended it on Linux and macOS.
- **Zombies**: in a container without a reaping init, a killed grandchild stays a zombie for a while, and
  `kill(pid, 0)` still succeeds for it. Liveness checks must treat a zombie as dead (`/proc/<pid>/stat` state `Z`
  on Linux, `ps -o stat=` on macOS).

## Results: agents

Pinned versions: Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.19.6, pi 0.73.1.

- The agents job runs through `@homebridge/node-pty-prebuilt-multiarch@0.15.0`, the chosen module. (Its first runs
  used `@lydell/node-pty`, the fallback; the results were the same.)
- **All four install and start through a PTY** on all three OSes and print their version. On Windows this goes
  through npm's `.cmd` shims.
- **Claude Code honours `--settings` hooks** on Linux, macOS and Windows, before login and with no credentials.
  `SessionStart`, `UserPromptSubmit` and `SessionEnd` fire. This was seen only in print mode (`claude -p`), which
  then exits with "Not logged in". The interactive TUI, which is what Hangar runs, is checked in step 5. `Stop` and `Notification` need a real turn, so they
  didn't fire. The hook process inherits `AGENT_HANGAR_SESSION_ID`.
- The hook command form `"<node>" "<script>" <event>` worked on all three OSes, Windows included. The Windows
  hook shell is recorded under [Hook shell on Windows](#hook-shell-on-windows).
- On macOS the payload's `cwd` is the realpath (`/private/var/…` for a `/var/…` temp dir). Comparisons must use
  `fs.realpath.native`, as §10 says.
- **Codex** accepts `-c notify=[…]` but needs a login before the first turn, so `notify` didn't fire.
- **OpenCode and pi** weren't tried with hooks: their events need a model turn.

Fixtures: Claude Code 2.1.358 `SessionStart`, `UserPromptSubmit` and `SessionEnd` payloads per OS are in
`test/fixtures/hooks/claude-code/2.1.358/`. Machine paths are replaced by `<home>`, `<cwd>` and
`<project-slug>`; the session IDs are the random ones from the CI run. They are written only by
`spikes/pty/extract-fixtures.mjs` from the agents job's log, never by hand.

### Hook shell on Windows

**Claude Code 2.1.358 runs hook commands through Git Bash on Windows.** The agent probe ran from PowerShell
with every shell marker removed from the parent environment (`MSYSTEM`, `SHELL`, `_`, `PROMPT`, …; the run logged
that none were present). The hook still saw `MSYSTEM=UCRT64`, `SHELL=C:\Program Files\Git\bin\bash.exe` and
bash's `_` export, which `cmd.exe` doesn't set.

Consequences:

- The Windows encoder for Claude hook commands is the POSIX one: each element single-quoted, with `'` written as
  `'\''`. That makes `$`, backticks, `"`, `%` and spaces inert. Windows paths with backslashes are fine inside
  single quotes. (The spike's double-quoted form also worked, but bash still expands `$` and backticks inside
  double quotes.)
- `doctor` on Windows checks that Git for Windows is installed, because Claude's hooks need it. This was observed
  on GitHub's runner, which has Git; the behaviour without Git is not tested (see below).

## Not answered by this spike

| Question | Why | Proposed next step |
|---|---|---|
| `Stop`/`Notification` (Claude), `notify` (Codex), OpenCode plugin and pi extension payloads | They need a logged-in agent and a model turn. CI has no credentials, and adding API keys to CI is a maintainer decision (cost, secrets). | Record them once by hand in the adapter PRs (steps 5 and 7), or the maintainer adds a CI key for a scheduled recording job. **maintainer decision (2026-12-30): record them by hand**, under the five conditions in [architecture §14](../architecture.md#14-delivery-plan): a throwaway account the maintainer sets up (no credentials ever pass through Hangar's agents), an empty temporary project with synthetic prompts, a scrubber for usernames, home directories, hostnames, absolute paths, emails and model output, a CI check over `test/fixtures` that fails on anything left, and fixtures written only by the extract script, with the agent version, the OS and "recorded by hand" in their README entry. The scrubber and check land first, in step 5 or 7. The current scrubber only knows the spike's temporary directories, so it isn't enough. |
| Claude subagents and `session_id` | Needs real turns. | Same as above, in step 5. |
| Hooks in the interactive TUI | The spike saw hooks only in `claude -p` print mode, before it exited "Not logged in". | Step 5, with the fake-agent tests and one hand-recorded run. |
| The Windows hook encoder | The Git Bash single-quote encoding is inferred from the shell markers, not tested with hostile paths. | Before the `$`/backtick refusal is dropped (step 5): real Claude hooks with paths containing spaces (`C:\Program Files\nodejs`), `'`, `$`, `%` and non-ASCII. |
| Replay boundary (§7): snapshot vs safe boundary plus repaint | Not started; it needs the four TUIs running real turns to be meaningful. ConPTY's full repaint on resize is a point for option 2 on Windows. | Spike before step 6, as §7 already plans. |
| Windows without Git for Windows | GitHub's runner has Git, so the hook shell question has only one data point. | `doctor` checks, and the adapter test runs on a runner without Git if one is available. |

## Decision

**Use `@homebridge/node-pty-prebuilt-multiarch`, pinned to an exact version, as the PTY backend.**

**Decided by the maintainer on 2026-12-30**, on the proposal below, with these conditions:

- The exact version is pinned, and `node-addon-api` is pinned exactly too (or an `npm-shrinkwrap.json` is
  shipped), so `npx` users get exactly what we tested.
- The module stays behind the session host's backend interface, so switching back to upstream `node-pty` is a
  one-line dependency change.
- On each upstream `node-pty` release we re-check whether it ships working Linux prebuilds and a correct macOS
  `spawn-helper` mode, and switch back when it does ([architecture §14](../architecture.md#14-delivery-plan)).
- `@lydell/node-pty` is a documented fallback only, not a dependency.

The reasoning:

- Upstream `node-pty@1.1.0` fails `npx agent-hangar` on two of the three OSes: Linux without build tools can't
  install it, and macOS can't spawn with it at all. That fails the go/no-go for the easy install.
- Homebridge passed every check on every OS and Node version. It works with and without install scripts, and
  needs no compiler. It bundles prebuilds for more targets than we need (linux-musl, arm, ia32).
- It is maintained by an organisation with several maintainers and has stable versions. Its install scripts only
  touch the local filesystem: they check that the prebuild loads, and compile only if it doesn't.
- `@lydell/node-pty` also passed everything and has no install scripts at all. But it is a single-maintainer beta,
  so it is the fallback if homebridge stalls.
- Both are forks with node-pty's API. The host wraps the module behind its own interface (step 3), so the choice
  stays swappable.

### Supply chain

A lockfile doesn't protect `npx` users: npm ignores a dependency's `package-lock.json`, so `npx agent-hangar`
resolves our dependencies' ranges afresh. The measures are:

- **Exact pins** in `package.json` for the PTY module *and* its one dependency, `node-addon-api` (homebridge asks
  for `^8.9.0`; we add it as a direct dependency at the exact version so the range resolves to it). The shrinkwrap
  already pins it for npm, so the direct pin is redundant there, but it stays (security review of the step 3a
  PR). yarn and pnpm ignore `npm-shrinkwrap.json`. With npm and yarn's flat installs, a direct `8.9.2` makes the
  PTY module's `^8.9.0` dedupe to it. It is also the form of the maintainer's condition. (pnpm still resolves
  the range for the PTY module on its own, so pnpm users get the newest 8.x.)
- **`npm-shrinkwrap.json`** in the published package (npm honours a shrinkwrap under `npx`), with integrity hashes,
  generated in the release job. Decided in step 3, when the dependency lands; this is a maintainer-visible release
  change, so it goes in that PR's approval request.
- **Each bump's diff is reviewed**, the prebuilt binaries included (their hashes are recorded in the PR).
- The native module is loaded **only in the session host**; the coordinator and `notify` never load it.

**The PTY package runs install scripts under `npx`.** `install` is `node scripts/prebuild.js || node-gyp
rebuild`; `postinstall` is `node scripts/post-install.js`. Read for 0.15.0: `prebuild.js` checks that the
prebuild for this platform exists and *loads*, and exits non-zero otherwise; `post-install.js` deletes stray files
from `build/Release` and, on Windows, copies the bundled `conpty.dll`. Neither touches the network or anything
outside the package directory. If `npm_config_build_from_source=true` is set, prebuild.js deletes the prebuilds and
forces a compile.

**When the prebuild doesn't load** (a glibc older than the prebuild's, an architecture without a prebuild such as
FreeBSD or linux-ppc64), the install script falls back to `node-gyp rebuild`: the same compile that fails without
build tools, which is why we rejected upstream. It only happens off the tested platforms, but then the user sees
an npm error. Step 3 handles it: the session host catches the module's load failure and exits with an error that
names the platform, the glibc version, and the two ways out (install build tools: `build-essential` and
`python3`, or Xcode command-line tools; or run on a supported platform). `doctor` runs the same load check and
prints the same advice.

## Changes to the architecture

Applied in `docs/architecture.md` with this spike:

- §10: the PTY package, group signalling on Linux and macOS, zombie-aware liveness, and the ConPTY notes.
- §10 and §6.11: the `cmd.exe` metacharacter refusal applies to any `.cmd` or `.bat` target, including a direct
  spawn.
- §4.3: the host signals the process group of a session leader it spawned, only while it tracks the leader and after checking its group and session IDs. That needs a negative PID, which the
  old wording forbade.
- §14: step 1.5 status and the items above.
