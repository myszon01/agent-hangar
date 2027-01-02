# Agent Hangar architecture

Status: draft for v0.1, written 2026-12-30. Owner: maintainer. Changes go through pull requests.

Agent Hangar is a local workspace for running real terminal coding agents (Claude Code, Codex, OpenCode, pi)
side by side. A browser dashboard shows the agents' own terminals through xterm.js and adds what a pile of
terminal windows lacks: sessions grouped by project, an attention inbox fed by each agent's own hooks,
reconnect after a dropped connection or restart, and a command palette.

This document covers the components, the protocols between them, the attention (hook) flow for each agent, and
a threat model for local and remote access. It describes what we intend to build; each section says which parts
are v0.1 and which are only seams for later versions.

## Contents

1. [Scope](#1-scope)
2. [Components](#2-components)
3. [Identities](#3-identities)
4. [Process model and lifecycle](#4-process-model-and-lifecycle)
5. [Protocols](#5-protocols)
6. [Attention and the hook flow per agent](#6-attention-and-the-hook-flow-per-agent)
7. [Reconnect and resync](#7-reconnect-and-resync)
8. [Persistence and configuration](#8-persistence-and-configuration)
9. [Packs (Hangar Crew)](#9-packs-hangar-crew)
10. [Platform notes](#10-platform-notes)
11. [Threat model](#11-threat-model)
12. [Repository layout](#12-repository-layout)
13. [Testing strategy](#13-testing-strategy)
14. [Delivery plan](#14-delivery-plan)
15. [Open questions and dependencies](#15-open-questions-and-dependencies)

## 1. Scope

Decisions already made by the maintainer (not reopened here): Node >= 24, TypeScript, ESM; a React + Vite
dashboard using xterm.js; a standalone Node coordinator serving HTTP, SSE and WebSocket; our own
cross-platform PTY daemon on node-pty (ConPTY on Windows), with tmux only as an optional backend for adopting
existing sessions; macOS, Linux and Windows supported natively; attention from agent hooks, never from the
model calling a tool; distribution as `npx agent-hangar`.

| In v0.1 | Seam only (later) |
|---|---|
| Coordinator, session host, `agent-hangar` CLI | Shared browser (Playwright/Chromium supervisor), v0.2 |
| Dashboard: sessions, project groups, real terminal | Phone PWA and any remote access, v0.2 |
| Launcher for Claude Code, Codex, OpenCode, pi | MCP gateway for connectors, v0.2 |
| Attention inbox from injected hooks, bell/OSC fallback | Plan board and dispatch engine, v0.3 |
| Reconnect and resync (terminal WS and SSE) | Pack defaults per group (a group-level picker), third-party pack import, v0.3 |
| Command palette | Worktree per session, split view, templates, v0.3 |
| Windows support | |
| Loading crew-core role packs from hangar-crew, and choosing one per session in the launcher (step 9) | Done in 9a, with the language packs too ([9](#9-packs-hangar-crew)) |

"Seam" means: the module boundary, the protocol field or the route prefix exists and is reserved, and the code
fails closed if the feature is asked for, but nothing behind it is built.

## 2. Components

```txt
 Browser tab (dashboard SPA: React + Vite + xterm.js)
   │  HTTP JSON      SSE /api/events      WS /api/sessions/:id/terminal
   ▼
 Coordinator  (standalone Node process, loopback HTTP server)
   │  registry · groups · attention · settings · persistence · auth
   │  agent adapters (claude, codex, opencode, pi) · pack loader
   │
   │  Host protocol v1 (local IPC: Unix socket / Windows named pipe)
   ▼
 Session host  (PTY daemon, detached, outlives the coordinator)
   │  backend: pty (node-pty, ConPTY on Windows)  |  backend: tmux (adopt only, optional)
   ▼
 Agent processes (claude / codex / opencode / pi), each with injected hooks
   │
   │  hooks run:  agent-hangar notify <agent>:<event>   (reads env, posts, exits quietly)
   ▼
 Coordinator  POST /api/hooks/:sessionId   (per-session hook token)
```

### 2.1 `agent-hangar` CLI

One npm bin with subcommands:

| Command | What it does |
|---|---|
| `agent-hangar` / `agent-hangar start` | Starts the coordinator in the foreground (or attaches to a running one), starts the session host if none is running, and opens the dashboard through a `0600` launcher file ([5.6](#56-dashboard-authentication)). The URL it prints carries no code or credential. |
| `agent-hangar notify <agent>:<event>` | The hook entry point. Reads the session from the environment, posts one event, exits 0. Never prints to stdout. See [6.2](#62-the-notify-cli). |
| `agent-hangar host` | Runs the session host daemon (normally started by the coordinator, detached). |
| `agent-hangar open` | Mints a one-time launch code and opens the dashboard in a new tab ([5.6](#56-dashboard-authentication)). |
| `agent-hangar status` | Reads the discovery file and reports whether the coordinator (one `GET /api/health` to the loopback address it names) and the session host (whether its endpoint listens) are up; `--json`. Exits 0 when the coordinator runs, else 1; state it can't read is one redacted line (`"state": "unreadable"` with `--json`), never a stack. Every command but `--help` and `--version` first refuses a Node.js older than 24 (npm's `engines` only warns). |
| `agent-hangar stop` | Stops the coordinator; sessions keep running in the host and the next coordinator adopts them. `--logout` also revokes every dashboard credential. (`--all`, which also ends every session after a confirmation, is not in v0.1 yet.) |
| `agent-hangar doctor` | Checks what Hangar needs, changing nothing (`src/cli/doctor.ts`): Node ≥ 24, the PTY module loads (`ptyLoadFailureMessage`) and, on macOS, its `spawn-helper` is executable; the state, runtime and config folders (exists, plain, writable, private where they must be); the coordinator and session host; each agent on PATH and its version; Git Bash on Windows (Claude Code's hook shell); a snap or Flatpak default browser on Linux; npm; the pack pins, development packs and the usage extensions turned on. `--json`; exits 1 when a check fails. **Read-only and offline**: it makes no folder, file or secret (the host endpoint is found with `existingHostEndpoint`, never created), opens no connection but the coordinator's loopback health check, and runs only `<agent> --version`, `npm --version` and (Linux) `xdg-settings get default-web-browser`, each as an argument array, no shell, 5 s and 4 KiB at most, in `/` (the system drive's root on Windows), with the usage providers' environment allowlist ([6.13](#613-account-usage)) and only PATH's absolute entries. **It never throws**: each check catches its own error and reports it as a FAIL line with a fix (a file where a Hangar folder should be, an unreadable folder, a coordinator.json that isn't JSON); a last guard in the CLI prints one redacted line, or `{"error": …}` with `--json`, never a stack. A settings.json that can't be read or isn't a JSON object, a development folder that is missing or holds no pack, and a usage extension whose pack isn't there each warn. **Nothing personal in its output**: of a `--version` answer only the version token is kept; of settings.json only whether it loads and whether development packs are on; no environment value; the home folder as `~` in every path (its real path, a non-normalized HOME, USERPROFILE and the Windows spellings too) and any other user's folder as `<user>`, with a last pass over the whole output, so it can go into a bug report (tested with a planted variable and a home path). |

The CLI starts fast: `notify` must not load the coordinator, React, or node-pty. It is a separate entry module
that imports only `node:` built-ins, `src/protocol` and `src/platform`.

### 2.2 Coordinator

A standalone Node process using `node:http` and `ws` (no Express). It owns:

- **Session registry**: the dashboard's view of each session (name, cwd, agent kind, status, group, colour,
  conversation reference, attention). It is projected to the browser through an allowlist of fields (see
  [3](#3-identities)); PIDs, pipe paths, hook tokens and conversation file paths stay server-side.
- **Launch**: validates the request, canonicalises cwd, resolves the agent executable, builds the argument array
  and environment through the agent adapter (hook injection included), and asks the host to spawn.
- **Groups**: automatic buckets plus durable custom groups. An automatic bucket is keyed by the repository's git
  common dir when the cwd is inside a git repository (so worktrees of one repo share a bucket), otherwise by the
  canonical cwd. Group rules are pure model functions shared with the SPA
  (so keyboard and drag-and-drop follow the same rules). Writes carry a revision number; a stale revision gets
  `409` instead of silently overwriting another window. A session outside any custom group shows in its
  automatic bucket, sessions of a deleted custom group fall back to theirs, and a session can't be moved into
  another repository's bucket (`src/protocol/groups.ts`).
  **Names** follow one rule (`checkGroupName`), which the dashboard applies as you type and the coordinator on
  every write (a `422 invalid_group` that says which part failed): NFC, runs of spaces of any kind (no-break,
  ideographic...) collapsed to one, then trimmed; that form is what is stored, from a PUT or a launch. 1–60
  characters counted as code points (so 31 emoji are 31). No controls, line breaks or tabs, and no format
  characters (bidi controls, zero-width space, soft hyphen, invisible operators, BOM...) except a joiner between
  two emoji, a non-joiner between two letters and the tags of a flag; no variation selector except after an
  emoji; no combining mark at the start, after a space, on an emoji or more than 4 on one letter; no fillers or
  blanks (U+3164, the blank Braille pattern U+2800, U+FFFC/FFFD and the like). Lengths are checked before any of
  this (60 code points, and at most 600 UTF-16 units before normalising), and the scan is one pass, so a huge
  name costs nothing; a loaded file's names are cut to that size first too. So
  "Focus" followed by U+3164, U+200D, U+FE0F or a tag can't pass for "Focus", while 👩‍💻 and 🏴󠁧󠁢󠁳󠁣󠁴󠁿 can be
  used. Unique by a key that ignores case (lower case without locale rules) and the invisible characters
  allowed (joiners, selectors, tags), checked against the other groups of the same write too. Letters from
  different scripts that look alike (Cyrillic "а" for Latin "a") are not caught: that needs a confusables table,
  out of scope for v0.1. A groups.json whose names count as the same under this rule (written by hand, or before
  it) loads with " (2)", " (3)"... on all but one of each: the first whose stored name was already clean keeps it
  (so the person's own "Focus" stays when a hand-edited "Focus" + U+200D comes first), else the first. It is
  saved at once, and the dashboard says "a second group also named "Focus" is now "Focus (2)". At most 100 groups. Names already stored are loaded leniently (what the
  rule refuses is dropped), and only new or renamed names are checked on a write.
  In the dashboard (8b): **+ New group** (or a session's ⋯ **Move to new group…**, or the launcher's **Group**
  field) makes one. The launcher's new group goes with the launch (`newGroup`) and is made only once the session
  has started, so a launch that fails leaves no empty group. A custom group's ⋯
  menu renames it (also F2 or a double-click), recolours it, moves it up or down (also Alt+↑/↓ or a drag of its
  head) and deletes it (at once when empty; otherwise it asks, and its sessions go back to their buckets,
  nothing stopped). Any group, a bucket too, collapses to its head and a summary ("◆ 1 need you · 2 working"),
  saved in the model so it holds across reloads and windows. A session moves by its ⋯ **Move to**, by Alt+↑/↓
  (to the next target in sidebar order: the custom groups, then its own bucket) or by a drag; another
  repository's bucket is no drop target. Each change is announced in a polite live region, and focus follows
  the moved row. Edits from one tab run one at a time on the model the last one saved, so only another window's
  change makes one stale: the tab then says so (until the person acts), drops the edits still queued behind
  it, shows the current groups and leaves them as they are; a name being saved reopens with what was typed.
  Session moves also run one at a time; each one's target is worked out when the key is pressed, from where the
  tab has already sent the session, so Alt+↓ at key-repeat speed moves one group per press even before the list
  or the coordinator has caught up. The keys are handled on the page, so a press while the row is being
  re-created in its next group still counts.
  After a refusal, edits are refused until the tab shows the reloaded groups, so nothing pressed meanwhile is
  saved on groups the person hasn't seen. Until they are shown the note says "Another window changed the
  groups; loading their version…". A name typed for one of the dropped edits reopens at once with its text, and
  Enter there saves nothing until the reload lands. A reload that
  fails is retried after 0.5, 1 and 2 s ("Couldn't reload the groups; retrying…"), then left to a Reload
  button. In a narrow sidebar (260px, or less when the window is) a name keeps its first 8 or so characters
  (all of a short one), and a status or summary never ends mid-word: it steps down to a shorter form ("✓ Review",
  "✓4 ○1"), then to its icon, while the full text stays the accessible name and the tooltip.
  Each group is a heading holding a disclosure button (`aria-expanded`), with the group's sessions in a list
  under it, not an ARIA tree: a tree item can't hold its own buttons (each row has a ⋯ menu, each custom group
  one too), and a tree's arrow-key navigation would take Alt+↑/↓ and the menus' keys. Headings give a screen
  reader the list of groups, each with its name, summary and expanded state. Each row shows its agent
  (`claude`, `codex`, `opencode`, `pi`) and, as in the mock, its ⋯ only while pointed at or focused (always on a
  touch screen). From the terminal, Shift+F6 goes back to the shown session's row.
  `SessionView.bucketId` names the bucket a session goes back to. Several sessions at once is not in v0.1.
- **Attention and inbox**: ingests hook events and fallback signals, keeps inbox items and a summary state per session ([6.1](#61-model)), and publishes
  changes on SSE.
- **Settings and persistence**: atomic JSON files in the state directory.
- **Discovery**: writes `coordinator.json` (port, pid, protocol version, start time) so the CLI, hooks and a second
  `agent-hangar` invocation find it.
- **Auth**: one-time launch codes, dashboard credentials and per-session hook tokens ([5.6](#56-dashboard-authentication), [11](#11-threat-model)).

The coordinator holds no terminal process. If it crashes or is upgraded, sessions keep running in the host and
it re-adopts them on start.

### 2.3 Session host (PTY daemon)

A small, long-lived daemon that owns the agent processes and their PTYs. It is deliberately dumb: spawn, list,
attach, write, resize, signal, and an output ring buffer per session. It does not know about groups, agents or
the dashboard. Keeping it small makes it rarely need restarting, which is what lets sessions survive coordinator
upgrades.

- **Backend interface** (`HostBackend`): `spawn`, `list`, `write`, `resize`, `kill`, `onData`, `onExit`.
  Two implementations:
  - `pty`: node-pty's API through the `@homebridge/node-pty-prebuilt-multiarch` fork, which bundles prebuilt
    binaries ([10](#10-platform-notes)); ConPTY on Windows 10 1809+ (no winpty).
  - `tmux` (optional, adopt-only in v0.1): lists sessions on a user-chosen tmux socket and attaches to one
    through a node-pty running `tmux attach` on a grouped session. Never required, never the default.
- **Ring buffer**: the last N bytes of output per session (default 2 MiB, configurable), each chunk tagged with a
  monotonically increasing byte offset. Used for reconnect ([7](#7-reconnect-and-resync)).
- **No meaning in the output**: the host streams bytes and answers one terminal query, DA1, while no tab owns
  the terminal ([5.4](#54-terminal-websocket-apisessionsidterminaloffsetn)), as the coordinator tells it. What a bell or a notification means is decided by
  the coordinator's fallback detector ([6.7](#67-fallback-bell-and-osc)), so a change in it never restarts the
  process whose restart kills sessions.
- **Exited sessions** stay in `list` with their exit code and signal, and their ring buffer stays readable,
  until the coordinator sends `forget`. A coordinator that was down when a session ended still learns how it
  ended.
- **One writer at a time** is not enforced by the host (several viewers may type, as in tmux); the coordinator
  applies the read-only switch before input reaches the host.

The host is started by the coordinator as a detached process (`spawn` with `detached: true`, stdio to a log file,
`unref()`). At most one host **per protocol version** runs per user and state directory (an older one only
while draining, [5.1](#51-host-protocol-v1-coordinator--session-host)); each version's IPC endpoint doubles as its lock.

### 2.4 Agent adapters

One module per agent in `src/agents/`, the only place that knows an agent's flags and hook format. Each adapter
returns a launch spec and parses that agent's hook payloads:

```ts
interface AgentAdapter {
  kind: 'claude' | 'codex' | 'opencode' | 'pi';
  detect(env: PlatformEnv): Promise<AgentInstall | undefined>;   // path + version
  buildLaunch(req: LaunchRequest, ctx: LaunchContext): LaunchSpec; // argv[], env, files to write
  parseHook(event: string, payload: unknown): AttentionSignal | ConversationRef | undefined;
  resumeArgs(ref: ConversationRef): string[];                       // resume the same conversation
}
```

A `LaunchSpec` is an argument array, never a shell string. Hook config files the adapter needs are written to
the session's private directory (`<state>/sessions/<id>/`) before spawn and removed when the session is closed.

### 2.5 Dashboard SPA

React + Vite, served by the coordinator from `dist/web` as static files. xterm.js with the fit, web-links,
unicode11 and (optionally) WebGL addons; screen-reader mode available. Views in v0.1: session sidebar with
project groups, terminal surface, launcher dialog, attention inbox, command palette (Ctrl/Cmd+K), settings.
Keys and accessibility: [6.14](#614-keyboard-and-accessibility).
UX rules from the 2026-12-30 mock review apply (status never colour-only, amber only for "blocked on you", no
list shifting under the pointer, visible focus, correct ARIA roles).

The SPA keeps no authority: state comes from `GET /api/state` plus SSE. LocalStorage holds only layout and
theme preferences.

### 2.6 Seams for later versions

| Seam | Reserved now | Built in |
|---|---|---|
| Browser supervisor | `/api/browser/*` returns `501`; `capabilities.browser = false` in `/api/state`; owner IDs in the identity model | v0.2 |
| Remote access / PWA | Auth layer has a `Principal` with scopes (`view`, `answer`, `approve`, `admin`); only `local-owner` exists; bind address config rejects non-loopback | v0.2 |
| MCP gateway | `/api/mcp` reserved; adapters accept an optional `mcpServers` launch input that is empty in v0.1 | v0.2 |
| Plan board | Sessions carry an optional `taskRef` (`<plan-id>#T<n>`, per `hangar-plan/1`) in metadata; no routes | v0.3 |
| Worktrees | `LaunchRequest.worktree` reserved, rejected if set | v0.3 |
| Blocking decision hook | `agent-hangar decide` reserved; `InboxItem.kind = 'permission'` with `resolvedBy`; see [6.9](#69-blocking-decision-hook-seam) | v0.2 |
| Risk classifier | `classifyRisk()` in `src/protocol/risk.ts`, pure and fail-closed; see [6.10](#610-risk-classifier) | v0.1 (used for display only) |

### 2.7 Where the later services live

Route prefixes alone are not a design, so each later service has a home now, even though none is built in v0.1.

| Service | Process | Survives a coordinator restart? | Notes |
|---|---|---|---|
| **Browser service** (v0.2) | A supervisor module in the coordinator that starts one worker process per owning session (Playwright + system Chrome/Edge). Workers are children of the coordinator, not the host: a browser crash must never touch terminals, and browser state is not worth keeping across a coordinator restart. | No; workers are restarted lazily, tabs restored from the last URL list | Owner IDs and the control token are in [3](#3-identities). One **control token** per browser decides who drives: `agent:<sessionId>` or `human:<principal>`; "Take over" moves it to the human and pauses agent actions with a structured `user_driving` error. |
| **MCP connector gateway** (v0.2) | A separate **gateway process** (`agent-hangar gateway`), started and supervised by the coordinator, holding connector tokens. Agents connect to it over Streamable HTTP on loopback with a per-session MCP token. | Yes: it is its own process, so agents' MCP connections stay up while the coordinator restarts; it re-registers with the new coordinator. Calls needing approval wait (bounded) until the coordinator is back. | Tokens live in the OS keychain. That needs a native keychain module (or shelling out to `security` / `secret-tool` / Windows Credential Manager), which goes beyond L12's two-runtime-dependency target. That is accepted for the gateway only, as an optional dependency loaded only when a connector is configured. |
| **Check runner** (v0.3) | A coordinator module that runs a plan task's `test`/`checks` commands itself (the "re-run by Hangar" evidence on Review and Decide), as child processes in the task's worktree, with a timeout, output cap and no TTY. | No; a run in flight is marked `interrupted` and re-run | Exit codes are the only red/green signal (`hangar-plan/1` §6). Runs never inherit the hook token or MCP token. |
| **Worktree manager** (v0.3) | A coordinator module calling `git` with argument arrays. | n/a (state is in git and metadata) | Groups key on the repository's **git common dir** (`git rev-parse --git-common-dir`), not cwd, so a repo and its worktrees stay in one group. One writer per worktree is enforced here. |
| **Remote access / PWA** (v0.2) | The coordinator, on a second listener bound to the overlay interface only when enabled. | Same as the coordinator | See [11.5](#115-remote-access-not-in-v01-design-constraints-for-v02). |

**Agent-driven browser isolation** (v0.2 rule): the browser service uses its own profile per owner, never the
user's browser profile. It refuses navigation to any of the coordinator's origins (loopback and overlay, every
port Hangar listens on), and never hosts the dashboard. So an agent can't use "its" browser to drive the
dashboard or reach a credential. (It still runs as the user; see [6.11](#611-conversation-references-are-untrusted).)

**Child and sub-agent processes** inherit the agent's environment, including `AGENT_HANGAR_SESSION_ID` and the hook
token. Without care their hooks would be attributed to the parent session (a subagent's `Stop` marking the parent
ready for review). Rules:

- Adapters tell top-level events from child events wherever the agent says so: Claude Code has separate
  `SubagentStop` (ignored for attention) and every hook payload carries the `session_id` of the conversation that
  fired it; Codex `notify` payloads carry the thread ID; OpenCode events carry the session ID and parent ID; pi's
  extension reports only for the top-level session ([6.6](#66-pi)).
- The coordinator pins the **first** conversation ID reported for a session as its top-level ID. Events carrying
  a different conversation ID are recorded as child activity (shown as a counter, never changing attention) unless
  the adapter marks them as a deliberate new top-level conversation (e.g. Claude Code `/clear`, which fires
  `SessionStart` with `source: "clear"`).
- Child agents launched as *separate Hangar sessions* (v0.3 dispatch) get their own session ID and token; the
  launcher strips the parent's `AGENT_HANGAR_*` variables first.

## 3. Identities

Kept separate on purpose (from the brief):

| Identity | Example | Who sees it |
|---|---|---|
| Session ID | `s_01JH…` (ULID) | Everyone; the stable dashboard identity |
| Host target | `{ backend: 'pty', hostId: 'h_…', hostMajor: 1 }` or `{ backend: 'tmux', socket, session }` | Coordinator and host only |
| Conversation reference | Claude session ID, Codex thread ID, OpenCode session ID, pi session file | Coordinator only (used for resume); the SPA gets `resumable: true` |
| Group ID / automatic bucket | `g_…` / git common dir, or canonical cwd outside a repository | Everyone |
| Hook token | 32 random bytes, base64url | Agent process env and coordinator memory only |
| Principal | `local-owner` (v0.1); later `device:<id>` for paired phones | Coordinator; shown as `resolvedBy` on inbox items |
| Inbox item ID | `i_01JH…` (ULID) | Everyone; see [6.1](#61-model) |
| Agent request ID | Claude `tool_use_id`, OpenCode permission ID, … | Coordinator; used to match a decision to the agent's own request |
| Browser owner / control token (v0.2) | owner = session ID; control = `agent:<sessionId>` or `human:<principal>` | Everyone (who is driving); grants are coordinator-only |

The browser receives a `SessionView` built by an allowlist projection (name, cwd, kind, status, attention, group,
colour, resumable, exitCode, createdAt, recreatedFromId; `projectSessionView` in `src/protocol/session.ts`). A unit test asserts that adding a field to the registry record
does not leak it.

## 4. Process model and lifecycle

### 4.1 Start

1. `agent-hangar start` reads `coordinator.json`. If a coordinator answers `GET /api/health` with a matching
   protocol version, it opens the dashboard and exits.
2. Otherwise it binds `127.0.0.1` on the persisted port (default 4317), falling back to an OS-chosen port if
   taken (the dashboard origin then changes; server-side groups make that harmless).
3. It connects to the host endpoint if a host is already running there. If nothing answers, it starts no host
   yet: the first launch or resume starts `agent-hangar host` detached from the installed copy and waits for its
   handshake. So a coordinator that only shows the dashboard leaves no daemon behind. A lost connection is
   retried with backoff (250 ms up to 5 s); a host that has gone takes its sessions with it, and the next launch
   starts a new one (`src/coordinator/hosts.ts`).
4. It runs **adoption**: `host.list()` returns live sessions; each is matched to persisted metadata by host ID.
   Live sessions with metadata are re-registered; live sessions without metadata are shown as "unknown
   session" (adoptable, never killed automatically); metadata without a live session becomes a dead session
   that can be resumed. A session that ended while no coordinator watched gets its exit recorded, and the host
   is then told to `forget` it (`src/coordinator/sessions.ts`).
5. It writes `coordinator.json` atomically, mints a **one-time launch code** with the control secret, writes it
   into a `0600` launcher file and opens that file, never a code-bearing URL ([5.6](#56-dashboard-authentication)).
   It prints only the plain `http://127.0.0.1:<port>/` URL, with no code.

### 4.2 Launch

```txt
POST /api/sessions {kind, cwd, name?, groupId? | newGroup?, model?, spendCapUsd?, cols?, rows?}
 → validate (types, lengths, kind allowlist)
 → canonicalise cwd (realpath.native; must exist and be a directory)
 → adapter.detect(): resolve executable on PATH (PATHEXT on Windows), cache version
 → create session dir, hook token, adapter.buildLaunch() → argv[], env, hook files
 → host.spawn({argv, cwd, env, cols, rows})
 → registry.add + persist + SSE session.created
 → 201 {session: SessionView}
```

**The git check** (`POST /api/git-check {cwd}`, `src/coordinator/git-check.ts`): as the person types a folder,
the launcher says whether it has uncommitted work ("Git: 2 changed files and 1 untracked file are not committed yet"),
isn't a repository, or isn't there. It is a note, never a gate. It runs `git status --porcelain=v1 -z` in the
canonical folder, read-only and without running anything the repository configures:
- argument arrays, no shell; git's absolute path from PATH's absolute entries (`.exe` only on Windows), so never
  a `git` in the folder being checked, which Windows would search first (the launch's `rev-parse` uses the same);
- one 2 s deadline for both git commands, then the whole process group is killed (SIGKILL; the process tree with
  `taskkill /T /F` on Windows), so nothing git started outlives it;
- no fetch and no transport. In a partial clone, status would otherwise fetch a missing blob (for `* text=auto` or
  `core.autocrlf`) through a program the repository names: `remote.<name>.uploadpack`, `core.sshCommand`, or a
  remote helper (`remote.<name>.vcs`, found on PATH). Both guards are set, since neither covers every case alone:
  `GIT_NO_LAZY_FETCH=1` stops the fetch but only on git 2.44+ (older git ignores it), and `GIT_ALLOW_PROTOCOL` set
  to the empty string allows no transport on any version (`none` would still allow a helper named
  `git-remote-none`). PATH keeps only its absolute entries, so no helper is found in the folder, and
  `-c protocol.allow=never`, `-c core.sshCommand=false` and an empty `core.askPass` are added too;
- `GIT_OPTIONAL_LOCKS=0`, so status doesn't refresh or rewrite the index;
- `-c core.fsmonitor=false` (otherwise a program the repository names);
- every filter driver in the config git would read (`git config --get-regexp ^filter\.`, which runs nothing) gets
  `-c filter.<name>.clean= -c filter.<name>.process= -c filter.<name>.required=false`, since status runs a
  file's clean filter to compare it when its timestamp changed. A driver name that can't be passed back safely
  (`=` or a control character in it) means no check ("status unknown");
- `--ignore-submodules=all`, so no git runs in submodules; `--no-pager`; status runs no hooks, aliases,
  textconv or external diff;
- the coordinator's own `GIT_*` variables are dropped, so an inherited `GIT_DIR` or `GIT_CONFIG_*` doesn't apply.
With filters switched off, a file whose stored form differs from its checkout (LFS, for example) can show as
changed when only its timestamp moved. Tests (`test/coordinator/git-check.test.ts`) first show each trap firing
under a plain `git status`, then not under the check.

Errors are returned as `{error: {code, message}}` with an actionable message (`agent_not_found`,
`cwd_not_found`, `unknown_group`, `too_many_sessions`, `host_unavailable`, `spawn_failed`), and nothing is
registered. The browser can't add arguments: what the agent runs with is the adapter's alone. The agent
inherits the coordinator's environment without any `AGENT_HANGAR_*` variable, plus `AGENT_HANGAR_SESSION_ID`
and what the adapter adds. Request bodies are parsed in `src/protocol/api.ts`.

### 4.3 Close, stop, resume

Wording follows the UX review:

- **Hide** (`PATCH {hidden: true}`): dashboard-only; the session keeps running and its inbox items still show.
  The sidebar then offers "Show N hidden sessions", which lists them dimmed, each with **Show in sidebar**. A hidden
  session still counts in its group's summary ("◆ 1 need you · 1 working (1 hidden)"), so one that needs you is
  never out of sight; the short forms keep the count ("◆1 ◌1 (1 hidden)", then "◆1·h1").

Session names (launch and rename) follow the sidebar's name rules (`checkDisplayName` in `groups.ts`, shared with
group names): normalised, at most 80 characters, nothing invisible or direction-changing outside emoji.
Duplicates are allowed, unlike group names. The default name (the folder's name and the agent, `app · claude`)
gets the same rules: what they refuse is dropped, and it is `session · claude` if nothing visible is left.

A stop from Hangar says so in the terminal's strip ("Exited: Stopped from Hangar", or the spend cap's words),
not the signal it sent.

Each session row's **⋯** menu has Rename…, Colour…, the group moves, Hide from sidebar (or Show in sidebar) and
Close & remove…, which asks on its own page, "Keep it" first (a running session is stopped, then removed).
- **Stop agent**: the coordinator asks the host to end the process tree (SIGHUP then SIGTERM then SIGKILL after
  timeouts on Unix; ConPTY close then process-tree kill on Windows). Metadata stays; the session is resumable if
  a conversation reference was reported.
- **Restart fresh** (`POST /api/sessions/:id/restart`, an ended session only; `409 still_running` otherwise):
  start the same agent in the same cwd, as the same session, with a *new* conversation (no resume). The old
  conversation reference is dropped (kept if the start fails), so Resume afterwards means the new conversation. Kept
  as a separate, explicit action so a fresh start is never what "Resume" silently does. Like a launch and a Resume,
  it returns a launch token for the tab that asked ([5.4](#54-terminal-websocket-apisessionsidterminaloffsetn)).
- **Close & remove**: stop, then delete metadata and the session directory (confirmation in the UI).
- **Close & remove worktree** (v0.3, sessions launched in a Hangar worktree): stop, then check the worktree with
  `git status --porcelain` and `git log <base>..HEAD`; if anything is uncommitted or unpushed, the confirmation
  lists it and needs an explicit "discard" choice. Then `git worktree remove` (never `rm -rf`) and branch deletion
  only if merged.
- **Resume**: spawns the agent again with `adapter.resumeArgs(ref)` in the same cwd, new host target, same session
  ID, and `recreatedFromId` kept for lineage. Never silently starts a fresh conversation: no reference means no
  Resume button.

Exit states are distinct: **exited** (exit code 0 after Stop or a normal quit; a Stop from Hangar is recorded as
`stoppedByHangar` and shown as "stopped from Hangar", not as the signal Hangar sent), **crashed** (non-zero exit or a
signal Hangar didn't send; shows the exit code or signal and offers Resume / Restart fresh), and **lost** (the host
went away; [7](#7-reconnect-and-resync)).

The dashboard shows an ended session as a state card above its last output: what happened (exit code or signal),
what is still there (its folder and its conversation, the only things Hangar knows for certain; never worded from
the agent's output), and the actions: Resume (when a conversation was reported), Restart fresh, Open full log. A
crashed one gets a tip from Hangar only where its exit code or signal says something certain (SIGKILL or 137, which
is often the system running out of memory; 127, a command not found; SIGINT, SIGTERM, SIGSEGV). Open full log
(`GET /api/sessions/:id/log`) is the last 256 KiB of the run's output (the host's largest tail), kept by the
coordinator at exit next to the last output and served as plain text: `terminalText` in `src/protocol` drops escape
sequences, OSC strings and controls, and a carriage return writes its line over. Bidi controls and invisible
zero-width characters (the set `cleanText` removes) are written out as `<U+202E>` and shown muted, so the log stays
faithful but can't display one name as another. It is shown in the dashboard, not
a new tab, since a new tab has no credential; it says when output before those 256 KiB is gone. A dashboard with no
sessions yet shows a first-run card in place of "Select a session".

A termination failure leaves the session in place with the error shown. The host only signals processes it
spawned. On Unix it signals the process group of a session leader it spawned (`kill(-pid)`), never PID 0, PID 1 or
any other negative PID, and only under these checks:

- only while the host still tracks the leader as running, that is before its PTY exit callback (once the leader
  is reaped its PID, and so its group ID, can be reused). node-pty reaps the leader in its own `waitpid` thread
  *before* the exit callback runs in JavaScript, so there is a short window in which the host still thinks the
  leader runs but its PID is free. The group and session check below narrows it further: a reused PID would
  also have to lead a group and session with the same number;
- `pid > 1`, and before the first signal *and each escalation* the host reads the leader's group and session IDs
  (Node has no `getpgid`: `/proc/<pid>/stat` fields 5 and 6 on Linux) and signals the group only if both equal
  the PID it spawned. macOS `ps` has no portable session-ID column, so there the host checks the group ID
  (`ps -o pgid=,stat= -p <pid>`) only, which leaves the reaping window above slightly wider there. A zombie
  counts as gone. Otherwise it signals the leader alone (`src/platform/process.ts`,
  `src/host/server.ts`);
- if the check can't be made (the process is gone, `ps` fails), it doesn't signal the group.

Processes that call `setsid` or `setpgid` themselves leave the group and escape the kill; the host doesn't hunt
for them. Exit reports them only if they keep the PTY open.

## 5. Protocols

All protocol versions live in `src/protocol/` and are imported by the coordinator, host, CLI and SPA. Every
payload that crosses a process boundary is validated by hand-written validators in that module (no runtime
schema library in v0.1, to keep the `notify` path tiny); types are derived from the same module.

### 5.1 Host protocol v1 (coordinator ⇄ session host)

- **Transport**: Unix domain socket at `<runtime-dir>/host-v1.sock` on macOS and Linux, in a `0700` directory
  (the real guard), and `chmod 0600` right after `listen`, because it is created with the umask; named pipe
  `\\.\pipe\agent-hangar-<random>-host-v1` on Windows, with the random part kept in the state directory. Pipe
  names can be listed by any local user, so the random part doesn't stop another user from creating the pipe
  first. That is a denial of service only: the client verifies the host's proof in `welcome`, so a squatter
  never gets a request.
- **Framing**: length-prefixed frames: 4-byte big-endian length, 1-byte type (`0x01` JSON, `0x02` binary
  output), payload. Max frame 1 MiB; until the handshake completes, 4 KiB. At most 8 connections can be in the
  handshake at once; a new one closes the oldest pending one, so silent peers can't lock the coordinator out.
  The client retries a handshake the host closed or didn't finish, with backoff for up to 5 s, and gives each
  request 30 s to be answered. The decoder copies each byte once, so a frame sent in tiny pieces
  costs linear time.
- **Handshake (challenge-response)**: on connect the host sends `{"t":"challenge","protocol":…,"hostNonce":Nh}`.
  The client answers `{"t":"hello","role":"coordinator","clientNonce":Nc,"proof":P("coordinator")}`. The host
  verifies it, then replies `{"t":"welcome","hostInstanceId":…,"proof":P("host")}`, which the client verifies.
  `P(role)` is `HMAC(k, "agent-hangar.host.v1" ‖ 0x00 ‖ role ‖ 0x00 ‖ Nh ‖ 0x00 ‖ Nc)` in lower-case hex, with the
  nonces as lower-case hex (`handshakeProofInput` in `src/protocol/host.ts`); the protocol name keeps a v1 proof
  from being valid for any later version. `k` is the host secret (32 random bytes in `<state>/tokens/host`, `0600`); nonces are 32 random
  bytes; HMAC-SHA-256, compared in constant time. Both proofs bind both nonces and the role, so a recorded
  handshake can't be replayed or reflected, and neither side sends the secret. A client that fails, or doesn't
  answer within 2 s, is disconnected.
- **Compatibility and upgrades**: hosts are versioned separately from the coordinator (`host.v1`, `host.v2`, …),
  and an upgrade never forces `stop --all`:
  - A coordinator speaks the current host protocol **and the previous major version**. It keeps talking to an
    older host that still has sessions, but launches new sessions only in a host of the current version.
  - An older host is **drained**: it accepts no new spawns, keeps serving its sessions until they all exit, then
    shuts itself down. "All exit" means every session has exited *and been forgotten*, so the coordinator has
    recorded each exit code before the host goes; a drained host with exited sessions nobody forgot stays up,
    holding no processes. Several hosts can therefore run at once, one per protocol version, each with its own
    endpoint (`host-v1.sock`, `host-v2.sock`; pipe names likewise).
  - A host older than the previous major version is shown as "needs the older Agent Hangar to view"; its
    sessions keep running and are never killed by the newer coordinator.
  - The host binary a session runs in is the versioned copy described in [8.4](#84-installed-copies-and-upgrades),
    so an upgraded npm package doesn't change code under a running host.
- **Requests** (JSON `{"t":"req","id":n,"op":…}`, answered by `{"t":"res","id":n,"ok":…}`): `spawn`
  (`{argv, cwd, env, cols, rows}`: an absolute cwd, the full environment, no shell), `list`, `write`, `resize`,
  `kill`, `attach` (`{hostId, fromOffset}`), `detach`, `forget` (drop an exited session's record and buffer),
  `info` (protocol, installed copy id, instance ID, PID, whether it is draining, session counts) and `drain`.
  `kill` returns at once and runs the escalation of [4.3](#43-close-stop-resume); its outcome is the `exit`
  event. `attach` answers `{startOffset, endOffset, gap}` and then replays the buffer from `startOffset` as
  `data` frames, followed by live output. Errors carry a code: `unknown_session`, `not_running`,
  `spawn_failed`, `draining`, `too_many_sessions`, `backend_unavailable`, `internal`. A request that doesn't
  validate but carries a usable ID is answered with `bad_request` (the connection and its subscriptions stay);
  one with no usable ID closes the connection. An exception while handling a connection closes that
  connection only.
- **Events**: `data` (binary frame: 1-byte host ID length, host ID, 8-byte big-endian offset, bytes, in chunks of
  at most 64 KiB), `exit` (`hostId`, `exitCode`, `signal`; sent to every connection, not only subscribers),
  `dropped` (a slow subscriber was unsubscribed, below), and later `bell` / `osc-notify` (fallback attention,
  step 7).
- **Backpressure**: the host pauses the PTY (`pty.pause()`) when a subscriber's socket buffer exceeds a high-water
  mark (1 MiB) and resumes as soon as it is back under the low-water mark (256 KiB, checked on each write's
  completion); a subscriber that stays above the limit for 10 s is dropped and must re-attach from an offset.
  A connection with more than 8 MiB unsent (whatever the cause, replay included) is closed. A replay is at most
  one ring (2 MiB), so a client re-attaching many sessions waits for each replay to reach its `endOffset` before
  the next `attach`. A second `attach` of the same session on one connection is refused (`already_attached`).
- **Sizes that keep the host alive** (security review of the step 3a PR):
  - A spawn's argv, cwd and env together are at most 128 KiB.
  - `spawn` and `list` report no argv, cwd or env: the coordinator already has them, and this keeps a full `list`
    far under the frame limit.
  - At most 32 exited sessions are kept until `forget`; the oldest is evicted first.
  - A message that can't be encoded becomes an `internal` error response, and the host logs uncaught errors
    rather than exiting: its sessions are the point.
  - The ring buffer is one circular byte array per session, growing up to its capacity, so an append costs the
    same however small the chunks are.

### 5.2 HTTP JSON (dashboard ⇄ coordinator)

All routes are under `/api` and accept and return `application/json` with request bodies of at most 64 KiB.
Dashboard routes require `Authorization: Bearer <dashboard-credential>` ([5.6](#56-dashboard-authentication));
there are no cookies. `/api/health` and `/api/auth/exchange` need no credential, `/api/auth/challenge` and
`/api/auth/launch-code` are the control handshake ([5.6](#56-dashboard-authentication)), and `/api/hooks/*` uses
the hook token instead. Every request must pass the `Host` check (L2). Dashboard routes that change state also require an
`Origin` equal to our own. The hook route works the other way round: `notify` sends no `Origin`, so the route
**rejects any request that carries one** (a browser always sends it on cross-origin POSTs), and it accepts only
`Content-Type: application/json`.

| Method and route | Purpose |
|---|---|
| `GET /api/health` | `{ok, protocol}`; no auth, no state, nothing that identifies the instance |
| `POST /api/auth/challenge` | The coordinator's half of the control handshake: a fresh server nonce and its proof that it holds the control secret ([5.6](#56-dashboard-authentication)); CLI only, refused with an `Origin` |
| `POST /api/auth/launch-code` | Mints a one-time launch code for the CLI's proof over an open challenge; never a dashboard credential, refused with an `Origin` ([5.6](#56-dashboard-authentication)) |
| `POST /api/auth/exchange` | Exchanges a one-time launch code for a dashboard credential, consuming the code atomically ([5.6](#56-dashboard-authentication)) |
| `GET /api/state` | Sessions, groups (with revision), session attention, open inbox and Ready-for-review items, settings, capabilities, `eventsSeq` |
| `POST /api/sessions` | Launch |
| `PATCH /api/sessions/:id` | Rename, colour, group move, Hide (`hidden`) |
| `POST /api/git-check` | The launcher's git note for a folder (`{git: {state: clean \| changes \| not_repo \| no_folder \| unknown, …}}`), [4.2](#42-launch) |
| `POST /api/sessions/:id/stop` · `/resume` · `/restart` · `/attention/ack` | Lifecycle and attention actions; `/resume` and `/restart` return `{session, launchToken}` |
| `GET /api/sessions/:id/log` | An ended session's full log as plain text (`{log: {text, bytes, fromStart, limitBytes} \| null}`), [4.3](#43-close-stop-resume) |
| `DELETE /api/sessions/:id` | Close & remove |
| `GET /api/inbox` · `POST /api/inbox/:id/resolve` | Inbox and Ready-for-review items; v0.1 resolve takes only `acknowledged` (review items: Done) or `dismissed` |
| `POST /api/inbox/:id/snooze` · `POST /api/inbox/:id/reopen` | Snooze an open wait or error (`{minutes}` 1 min to a week, `{nextTurn: true}`, `{off: true}`); undo a Dismiss or Review from the dashboard within 8 s (`{}`), 409 otherwise ([6.1](#61-model)) |
| `POST /api/control/stop` | `agent-hangar stop [--logout]`: the control handshake with its own proof role (`cli-stop`), so a launch-code proof can't stop the coordinator; refused with an `Origin`. `logout` revokes every dashboard credential. Sessions keep running |
| `GET /api/agents` | Detected agents and versions |
| `GET /api/fs/dirs?path=&q=` | Launcher directory browsing (directories only, no file contents) |
| `PUT /api/groups` | Replace the group model with `If-Match: "<revision>"` (strong comparison: a weak `W/` tag never matches; 428 without it, 409 if stale). `GET` and `PUT` answer with the revision as an `ETag` |
| `PATCH /api/settings` | Settings, including the terminal read-only switch |
| `POST /api/hooks/:sessionId` | Hook ingress from `notify` (hook token; requests with an `Origin` header are refused) |
| `GET /api/packs` | Loaded packs (crew-core) |

### 5.3 SSE `/api/events`

Small lifecycle events, not terminal bytes. Each event has a coordinator-wide `id` (monotonic integer for this
coordinator instance), the `instanceId` it belongs to and a body version `v` (`SSE_EVENT_VERSION`). The SSE `id:`
line is `<instanceId>:<id>`, so `Last-Event-ID` names both:

`session.created | session.updated | session.exited | session.removed | attention.changed | inbox.created |
inbox.updated | groups.changed | settings.changed | packs.changed | warning | reset`

`warning` carries a short code and message for something the user should know about but that isn't tied to a
session, such as open inbox items dropped to keep `inbox.json` loadable (it is also logged).

The coordinator keeps the last 1,000 events in memory. On reconnect the client sends `Last-Event-ID`; if the ID
is from another instance or older than the buffer, the server sends a single `reset` and the client refetches
`/api/state`. The client uses `fetch` streaming (not `EventSource`) so it can send headers and control retries.

### 5.4 Terminal WebSocket `/api/sessions/:id/terminal?offset=<n>`

- **Subprotocol**: `agent-hangar.terminal.v1`; the server refuses an upgrade without it, or with an `Origin`
  other than our own.
- **Authentication in the first message**: browsers can't set headers on a WebSocket, and credentials never go in
  URLs. The first client frame must be `{"type":"auth","credential":"<43 base64url chars>"}` within 5 s,
  validated by `parseTerminalAuthFrame` in `src/protocol/terminal.ts`; ordinary frames are validated by
  `parseTerminalClientFrame`, which never accepts `auth`.
  - **Nothing is revealed before auth**: the upgrade is accepted the same way whether or not the session ID
    exists. The server looks up the session, and attaches to the host, only *after* the credential is verified.
    Until then it sends nothing, queues no output for the socket and accepts no other frame. A wrong or late
    credential closes with 1008; an unknown session, after valid auth, closes with 4404.
  - **Cap on unauthenticated sockets**: at most 16 concurrent sockets that haven't authenticated yet (further
    upgrades get `503`). Each is closed as soon as its first frame isn't a valid auth frame, and otherwise after
    the 5 s deadline. **Accepted availability risk**: another local user who reconnects in a loop can still keep
    the slots full and delay the dashboard's terminal connections. That costs availability only, never
    confidentiality or control; the server logs it, and the user can restart on another port.
- **Size limit before parsing**: the `ws` server is created with `maxPayload: 64 KiB`, so an oversized message
  is refused while it is still arriving rather than after buffering (the `ws` default is 100 MiB). The frame
  validator's limits apply on top.
- **Resume point in the URL**: the client puts the last output offset it rendered in the upgrade URL
  (`?offset=<n>`, omitted on first attach). The offset is not a secret and not a credential. Because the
  server knows where to start before it sends anything, there is no window in which live output can race the
  replay.
- **Order on attach**: `hello` → `replay-start` → replayed binary frames → `replay-end` → live binary frames.
  The server queues live output for that viewer until `replay-end` has been sent.
- **Server → client, binary frames**: an 8-byte header (the stream offset of the frame's first byte, as two
  big-endian uint32 halves, high then low) followed by raw terminal bytes. Every frame carries its offset, so
  the client always knows exactly where it is and can detect a gap itself.
- **Server → client, JSON text frames**: `{"type":"hello","offset":n,"cols":c,"rows":r,"readOnly":bool,"sizeOwner":bool}`,
  `{"type":"replay-start","from":n}`, `{"type":"replay-end","offset":n}`, `{"type":"gap","from":n,"to":m}` (the
  requested offset fell out of the ring buffer), `{"type":"mode","readOnly":bool}` (sent when the read-only
  switch changes after `hello`), `{"type":"size","cols":c,"rows":r,"sizeOwner":bool}` (the PTY was resized or
  size ownership moved), `{"type":"exit","code":n,"signal":s|null}`.
- **Client → server** (text frames only): `{"type":"input","data":"…"}` (max 8,192 UTF-8 bytes) and
  `{"type":"resize","cols":120,"rows":40}` (cols 2–500, rows 1–200). Unknown types, extra keys, prototype keys
  (`__proto__`, `constructor`, `prototype`) and oversized frames are rejected and the socket is closed with code
  1008.
- **Pastes and large input**: the 8 KiB limit is per frame, not per paste. The client splits larger input into
  frames of at most 8,192 UTF-8 bytes, cutting only on code-point boundaries and never inside a bracketed-paste
  marker (`ESC[200~` … `ESC[201~` are sent whole), and sends them in order on the same socket. The server
  forwards them in order; a paste interrupted by a disconnect is not resent ([7](#7-reconnect-and-resync)).
  Pastes over 1 MiB ask for confirmation in the UI.
- **Terminal size ownership**: the PTY has one size. The **size owner** is the writable viewer that last typed in
  the terminal; only its `resize` frames change the PTY. Opening or watching a session never takes the size from
  another tab (the agent isn't resized because someone looked): a viewer's `resize` takes it only when no tab has
  it (the first tab, or after the owner left). Focus alone doesn't take it in v0.1 (that would need a claim frame).
  The launching tab (launch token) answers as owner only if no tab has the size when it attaches; one that
  arrives after another tab typed is a viewer. A tab takes ownership only from the coordinator's `sizeOwner`
  (in `hello` and `size`), never from having launched the run, so two tabs never both answer a query.
  Other viewers render at the owner's size (scaled or scrolled). A remote viewer (v0.2 phone) never becomes size owner unless the user
  taps "Fit to this screen", which takes ownership until the desktop sends input again.
- **Read-only**: when the session or global switch is read-only, input frames are dropped and counted, never
  forwarded; the change is announced with a `mode` frame.
- **Terminal queries in replay** (step 6): output can ask the terminal something (cursor position `CSI 6 n`,
  device attributes `CSI c`, mode and setting reports, colour queries), and xterm.js answers as input. Only the
  size owner answers, and only live output: output the host already had when the viewer attached (below
  `hello.offset`) is replay, and there, and in every other viewer, the dashboard swallows those queries, so a
  new tab or a reconnect never types old answers into the agent. The tab that launched or resumed the run treats
  it as live from offset 0 and answers as owner, so the agent's startup queries get exactly one answer. A query
  sent while no viewer is attached gets no answer (as in a terminal nobody watches), except DA1, below.
- **DA1 when no tab owns the terminal** (step 7b): the primary device attributes query (`CSI c`, `CSI 0 c`) is
  the one many programs send at start and wait for, and a session can run with no tab open (launched from a tab
  that was then closed, adopted after a coordinator restart). Programs also use DA1 as an end marker: crossterm
  and Neovim send their real queries (`CSI ? u`, `OSC 11 ?`, …) and then DA1, and take whatever hasn't been
  answered by the time DA1's answer arrives as unsupported. So DA1's answer must come after the others, as in a
  real terminal, and exactly once. The rule:
  - While a tab owns the terminal, that tab answers DA1, like every other query and in order with them.
  - While no tab does, the session host answers it with xterm.js's own reply, `CSI ? 1 ; 2 c`, as soon as its VT
    tracker reads it ([7](#7-reconnect-and-resync)). Nobody answers the other queries then, so order can't break.
  - The terminal hub tells the host which, with the host's `da1` request, whenever the size owner comes or goes.
  - Each query is answered once, by whoever saw it first. The hub keeps one offset per session: every DA1 that
    ends at or below it has been dealt with. While the host answers, that is everything so far. A tab that owns
    the terminal deals with what it is sent live, from its `hello.liveFrom`. When it stops owning (it closes, or
    another tab takes the size), the offset moves to what it was sent, so the host, or the next owner, starts
    after it: a query the tab answered is never answered again, however long after it closes.
  - When a tab takes ownership and its live output starts above that offset, the queries in between were seen by
    nobody (no tab owned the terminal, and the host was waiting): the host answers them then, once.
  - A new session starts with the host not answering, for `LAUNCH_GRACE_MS` (1.5 s). The tab that launched it is
    live from offset 0, so it answers the startup queries in order. It proves that it launched the run with the
    one-time **launch token** from the launch or resume response, sent in its first terminal connection's auth
    frame (never in a URL, so never in history or logs). The token is 256 random bits, bound to the session, used
    at most once, expires after 60 s, and is kept only as a hash in the coordinator's memory. A wrong, used or
    expired token makes the tab an ordinary one, which treats what the host had as replay. If no tab owns the
    terminal when the grace ends, the host answers the DA1 queries read so far, then each as it comes; if one
    does, nothing changes. A tab that attaches during the grace without having launched the run sees the startup
    queries as replay, so the host answers their DA1 when that tab takes ownership.
  - A coordinator restart during the grace: the session record says whether the run's startup queries have been
    dealt with (`startupQueriesPending`, set at spawn, cleared once the host or a tab has). A coordinator that
    adopts a session with it still set has the host answer them; otherwise only queries from then on.
  - An owner tab that never answers (a frozen or suspended browser tab) holds DA1 unanswered until it leaves, as
    a hung terminal would; the host answers only once no tab owns the terminal.
  - Handover: the switch is one request to the host, sent when ownership changes, so a DA1 that arrives in the few
    milliseconds between the owner tab's change and the host's can be answered twice or not at all. A program
    that waits on DA1 at that moment is rare (it is at start, or when someone opens or closes the terminal).
  - Compatibility: a host from before 7b refuses the `da1` request as unknown (the coordinator then leaves it
    alone) and never answers DA1, so its tabs answer as before. A tab from before 7b answers DA1 only as owner,
    which is when the host doesn't. Only DA1 is answered by the host: its answer doesn't depend on the screen or
    on the viewer. DA2, DA3 and the cursor, mode and colour reports are only ever the owner tab's.
- **Queries in flight at replay-start**: a query the agent sent before a viewer attached is replay to that viewer
  and isn't answered by it. An agent still waiting on one when someone opens its terminal keeps waiting (most time
  out and carry on). That is accepted: answering replayed queries would type a stale answer into the agent
  whenever it isn't waiting, which is worse; and DA1, the one query that is common at start, was answered by the
  host when it was sent, since no tab owned the terminal then. The boundary is the `hello.offset` of the attach,
  and what counts is where a query ends: xterm.js acts on its final byte, so a query that starts before
  `hello.offset` and ends after it is live, and the owner answers it once. On Windows, ConPTY answers DA1 itself
  (`CSI ? 61 ; 6 ; 7 ; … c`, seen in CI) and doesn't pass it on, so neither the host nor a tab sees it; the rule
  above applies where DA1 reaches the host (Linux, macOS). Whether ConPTY passes OSC 11 (the background colour query) on, so
  that the owner tab still answers it there, is unknown: CI doesn't show it (the UI test runs only on Linux). So an agent that waits at startup
  for its cursor position (`CSI 6 n`) with no tab open gets no answer until it asks again with a tab attached:
  opening a tab later doesn't answer the query it already sent.
- **Output can raise "Needs you"**: anything printed in a session's terminal (a `cat` of a file, the output of
  `ssh`, a test that rings the bell) can raise a fallback inbox item with any text up to 200 characters
  ([6.7](#67-fallback-bell-and-osc)). That is accepted: the item can't be answered or acted on from Hangar, it
  only asks the person to look at the terminal, it is cleaned like all inbox text, and there is at most one per
  session, at most one change a second.
- **Other sequences in replay**: replaying a session's output (live or the last output of an ended session)
  re-runs its OSC sequences too. That is accepted: the title is not shown, an OSC 8 link still asks before it
  opens, OSC 52 (clipboard) is not loaded, and an ended session takes no input.

### 5.5 Hook ingress

`POST /api/hooks/:sessionId` with `Authorization: Bearer <hook-token>`, no `Origin` header, and body
`{"v":1,"agent":"claude","event":"notification","payload":{…}}` (max 64 KiB, nesting depth ≤ 32; `parseHookIngress`
in `src/protocol/events.ts`). `v` is the body version: a `notify` from an older installed copy sends its own, and the
coordinator refuses versions it doesn't know. The coordinator compares the token in
constant time against the session's token, hands the payload to the adapter's `parseHook`, and answers `204`.
The payload is untrusted text: it is bounded, stripped of control characters and only ever rendered as text.

Hooks are accepted only while the session is starting or running; the token is revoked when its exit is recorded,
and on remove.

**The token goes only to our coordinator.** Whatever answers on the port may not be ours: the coordinator may have
restarted on another port and something else bound the old one. So `notify` first asks
`POST /api/hooks/:sessionId/challenge {nonce}` and the coordinator answers `{proof}`, where proof is
`HMAC(SHA-256(token), "agent-hangar/hook/v1" ‖ sessionId ‖ nonce ‖ port)` (`hookProofInput` in
`src/protocol/events.ts`) and port is the one the coordinator itself listens on. The coordinator keeps only the
token's hash ([5.6](#56-dashboard-authentication) for the file), so it can answer without holding the token, and a
listener without the hash can't. `notify` checks the proof in constant time and only then sends the token and
the payload. For a session with no token the answer is random, so the route says nothing about which sessions
exist.

### 5.6 Dashboard authentication

**The dashboard proves the server before it sends its credential.** An open tab keeps its origin
(`http://127.0.0.1:4317`) while Hangar may have moved to another port and something else bound this one. So before
any authorized request, the SSE stream and each terminal socket, and again after any dropped connection, the SPA
sends `POST /api/auth/verify {id, nonce}` without its credential, where
`id = hex(SHA-256(hex(SHA-256(credential))))`, and checks `proof = HMAC(SHA-256(credential),
"agent-hangar/spa/v1" ‖ id ‖ nonce ‖ port)` with WebCrypto (`spaProofInput` in `src/protocol/http.ts`). The
coordinator keeps exactly that inner hash, so it can answer; a squatter has only a hash of it. For an unknown id
the answer is keyed by a per-process secret, as stable as a real one, so the route doesn't tell which credentials
exist. The hook challenge ([5.5](#55-hook-ingress)) is the same idea. Each route is rate limited per key (10
answers a second per credential id or session id, 1000 in all, then 429), so a flood about one key doesn't starve
the real tab or the hooks; notify asks once more after a short pause on 429. A tab that meets an impostor sends it
nothing, forgets its credential, and says Hangar has probably moved (`agent-hangar open`).

**A credential works only on the port it was issued on.** The proof keeps a tab from sending to a squatter, and
the browser keeps nothing for the origin (below), but a credential could still leak some other way. So each
stored credential records its port; the
coordinator refuses one presented on another port, and when it starts listening it revokes every credential
issued for a different port (a new origin needs `agent-hangar open` anyway). That also covers a squatter that
replays later, once Hangar is back on the old port: those credentials were revoked at the hop. 

**Threat model: the loopback origin can't be trusted across Hangar's downtime.** While Hangar is stopped (or has
moved), any local program can bind its port and serve its own page at the very origin the dashboard uses. It can
reset every `/api` connection, so an open tab sees only "unreachable" and has no impostor to react to; once the
user reloads, the program's page runs at the origin and reads whatever the browser keeps for it (`sessionStorage`
survives a reload; `localStorage` and IndexedDB survive everything). A page it leaves open becomes same-origin with
the real Hangar when Hangar returns, so a same-origin request for the credential can't be authenticated either.
Hence: the credential never sits in origin storage and is never handed to a page, only to the verified server, as
a header or the first terminal frame. The proof above covers the live tab; port binding covers a credential that
leaked anyway. What's left is denial of service (a squatter can keep the dashboard from working while it holds
the port, and a flood of challenges about random ids above the total limit makes verify answer 429), which fails
closed.

There is **no ambient credential**. Browsers don't isolate cookies by port, and `SameSite` ignores ports, so a
cookie set by `127.0.0.1:4317` would also be sent to every other server on `127.0.0.1:*`: another user's server,
or an agent's own dev server. Any of them could replay it with a forged `Origin`. So:

1. **Minting a launch code over a user-only channel**: `agent-hangar start` and `agent-hangar open` read the
   **control secret** (`<state>/tokens/control`, 32 random bytes, `0600` / per-user ACL). The secret itself is
   **never sent**: whoever answers on the port in `coordinator.json` may not be our coordinator (it may have died
   and another local user bound the port). Instead the CLI and the coordinator run a challenge-response like
   host protocol v1 ([5.1](#51-host-protocol-v1-coordinator--session-host)), `src/protocol/http.ts`:
   - The CLI first checks that `coordinator.json` names a live process with the process identity it recorded
     (its start time, as for the lock in [8.4](#84-installed-copies-and-upgrades)), and that `/api/health`
     answers with our API version. Health says nothing else, so there is nothing to imitate.
   - `POST /api/auth/challenge {clientNonce}` → `{serverNonce, proof}`, where proof is
     `HMAC(control, "agent-hangar/coordinator/v1" ‖ "coordinator" ‖ clientNonce ‖ serverNonce ‖ port)`. The CLI
     checks it in constant time **before sending anything else**; a squatter can't produce it and has seen only
     a random nonce.
   - `POST /api/auth/launch-code {clientNonce, serverNonce, proof, launcher?}` with the CLI's proof
     `HMAC(control, … ‖ "cli" ‖ serverNonce ‖ clientNonce ‖ port)`. The server nonce lives 30 s and is redeemed
     by the first valid proof, so a recorded request can't be replayed. The role and the nonce order keep the
     two proofs from standing in for each other.
   - The server nonce is **stateless**: its issue time, 8 random bytes and
     `HMAC(control, "nonce" ‖ time ‖ random ‖ clientNonce ‖ port)`. Answering a challenge stores nothing; the
     coordinator remembers only nonces redeemed by a valid proof until they expire, and only a holder of the
     control secret can add to that. So a local process flooding `/api/auth/challenge` can't push out the CLI's
     challenge (it could with a bounded table of open challenges). The CLI retries a request that gets no answer
     twice over about a second.
   Both routes are for the CLI only and refuse any request with an `Origin`. The answer is a launch code: 128
   random bits, single use, valid for 60 s, kept only in coordinator memory.
2. **Never in argv**: the code must not appear on any command line, because `ps` and `/proc/*/cmdline` are
   readable by other local users, who could exchange it first with a forged `Host`/`Origin` from a non-browser
   client. Single use alone would only reveal that theft afterwards. Instead the CLI writes a **launcher page**,
   `<runtime>/open-<random>.html` (`0600`, in the user-only runtime directory), containing a small script that
   does `location.replace("http://127.0.0.1:<port>/#code=<code>")`, and opens *that file* (`file://…`) with the
   system opener. Only the file path is in argv (the Jupyter approach). The CLI also prints the plain dashboard
   URL **without** a code.
   - **Who deletes the file**: the coordinator, not the CLI, which may already have exited. It deletes the file
     when the code is exchanged or expires (60 s), and on start it sweeps any stale `open-*.html` left in the
     runtime directory.
   - **Confined browsers**: Snap and Flatpak browsers (the default Firefox on Ubuntu is a snap) often can't read
     files under `$XDG_RUNTIME_DIR` or in hidden home directories. If the coordinator sees no exchange within a few
     seconds of opening the file, the CLI says so and suggests `agent-hangar open --print`. `doctor` also detects a
     snap or Flatpak default browser.
   - **`--print`**: for headless, SSH or confined-browser setups, `agent-hangar open --print` prints the
     code-bearing URL to the user's own terminal on request, warning that it is valid for 60 s and is then in
     the scrollback.
3. **Exchange, atomically**: the SPA immediately calls `POST /api/auth/exchange {"code":…}` (Host and Origin
   checked). The coordinator looks the code up and **deletes it in the same synchronous step, before any
   `await`**, so two concurrent exchanges can't both win; the loser gets `401`. The SPA receives a **dashboard
   credential** (256 random bits, base64url; stored hashed in the coordinator; idle expiry 12 h, absolute
   expiry 7 days) and removes the fragment from the address bar with `history.replaceState`. The code was
   already spent, so the fragment left in history is useless.
4. **Storage**: the credential is kept **in the tab's memory only**: never in `sessionStorage`, `localStorage`
   or IndexedDB, and never handed to another tab (no `BroadcastChannel`). A reload or a new tab shows "This tab
   is not signed in" with `agent-hangar open` to copy; the session selection is kept in `localStorage` (it isn't
   a secret). See the threat-model note below for why.
   - **UX cost**: every reload or new tab needs `agent-hangar open` (or a pasted `open --print` link). This is
     deliberate: nothing survives the tab that another local server could pick up. The coordinator keeps running.
5. **Use**: sent as `Authorization: Bearer …` on every fetch (SSE included, since we read SSE with `fetch`)
   and as the first WebSocket message (5.4). It is never put in a URL, cookie or log.
6. **Restart**: credential hashes are persisted (`tokens/credentials.json`, `0600`), so a coordinator restart
   doesn't log the dashboard out; `agent-hangar stop --logout` revokes them all.
7. **Installed PWA and phone (v0.2)**: a credential in memory is lost when an installed PWA is killed, and a
   service worker can't read it. Paired devices (R3) therefore get **device credentials** stored in IndexedDB,
   with their own lifetime and revocation, sent only by the PWA's own code. The phone/overlay listener has its own
   `Host`/`Origin` allowlist (the overlay hostname only), separate from the loopback one, and never accepts
   loopback dashboard credentials.

The persistent material on disk (`tokens/*`) is readable only by the user (`0600`, per-user ACL on Windows); no
long-lived secret is ever passed on a command line.

## 6. Attention and the hook flow per agent

### 6.1 Model

Two layers, kept separate: **session attention** (a summary state per session, for the sidebar) and **inbox
items** (one record per thing that wants a person, for the inbox and later the phone).

**Session attention** is derived from the session's open inbox items and its latest lifecycle signal:

| State | Meaning | Shape and word in the UI |
|---|---|---|
| `needs-you` | At least one open `permission` or `question` item | ◆ Needs you |
| `review` | At least one open `review` item and nothing that needs you | ✓ Ready for review |
| `error` | Agent reported an error or crashed | ✕ Failed |
| `running` | Prompt submitted / tool running | ring, Running |
| `idle` | Nothing pending | ○ Idle |
| `unknown` | No hook seen (adopted session, unsupported version, hooks broken) | ? Status unknown |

An agent without a start hook (`startHook: false` on its adapter: Codex, whose only hook is a finished turn) is
`idle` once spawned, and its silence before the first turn is not reported as `hooks_silent`. A session whose hooks are
silent shows "? Status unknown" only while nothing in the inbox says more: an open item (a wait, a fallback item
included, a review or an error) is shown instead, with the silent hooks as a secondary warning
(`statusUnknown`, `src/protocol/session.ts`). Every new run
of the agent (each spawn: Resume; a coordinator restart that re-adopts a running agent is not one) starts afresh: the previous run's open `review` items are
acknowledged and its waits superseded, since the process they came from is gone. An error it reported stays
open, marked `earlierRun` and shown as "Previous run: …", until the user dismisses it, and doesn't make the
session Failed. Resume is offered only when the agent could resume (`canResume` on the adapter: pi needs its
session file, written after its first answer); otherwise the session says why (`noResumeReason`). The lifecycle is
`unknown` until the new run's first hook (or `idle` at once, without a start hook).

**Inbox items** are first-class records in the coordinator:

```ts
interface InboxItem {
  id: string;                     // i_<ULID>
  sessionId: string;
  kind: 'permission' | 'question' | 'review' | 'error'
      | 'connector-write' | 'decide';  // last two reserved: v0.2 MCP gateway, v0.3 plan board
  agentRequestId?: string;        // the agent's own ID for the request (e.g. Claude tool_use_id), when it gives one
  title: string;                  // bounded plain text
  detail?: { command?: string; cwd?: string; tool?: string; path?: string; text?: string };  // bounded, as reported; a command keeps its line breaks
  risk: RiskTier;                 // from classifyRisk(); 'unknown' is treated as the highest tier (6.10)
  confidence: 'hook' | 'fallback'; // hook = from the agent's own event; fallback = bell/OSC
  createdAt: string;              // RFC 3339
  expiresAt?: string;             // after this, the item can no longer be acted on remotely
  stale: boolean;                 // the agent moved on (a later hook) without Hangar seeing a resolution
  resolution?: {
    outcome: 'allowed' | 'denied' | 'answered' | 'accepted' | 'acknowledged' | 'changes-requested' | 'dismissed' | 'superseded';
    resolvedBy: { principal: string; via: 'desktop' | 'phone' | 'terminal' | 'agent' };
    at: string;
  };
}
```

Rules:

- Hooks create items (`claude:permission` → `permission`, `claude:stop` → `review`, …). A later hook for the same
  session that shows the agent moved on (`UserPromptSubmit`, a tool result, `Stop` after a permission) resolves
  open `permission`/`question` items as `superseded` with `via: 'terminal'` when Hangar didn't resolve them itself;
  if it can't tell, the item is marked `stale` instead of being guessed closed.
- `review` items (a finished turn) go to a separate **Ready for review** list, not the inbox, matching the mocks:
  the inbox is for things blocked on you. Acknowledging a review item (selecting the running session, or pressing **Review**, which opens it) resolves it
  as `acknowledged` by the desktop principal; typing on in the terminal does the same via `terminal`. Viewing is not
  accepting: `accepted` is reserved for the explicit accept on the v0.3 Review screen, with its evidence.
- Items are kept 7 days after resolution, then pruned; open items survive a coordinator restart (persisted).
- Fallback signals create items with `confidence: 'fallback'` and `risk: 'unknown'`; a hook item for the same
  session within 2 s supersedes them.
- The inbox lists open items oldest first; the sidebar never duplicates it (UX review, item 3).
- A new prompt (`UserPromptSubmit` or the agent's equivalent) also accepts open `review` items via `terminal`: the
  user carried on in the terminal. A finished turn replaces the session's older open `review` item, so there is at
  most one per session.
- Tool events match open items by `agentRequestId`; when either side has none, the item is marked `stale`.
- At most 50 open items per session: further events are dropped, so a flood of forged events can't grow memory.
  At most 200 resolved items per session (the oldest go first), pruned on every transition along with those
  older than seven days. Resolved items keep 512 characters of detail.
- A detail field cut to a length limit marks the detail `truncated: true`. The UI says so, and an approval flow
  never shows a truncated command as the whole command.
- A second open item with the same `agentRequestId` is refused: the first one wins, so a forged event can't
  shadow the item a decision (6.9) will be matched against.
- A fallback signal within 2 s *after* a hook's wait (a `permission` or `question` item) is the same event seen
  twice and adds nothing. Any other hook item (a finished turn's `review`, an `error`) is a different event: a
  wait the agent signals just after it (Codex finishing a turn, then asking for approval) still raises an item. While a hook's wait is open, a fallback signal adds nothing at all: the session already says it needs the
  person, with more than a bell can say.
- **Snooze** (step 8d): an open wait or error can be snoozed for a time (1 minute to a week) or until the
  session's next turn starts or ends (`snooze`, persisted). A snoozed item leaves the inbox list for "N snoozed"
  and leaves the top bar's "N need you", which counts sessions with an open wait that isn't snoozed, hidden
  sessions included. The session's attention is unchanged (still Needs you: the agent still waits), and nothing is
  paused. Review items aren't snoozed; they have their own list.
- **Undo** (step 8d): a Dismiss or Review from the dashboard can be undone for 8 s by the server's clock
  (`reopenItem`): the item is open again as it was. Nothing the agent or the terminal resolved can be undone, nor
  a review a newer finished turn replaced, and the open-item limit still holds. Once the session reported anything
  after the Dismiss or Review (the call ended, a new turn), Undo is refused (`moved_on`, 409) and the toast says
  "Can't undo: the agent has moved on."
- Reserved kinds (`decide`, `connector-write`) can't be resolved through `POST /api/inbox/:id/resolve`.
  `expiresAt` is set only by the v0.2 remote flows; an expired item can't be resolved.
- Attention priority: `needs-you` (open `permission`, `question` or the reserved kinds) → `review` → `error`
  (an open `error` item, or the lifecycle state) → the lifecycle state.

These rules are the pure transition functions in `src/protocol/inbox.ts` (`applySignal`, `acknowledgeReview`,
`resolveItem`, `pruneResolved`); the coordinator supplies the clock and ID factory.

In v0.1 the attention marker is not the decision UI: the user answers permission prompts in the real terminal,
so v0.1 items are resolved only via `terminal` or by acknowledgement. Deciding from Hangar is the
[6.9](#69-blocking-decision-hook-seam) seam.

### 6.2 The `notify` CLI

```txt
agent-hangar notify <agent>:<event> [json-arg]
```

- Reads `AGENT_HANGAR_SESSION_ID`, `AGENT_HANGAR_URL` (e.g. `http://127.0.0.1:4317`), `AGENT_HANGAR_DISCOVERY` and
  `AGENT_HANGAR_HOOK_TOKEN` from the environment set at launch. If any is missing, exits 0 immediately: this is
  how hooks stay harmless in sessions Hangar didn't start.
- Reads the payload from stdin (Claude Code, OpenCode plugin) or the last argv (Codex), up to 64 KiB; extra input
  is discarded.
- Finds the coordinator: first the one `coordinator.json` names now (its path is `AGENT_HANGAR_DISCOVERY`, read
  bounded and validated with `parseDiscoveryFile`), so a coordinator that came back on another port is followed;
  then `AGENT_HANGAR_URL`. Each candidate must answer the hook challenge ([5.5](#55-hook-ingress)) before it gets
  the token.
- 750 ms in all. On any error (refused, timeout, a failed proof, non-2xx) exits 0 silently.
- Never writes to stdout (Claude Code treats stdout of some hooks as context or decisions) and never to stderr
  unless `AGENT_HANGAR_DEBUG=1`.
- Never blocks the agent's decision: it doesn't return hook decisions or exit 2.
- Starts in under ~60 ms: it imports only `node:` built-ins, `src/protocol` and `src/platform` (the same rule as
  [2.1](#21-agent-hangar-cli) and [12](#12-repository-layout), enforced by ESLint).

The hook command is written as an absolute path to the Node binary plus the **installed copy** of the CLI script,
`"<node>" "<state>/versions/<version>/notify.js"` ([8.4](#84-installed-copies-and-upgrades)), never a path inside
the npx cache. A cache clean or an upgrade therefore can't break the hooks of a running session.

`notify` is deliberately **non-blocking**: it only reports. Anything that waits for a person's decision goes through
the separate decision hook ([6.9](#69-blocking-decision-hook-seam)).

### 6.3 Claude Code

Injected with `claude --settings <session-dir>/claude-settings.json`. Settings passed this way are merged with
the user's own settings, so their hooks keep running; ours are additive.

| Hook event | Our event | Attention |
|---|---|---|
| `SessionStart` | `claude:session-start` | records `session_id` as the conversation reference; `idle` |
| `UserPromptSubmit` | `claude:prompt` | `running` |
| `PreToolUse` (every tool) | `claude:tool-start` | `running`; the call is kept in memory for a permission preview (below) |
| `PostToolUse` (every tool) | `claude:tool-end` | `running`; the call's permission item, matched by `tool_use_id`, superseded |
| `Notification` (matcher `permission_prompt`) | `claude:permission` | `permission` item |
| `Notification` (matcher `idle_prompt`) | `claude:idle` | `question` item (idle after asking) |
| `Stop` | `claude:stop` | `review` item; open permission/question items superseded |
| `SessionEnd` | `claude:session-end` | `idle` / exited |

Resume: `claude --resume=<session_id>` ([6.11](#611-conversation-references-are-untrusted)). The hook JSON on stdin
carries `session_id`, `cwd` and `hook_event_name`; the adapter reads only those and the notification `message`
(bounded). `session_id` must be a UUID, or it is ignored.

**Permission previews** (step 8d). The `Notification` hook carries only a message, so the tool hooks say which
call a permission is for. From `PreToolUse` the adapter reads `tool_use_id`, `tool_name`, `cwd` and, from
`tool_input`, only the shell `command` or the file (`file_path`, `notebook_path`); never a file's new contents or
an edit's text. The coordinator keeps the calls still open per session in memory only (`src/coordinator/tool-calls.ts`,
at most 8), and drops them when they end, at a new prompt, at the end of the turn and when the session ends;
nothing of them is stored except in the item they preview.

- A permission gets a preview only while exactly one call is open **and every call's end so far matched an open
  call by its ID**. Then it gets that call's tool, command or file, folder and `tool_use_id` as `agentRequestId`,
  so that call's end, and no other, resolves it. An end with no ID, or an ID no open call has, could be any call's:
  the session's calls are ambiguous, with no preview, until nothing is open or the turn ends. Parallel tool calls,
  a subagent's, and a lost count (over 8) give no preview either. An item without an ID is never resolved by a
  call's end, only marked stale.
- notify parses and sends at most 64 KiB. Of a bigger payload (a long command, a large tool result) it reads up
  to 1 MiB only to find the top-level `tool_use_id` and `tool_name`, which Claude Code puts after the tool's
  input, by a scan that ignores nested values and strings; nothing else of it is sent. Such a call still owns its
  wait: its item names the tool, says the command is too long to show, is `unknown`, and its own end closes it.
- A preview shows at most 2,000 characters or 20 lines of a command, then "… cut short (N more characters)".
- Shown exactly, with hidden characters as `<U+XXXX>`; any of them, or a cut, makes the risk `unknown`.
- OpenCode reports a bash permission's command as its one pattern: it is shown as the command and rated by the
  same classifier, so "Why:" matches it (when it arrived whole, with no hidden characters). Codex's waits come
  only from terminal notifications, which any program's output could forge, so they stay `unknown`; pi has no
  permission prompts.
- The preview also needs the prompt to name the open call's tool (Claude Code's "… permission to use Bash"): a
  call whose start was lost can't lend its preview to another call's prompt.
- The risk comes from the classifier ([6.10](#610-risk-classifier)). A shell command is never `writes-local`, and
  `read-only` only in a plain form. The call's folder must resolve inside the session's, and a file tool's target
  is resolved component by component with `lstat`/`readlink` (never `realpath`). A UNC, device or network-mount
  path (`\\`, `//`, `/net`, `/Volumes`, `/mnt`, ...), as given or as a link's target, is never looked up. The
  lookups are asynchronous, at most 32 per call and 200 ms in all; past either, `unknown`. A hook's signals are
  applied in order behind a preview's check.
- Both hooks run `notify`, which never decides, prints or exits 2; each hook also has a 5 s `timeout` in the
  injected settings. Each tool call waits for one short `notify` run (at most 750 ms, usually far less), and the
  agent's own permission prompt is unchanged. A tool call that changes nothing writes nothing to `inbox.json`.

Model: `--model=<alias or ID>` (aliases such as `sonnet`, `opus`, `sonnet[1m]`); it works with `--resume` too.
Spend: none from hooks, verified at 2.1.358 ([6.12](#612-spend-as-reported-by-the-agent)).

### 6.4 Codex

Pinned: `@openai/codex` 0.180.0, verified against tag `rust-v0.180.0` (commit cc8ab2e). Sources cited as
`codex-rs/…`.

Injected with two argv elements, `-c` and `notify=[<node>,<notify.js>,"codex:turn-complete"]`. No shell is
involved: Codex runs `notify` as an argument array with stdin, stdout and stderr null, and appends one JSON
string as the last argument (`codex-rs/hooks/src/legacy_notify.rs`). `-c` is repeatable and accepted before or
after a subcommand. Its keys are checked against a frozen list, and `notify` and `tui.*` are on it. The value is
TOML. Each array element is encoded with `JSON.stringify`, because JSON string escapes are valid TOML
basic-string escapes. Strings containing control characters (U+0000–U+001F, U+007F) or lone surrogates are
**refused** rather than encoded, since `JSON.stringify` emits DEL and lone surrogates that TOML rejects. A Windows
path such as `C:\Users\n…\node_modules` stays a path instead of gaining a newline (`\n`) or an invalid `\U`
escape. A test reads the value back with a real TOML parser.

- **Payload**: the only event is `agent-turn-complete`, with `thread-id` (a UUID), `turn-id`, `cwd`, `client`,
  `input-messages` and `last-assistant-message`. On Windows, when the command line would be too long, Codex drops
  the messages and adds `messages-omitted: true`. The adapter reads only `type`, `thread-id` (as the
  conversation reference) and `last-assistant-message` (bounded).
- `agent-turn-complete` → `review` item.
- **Resume**: `codex resume <uuid>`. A UUID never starts with `-`, so `--` isn't needed, and the UUID is checked
  again at resume time.
- **Model**: `--model=<name>`. `-c model=` also works but prints a deprecation hint.
- **Approval requests never reach `notify`.** Codex 0.180.0 does have lifecycle hooks (`PermissionRequest`,
  `Stop`, …), but they run as shell strings with JSON on stdin, which our argv-only rule excludes. Hooks from the
  user, the project or `-c` also run only once trusted by hash. So approval waits come from the terminal
  instead (step 7b). The adapter passes
  `-c tui.notifications=["approval-requested","plan-mode-prompt","async-question"]` (the waits;
  `codex-rs/tui/src/chatwidget/notifications.rs:29-99`), `-c tui.notification_method="osc9"` (`auto` sends a bare
  BEL to a terminal it doesn't recognise, which Hangar's PTY is; `notifications/mod.rs:19-27`) and
  `-c tui.notification_condition="always"` (the default, `unfocused`, needs focus reports that the PTY doesn't
  send; `tui.rs:1284-1288`). The coordinator's fallback detector ([6.7](#67-fallback-bell-and-osc)) turns the
  OSC 9, with its text ("Approval requested: npm test", "Codex wants to edit 2 files"), into a `question` item of
  fallback confidence. It can't be answered from Hangar (Codex has no way in for that), so the person answers in
  the terminal and the item stays until the turn ends (`agent-turn-complete` supersedes it, 6.1); the launcher
  says so. `agent-turn-complete` is left out of the list: `notify` already reports finished turns, with the
  thread ID. Codex coalesces notifications per redraw and skips them while an overlay is open in its TUI, so an
  approval can, rarely, raise no item; the terminal still shows it.
- `-c notify=…` replaces a user's own `notify`: arrays from config layers replace each other, they aren't merged.
  v0.1 doesn't chain to the user's notifier, and the launcher says so when the user's `config.toml`
  (`$CODEX_HOME/config.toml`, else `~/.codex/config.toml`) sets a top-level `notify`.
- **Spend**: none, and no tokens either. The `notify` payload carries neither tokens nor cost (its schema,
  `codex-rs/hooks/src/legacy_notify.rs:16-30`, is the fields above). Codex writes token counts only to its own
  rollout files (`$CODEX_HOME/sessions/…/rollout-*.jsonl`, `token_count` events: `codex-rs/rollout/src/policy.rs:57,150`),
  which Hangar doesn't read in v0.1; a token cap could read them later. Dollar figures exist only server-side, in
  the account's usage (ChatGPT login only), so the spend cap is unavailable for Codex ([6.12](#612-spend-as-reported-by-the-agent)).
- **Windows**: the npm package's `bin/codex.js` starts the native `codex.exe` from the platform package. Hangar
  resolves the npm `.cmd` shim to `node bin/codex.js` and spawns that.

### 6.5 OpenCode

Pinned: `opencode-ai` 1.19.6, verified against tag `v1.19.6` (commit f4e363c, repository now `anomalyco/opencode`).

The adapter writes `<session-dir>/opencode-plugin.mjs` and `<session-dir>/opencode-config.json`. The config
lists the plugin by `file://` URL and includes `$schema`, because OpenCode writes a `$schema` into an
`OPENCODE_CONFIG` file that lacks one. The config is named by the `OPENCODE_CONFIG` environment variable.
OpenCode merges it after the user's global config and before project config; `plugin` lists from all sources add
up. If the user has set `OPENCODE_CONFIG` themselves, it is kept and the plugin goes in `OPENCODE_CONFIG_CONTENT`
instead (merged later; it holds only `plugin`). If both are set, the launch is refused rather than replace either.
`OPENCODE_PURE` turns off every external plugin, and the launcher warns when it is set.

**Hook variables stay out of tools** (accepted in the step-7a security review). When the plugin loads, it takes `AGENT_HANGAR_SESSION_ID`, `_URL`,
`_DISCOVERY` and `_HOOK_TOKEN` out of `process.env`, keeping them for its own `notify` calls. The TUI runs
OpenCode's server in a Worker whose environment is a copy of `process.env` at start (`cli/cmd/tui.ts:249-253`).
Plugins load there, and the shell tool builds each command's environment from that Worker's `process.env` when
it runs (`tool/shell.ts:416-425`; `session/prompt.ts:553-562` for `!` commands). So tools, and an `opencode`
started inside the session, never get the token. Such a nested OpenCode still inherits `OPENCODE_CONFIG` and
loads the plugin, but with no token the plugin reports nothing, so it can't report as this session: that closes
the impersonation. `OPENCODE_CONFIG` is kept on purpose: OpenCode
re-reads its config on reload (SIGUSR2, `tui.ts:258`), and without it Hangar's plugin would drop out. The taken
values are kept on `globalThis`, so a re-import after a reload still has them. Not verified: that Bun gives the
Worker its own `process.env` exactly as Node does (the TUI passes `env` explicitly, which in both runtimes makes
the Worker's own copy).

What this is not: on Linux, `/proc/<agent pid>/environ` still shows the environment the agent started with,
token included, to any process of the same user (a tool can read `/proc/$PPID/environ`). Taking the variables
out of `process.env` stops casual inheritance by tools and nested agents; it is not confidentiality against code
running as the user. What the token allows is bounded: it is per session, revoked when the run ends, and posts only
hook events for that session.

The plugin runs in OpenCode's Bun runtime. Its only export is the plugin, because OpenCode treats every export
of a module as one. It spawns our `notify` with the event JSON as the last argument: no shell, stdio ignored,
`unref`'d, never awaited. Event shapes follow the runtime (`packages/schema/src/v1/session.ts`,
`v1/permission.ts`), not the plugin package's `.d.ts`, which is stale at 1.19.6 (it still says
`permission.updated`):

| OpenCode event | Our event | Attention |
|---|---|---|
| `session.created` / `session.updated` (first without `parentID`) | `opencode:session-start` | conversation reference (session ID); `idle` |
| `message.updated` with a user message in the main session | `opencode:prompt` | `running` |
| `permission.asked` (`{id: "per_…", sessionID, permission, patterns, …}`) | `opencode:permission` | `permission` item (`per_…` as `agentRequestId`) |
| `permission.replied` (`{sessionID, requestID, reply}`) | `opencode:permission-replied` | the matching item superseded |
| `session.idle` of the main session | `opencode:idle` | `review` item, with this run's spend |
| `session.error` (not a subagent's; not `MessageAbortedError`, which is Esc) | `opencode:error` | `error` |

- Sessions with a `parentID` are subagents. Their idle and errors aren't the main turn's, but their permission
  requests are shown (they wait for the same user) and their cost counts.
- **Resume**: `--session=<id>`, checked against the shape OpenCode generates, `^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$`
  (OpenCode itself checks only the `ses` prefix). A bad ID makes OpenCode exit 1 with "Invalid session ID".
- **Model**: `--model=<provider/model>`. OpenCode splits on the first `/`, and a model without one is refused by
  the adapter: OpenCode would only show a warning toast and carry on.
- A plugin permission hook (`permission.ask`) is declared in the plugin types but never called at 1.19.6.
  Deciding from Hangar (6.9) would use OpenCode's `POST /permission/:requestID/reply`, later.
- **Spend**: each assistant message's `cost` (USD from models.dev prices; cumulative within a message). The
  latest value per message, subagents' included, is summed for the run and sent with `session.idle`.
- **Windows**: there is no JS launcher. npm's `opencode.cmd` points at `node_modules\opencode-ai\bin\opencode.exe`,
  which postinstall replaces with the native binary. Hangar resolves the shim to that `.exe` and spawns it directly.

### 6.6 pi

Pinned: `@mariozechner/pi-coding-agent` 0.73.1, verified against tag `v0.73.1` (commit 781152f). It is the last
release under that name. From 0.74.0 the package is `@earendil-works/pi-coding-agent`, and re-pinning is a
later adapter change.

The adapter passes `--extension <session-dir>/pi-extension.mjs`. pi loads it in its own Node process
(`export default function (pi) { pi.on(…) }`; `src/core/extensions/loader.ts`), and it spawns `notify` the same
way as the OpenCode plugin. pi's flags take their value as the next argument: `--model=x` would be read as an
unknown flag (`src/cli/args.ts`). Values never start with `-`: models are checked in `src/protocol`, and session
paths are absolute.

| pi event | Our event | Attention |
|---|---|---|
| `session_start` (session file from `ctx.sessionManager.getSessionFile()`) | `pi:session-start` | conversation reference (session file, kept server-side); `idle` |
| `agent_start` | `pi:agent-start` | `running` |
| `tool_execution_start` / `_end` of the `ask_user` tool (pi-ask-user) | `pi:question` / `pi:answered` | `question` item, matched by tool call ID |
| `message_end` of an assistant message with `stopReason: "error"` | `pi:error` | `error` |
| `agent_end` | `pi:agent-end` | `review` item, with this run's spend |

- **Hook variables stay out of tools**, as for OpenCode: the extension takes Hangar's hook variables out of
  `process.env` when it loads. pi's bash tool builds its environment from `process.env` each time it runs a
  command (`getShellEnv`, `src/utils/shell.ts:108-120`, called from `src/core/tools/bash.ts:138`). Extensions
  load before any tool runs, so tools and subagent processes (`pi -p` children) never get the token. As for
  OpenCode, the agent's own `/proc/<pid>/environ` on Linux still shows it to same-user processes: this narrows
  inheritance, it isn't confidentiality against code running as the user ([6.5](#65-opencode)).
- pi has no built-in permission prompt; only extensions gate, through `tool_call`. pi-ask-user 0.9.0 (the last
  for `@mariozechner`) emits no "question shown" event, so the tool's execution is the signal.
  `@gotgenes/pi-permission-system` 5.11.0 emits only decisions, not "prompt shown", so it isn't mapped; the
  fallback covers it.
- Subagents (pi-subagents) are separate `pi -p` processes that don't load an extension passed with `-e`, so they
  can't overwrite the conversation reference.
- **Resume**: `--session <file>`. A full path keeps pi from treating the value as an ID prefix, which could find a
  session under another project and ask on stdin whether to fork it. The file is checked again at resume time:
  canonical, `.jsonl`, inside pi's sessions folder (`PI_CODING_AGENT_SESSION_DIR`, else
  `PI_CODING_AGENT_DIR/sessions`, else `~/.pi/agent/sessions`), and starting with pi's session header. pi writes
  the file only after the first answer, so a session stopped before that isn't resumable, and the error says so.
  A `sessionDir` set in pi's own settings isn't followed in v0.1.
- **Model**: `--model <provider/id[:thinking]>`.
- **Spend**: each assistant message's `usage.cost.total` (USD from pi's model prices), summed for the run, sent
  with `agent_end`.
- **Windows**: the bin is `dist/cli.js` (a Node script). Hangar resolves the npm `.cmd` shim to
  `node dist/cli.js`.

### 6.7 Fallback: bell and OSC

The coordinator (`src/coordinator/fallback.ts`, step 7b; the host only streams bytes) reads every running session's
output with a small state machine, not regexes over text: BEL (`0x07`) outside any string, `OSC 9 ; <text>` and
`OSC 777 ; notify ; <title> ; <body>`, each ended by BEL or ST. It follows xterm's parser where that matters: BEL
rings inside CSI and escape sequences but not inside an OSC, DCS, SOS, PM or APC; CAN and SUB cancel; another ESC
ends a string; C1 controls sent as UTF-8 act like their ESC forms, also inside an OSC (U+0085 ends one unread),
as in xterm.js and the host's VT tracker. ConEmu's numeric OSC 9 commands (`9;4;…`
progress and the like) and other OSC 777 commands aren't notifications, and an OSC longer than 4 KiB (a clipboard
write) is skipped. A notification wrapped in tmux's passthrough (`ESC P tmux; … ESC \`, which an agent sends when
it believes it runs in tmux, say because Hangar was started inside one) is unwrapped and read.

- **Watched without viewers.** The terminal hub keeps a host subscription for every running session, from its
  first byte for one just spawned, from where its output is for one adopted after a coordinator or host restart
  (what it printed while no coordinator watched is not read). Each byte goes through the detector once, at its
  offset: replays for a viewer aren't read again, and after a gap (output evicted while the hub fell behind) the
  detector starts afresh.
- **Items.** A notification raises a `confidence: 'fallback'` `question` item (risk `unknown`) titled with its
  bounded, cleaned text; a bell raises "The agent rang the terminal bell". A hook item within 2 s supersedes it,
  and a fallback signal within 2 s after a hook's wait is ignored, since it is the same event seen twice (6.1). There
  is at most one open fallback item per session: a bell adds nothing to it, a notification replaces it (the
  newest text wins), and a new prompt or a finished turn supersedes it like any wait.
- **Bounded work.** A session passes on at most one signal a second: one that comes sooner is held and passed on
  when the second is up, the latest replacing an earlier one (a notification's text over a bell). The detector's
  work is linear in the bytes, with fixed buffers and at most one signal per read, so 50 000 forged
  notifications in 1.4 MB cost what reading 1.4 MB costs (a test checks the event loop keeps running).
- **Limits.** A fallback item is a hint: it can't carry a request to answer, and its text is whatever the agent
  printed. We don't scrape screen contents for prompts. Any program in the session can ring the bell, so a bell
  item may not be the agent's; it ends with the turn, or is dismissed.

### 6.8 Hook flow (sequence)

```txt
Agent (e.g. Claude Code)          notify CLI                   Coordinator              Dashboard
   | Notification(permission_prompt) |                             |                        |
   |---- runs hook, JSON on stdin --->|                             |                        |
   |                                  |-- POST /api/hooks/:id ----->|                        |
   |                                  |   Bearer <hook token>       |-- adapter.parseHook    |
   |                                  |<---------- 204 -------------|-- inbox item: permission
   |<---- exit 0, no output ----------|                             |-- SSE inbox.created + attention.changed ->|
   |                                  |                             |                        |-- inbox row ◆
   |  (user answers in the terminal; next hook UserPromptSubmit/Stop moves state on)          |
```

If the coordinator is down, `notify` gets a connection refusal in a few milliseconds and exits 0; the agent is
unaffected and the state is corrected on the next hook after the coordinator is back.

### 6.9 Blocking decision-hook seam

Reserved, not built in v0.1. Phone approvals (v0.2), one-click approvals from the inbox, connector write actions
and Decide need the agent to **wait** for an answer from Hangar. This is a different contract from `notify`, so it
is a separate entry point:

```txt
agent-hangar decide <agent>:<event>     # reserved; exits 0 with no output in v0.1 (= "no decision, ask in the terminal")
```

- Used only where an agent offers a *blocking* hook that can return a decision. Claude Code's `PreToolUse` /
  permission-request hooks can return allow/deny; Codex, OpenCode and pi are checked per pinned version. Agents
  without one keep deciding in the terminal.
- Creates a `permission` inbox item with the agent's request ID, then waits up to a **timeout** (default 60 s,
  never more than the agent's own hook timeout minus a margin) for a resolution. On timeout, coordinator down, or
  any error it returns **"no decision"**, which makes the agent fall back to its normal terminal prompt. It never
  returns "allow" by default.
- Only `principal`s with the `approve` scope can resolve it. Tiers `touches-remote`, `destructive` and
  `unknown` are **never one-click and never "always allow", on every device**, desktop included: they open the
  detail view and need an explicit confirm (plus the R5 step-up on remote devices).
- **Spoof resistance**: each waiting `decide` call creates exactly one item and holds the only handle to it. A
  second item with the same `agentRequestId` in the same session is refused. A decision is delivered only to the
  call that created the item, over that call's own connection, never by ID lookup from another caller. The item
  expires with the call.
- The terminal stays authoritative: if the user answers in the terminal first, the item is resolved `via:
  'terminal'` and a late Hangar decision is discarded.

### 6.10 Risk classifier

`classifyRisk(request) → RiskTier` in `src/protocol/risk.ts` (pure, no I/O, shared with the SPA), reserved for
step 2 and used in v0.1 only to label inbox items.

| Tier | Examples |
|---|---|
| `read-only` | the read tools; a shell command only in the plain form below (`ls`, `cat`, `grep`, …; never git) |
| `writes-local` | a file tool (Write, Edit, …) whose target resolves inside the session's folder; never a shell command |
| `touches-remote` | `git push`, `kubectl`, `terraform apply`, network writes, connector writes |
| `destructive` | `rm -rf`, `git reset --hard`, force-push, deleting branches or worktrees |
| `unknown` | anything not matched |

It **fails closed**: `unknown` is ranked as the highest tier everywhere a tier gates an action, and a parse
failure yields `unknown`. In particular `unknown` covers:

- any environment prefix except `CI`, `NODE_ENV`, `FORCE_COLOR`, `NO_COLOR`, `TZ`, `LANG` and `LC_ALL` with plain
  values (`GIT_PAGER=…`, `LD_PRELOAD=…` and `PATH=…` change what runs);
- a write whose target isn't a relative path without `..`, `~`, `$` or globs, counting option values that carry
  a path (`-t <dir>`, `-t<dir>`, `--target-directory=<dir>`, any `--opt=value`);
- `git -C`, `--git-dir` or `--work-tree` pointing outside the cwd (another repository's config can run
  programs), and `git worktree add` outside it;
- `rsync` to a local destination outside the cwd (a remote destination is `touches-remote`, `--delete`
  `destructive`).

**Shell commands are never `writes-local`** (step 8d security review). The shell can't be parsed well enough to
prove where a command writes: symlinks (dangling ones too), characters the shell doesn't split on (NBSP), option
bundles (`-vtdir`) and more each broke an earlier attempt. So a command is `destructive` or `touches-remote`
when it matches those rules, `read-only` only in a plain form, and `unknown` otherwise, with the "Why:" line
"Runs a shell command; Hangar can't tell what it touches." The plain form: printable ASCII split on spaces; one
of `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `pwd`; options with no value attached; operands that are
relative paths with no `..` segment; no redirection, pipe, chain, quote or other shell syntax. No git command is
`read-only`: even `git status` and `git diff` run programs a repository's config names (`core.fsmonitor`,
`diff.external`). `npm i -g`, `pip install --user` and other writes are `unknown` with it. Partial information
only ever raises a rating: OpenCode's bash pattern leaves out a `cd` before the command, so from it only
`destructive` and `touches-remote` are taken, and the preview says it is as the agent reported it.

A file tool's target is resolved by the coordinator one component at a time (`src/coordinator/tool-calls.ts`),
with `lstat` and `readlink` only, never `realpath` (which follows a link before it is checked). A symlink whose
target is absolute or remote-looking, or that leads out of the folder, puts the path outside it (`unknown`); a
missing link target counts as the target; `..` applies after the links before it (`link/../z` follows `link`).
The session's folder itself is taken as given. The walk is asynchronous and bounded (see 6.3). A file tool's
path with a `..` component is `unknown` before any lookup (a link's target may have one: after a missing
component the walk climbs back and looks things up again). A write under `.git/` (at any depth) or to an agent's
own folder or config file at the top (`.claude/`, `.codex/`, `.opencode/`, `.pi/`, `opencode.json`,
`opencode.jsonc`, `.mcp.json`) is `unknown` with "it changes tool
configuration": it can make later commands run programs. So is a file with another hard link, and on Windows
any 8.3 short name or `:` stream; names are compared case-folded, with Windows' trailing dots and spaces dropped.
- anything that runs scripts or a configured program: `npm install`/`run`/`test` and the like, `make`, linters
  and formatters with JS configs, `git -c`, `git --config-env`, `git rebase -x`, `git bisect run`, `git grep -O`,
  `--output`, `--ext-diff`, `fd -x` and `rg --pre`.

Remote CLIs are `destructive` when any argument is a destructive verb (`delete`, `rb`, `uninstall`,
`terminate-…`, `-X DELETE`). Hooks and config already in a repository can still run programs the classifier
can't see, which is one more reason it never approves anything. Claude Code's `Notification` hook and Codex's OSC 9 carry only display text, so items
from them are always `unknown` until a structured hook (6.9) supplies the tool name and arguments. The classifier
only ever makes approval *harder*; it never auto-approves.

### 6.11 Conversation references are untrusted

The conversation reference (Claude `session_id`, Codex thread ID, OpenCode session ID, pi session file) arrives
in hook payloads. The hook token is in the agent's environment, so **the agent, or a prompt injection steering
it, can call `notify` itself** with any payload. A reference therefore must never be able to change what a
resume runs:

- **Strict validation per adapter**: Claude Code and Codex IDs must be UUIDs; OpenCode IDs must match its ID
  charset (`^ses_[A-Za-z0-9]{1,64}$` or as pinned); pi session files must be a canonical path inside pi's
  sessions directory, with no `..` and no symlink out of it. No reference may start with `-`. Anything else is
  dropped and logged (without the value).
- **Argument form that can't become a flag**: `--resume=<id>` where the agent's parser supports the `=` form,
  otherwise `--` before the positional ID. Adapter tests check the exact argv.
- **Validated again at resume time**, not only on receipt, because the persisted file could have been edited.
- **Windows `cmd.exe` fallback**, which includes any `.cmd`/`.bat` target spawned directly ([10](#10-platform-notes)): `cmd.exe` re-parses `%…%`, `"`, `!` (delayed
  expansion) and `^`, and batch files re-read `%*` (BatBadBut). Instead of escaping, the fallback **refuses** any
  argument that contains `%`, `"`, `!`, `^`, `&`, `|`, `<`, `>`, a newline or a NUL, and reports the session as
  not launchable that way (the user can install a native `.exe` or a standard npm shim).

**Accepted risk (forged attention)**: the same access lets an agent fake attention events, e.g. mark itself
"Ready for review" or raise a permission item. That contradicts the "never from the model" goal in [1](#1-scope)
only for an agent that deliberately abuses its own environment. Here is what we accept, and its limits:

- Hooks are deterministic for a cooperating agent: they come from the agent program's code, not from a tool call
  the model may forget. They are not a security boundary against the agent itself.
- *Through the hook token*, a forged event can change only that session's attention display and inbox items,
  and a conversation reference that passes the validation above. The hook route can't launch, stop or resume
  anything, resolve an item or reach another session (the token is per session).
- **Approval is a UX guard, not a security boundary against the agent.** The agent runs as the user. It can read
  `tokens/control` and `tokens/host`, run `agent-hangar open`, or simply run the commands it wants approval for.
  Hangar's approvals protect against mistakes, mis-taps and other people (other local users, websites, remote
  attackers), not against a malicious agent process. The agent's own permission system, worktrees and OS
  accounts are the boundary against that, and we say so in the UI and docs.
- Items show their source (`confidence`), and permission items created only by `notify` never enable
  one-click approval. Approval needs the structured blocking hook (6.9), whose request the agent program makes.

### 6.12 Spend as reported by the agent

maintainer decision 2026-12-31: the spend cap stays in v0.1. Hangar enforces it only from the spend the agent
itself reports. The figure is always labelled "as reported by <agent>", Hangar never estimates, and the launcher
says the cap can overshoot by up to one turn. Each adapter declares its source (`spend` in `AgentAdapter`), and an
agent with none gets a disabled field with the reason. Sources verified at the pinned versions:

| Agent | Source | When it arrives |
|---|---|---|
| Claude Code 2.1.358 | **An estimate, display only.** No hook payload carries cost. The status line's input has `cost.total_cost_usd`, Claude Code's own estimate at list price, which starts again at `/clear`; Hangar's status line wrapper passes it on ([6.13](#613-account-usage)). Never capped. | whenever the status line updates |
| Codex 0.180.0 | **None.** `notify` carries no tokens and no cost (`legacy_notify.rs:16-30`). Token counts are only in Codex's rollout files, not read in v0.1; dollars only in the server-side account usage. | — |
| OpenCode 1.19.6 | Each assistant message's `cost` | at `session.idle` (end of turn) |
| pi 0.73.1 | Each assistant message's `usage.cost.total` | at `agent_end` (end of turn) |

The hook reports this run's spend, cumulative, in dollars. The coordinator keeps it on the session record in
integer micro-dollars (`spend.microUsd` over every run, `earlierRunsMicroUsd` for the runs before a resume, because
an agent reports each run from zero), so sums and the step-8 cap comparison don't drift.
A run's spend never goes down: both sources are cumulative within a run, so a lower report (out of order, or
forged) is ignored, as are negative, non-finite and implausible (over $1,000,000) values. The cap is a
convenience against runaway sessions, not a security control: an agent or project can misreport it.

**Shown** on the session's header (`spend` in the session view, `src/protocol/spend.ts`), always with the agent's
name: "$1.25 as reported by pi". Each adapter says what its figure is (`spend.figure`): `reported` (OpenCode, pi);
`estimate` for Claude Code, shown only, never capped (maintainer decision 2027-01-01), as "$0.42: estimate by
Claude Code, since the last /clear", or, for a session on Bedrock, Vertex AI, Foundry or a router, "$0.42: estimate
by Claude Code at list price; may differ from your cloud bill". Because it goes down at `/clear`, the session shows
the latest figure, not a running maximum, and a new run starts without one. `none` for Codex, which is never shown
in dollars: a figure in a Codex hook is dropped, and its token counts are never turned into dollars.

**The cap** (`spendCapUsd` at launch, $0.01 to $10,000, kept to the cent): only for an agent whose adapter says
`spend.cap` (OpenCode and pi). For Claude Code and Codex the launcher's field is disabled and gives the adapter's
reason, and the API refuses one (`launch_refused`). The launcher says it "may overshoot by one turn" and is "a
convenience, not a security control". Checked when spend arrives, at the end of a turn: once the spend counted
against the cap reaches it, the coordinator stops the session (resumable, like a Stop). Once the exit is
confirmed, the turn's review item is replaced by one saying "Stopped at its spend cap: $2.75 of $2.50, as reported
by pi", whose text (that it may have gone over by up to one turn) is labelled "Hangar:", not as the agent's
(`fromHangar` on the item; an adapter's signal never carries it). The state card and the terminal's strip say
"Stopped at its spend cap ($2.75 of $2.50)". If the stop fails or the agent doesn't exit within 15 s, an error
item says "Couldn't stop it at its spend cap (…): <reason>", nothing says it stopped, and the cap is checked again
at the next report.

**After a stop at the cap it stays capped** (maintainer decision 2027-01-01). The cap counts spend since its
basis (`spendCap.basisMicroUsd`), 0 at launch, and **a Resume never moves the basis**. So a session at its cap
resumes only once the cap is above the spend counted against it: the state card says "Stopped at its spend cap
($2.75 of $2.50)" and offers **Raise the spend cap to**, and Resume stays disabled, with that reason, until the
value is above the use. `POST /api/sessions/:id/resume` takes `{spendCapUsd}` for the raise and refuses a Resume at
the cap without one, or with one not above the use (`not_resumable`: "… raise the cap above $2.75 to resume").
**Restart fresh** is a new run with a fresh basis: the basis becomes the spend so far, so the cap counts from $0
again, and its button says so ("Restart fresh (the cap counts from $0)"). `POST /api/sessions/:id/restart` takes
`{}` only: any field (a `spendCapUsd` included) is refused with 400, not ignored, so the cap is set at launch and
raised only on Resume. A stop and resume of the person's own
never refills. Tested in `test/coordinator/sessions.test.ts` ("the spend cap"): $1 cap, stopped at $1.02; Resume is
refused, also with $1.02; raised to $1.50 it resumes with $1.02 used; a stop and resume of the person's own keeps
$1.32 used; $0.20 more reaches $1.50; Restart fresh counts from $0 with $1.52 in total.

### 6.13 Account usage

maintainer decisions 2027-01-01. The sidebar's **Account usage** section (under the groups, collapsible; in the
stacked phone layout it starts collapsed to one line) has one card per agent sign-in: the agent kind and its config
folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or the default). A card shows each plan window the agent reported, with
its percentage, its reset time and "updated N min ago" (Codex: "as of <time>"), or why there is none. Past the
warning threshold a window says **near limit** in words; the bar is only a second cue, with no amber and never
colour alone. Hard rules: Hangar never reads an agent's credentials, never calls a provider or an undocumented
endpoint, stores no provider credentials, and shows a plan only if the agent reports it.

| Sign-in | Source | The card without data |
|---|---|---|
| Claude Code (Pro, Max, Ultra) | the status line's `rate_limits.five_hour` and `.seven_day` (below) | "No data yet: it arrives once a session of this account has had an answer." |
| Claude Code on Bedrock, Vertex AI or Foundry | none: from the launch environment (`CLAUDE_CODE_USE_BEDROCK=1`, `_VERTEX`, `_FOUNDRY`), never from credential files | "Bedrock: no plan window, see your AWS console" (Google Cloud console, Azure portal) |
| Claude Code via a router (`ANTHROPIC_BASE_URL` other than `https://api.anthropic.com`, which is direct, with or without `/` or `/v1`) | only a gateway's `rate_limits.spend_limit`, labelled "Spend limit set by your gateway" | Titled "Claude Code · Via router: <host>", noting "Via router <host>: usage and limits are in your router." Only the host is kept, never the URL's path, query or credentials |
| Codex with a ChatGPT plan | its session log, opt-in (below) | "Not reported by Codex", with the switch |
| Codex with an API key | a `token_count` without `rate_limits` | "No plan window (API key)" |
| OpenCode, pi | none (their cost still feeds the spend cap, [6.12](#612-spend-as-reported-by-the-agent)) | "Not reported by OpenCode." / "Not reported by pi." |

**Claude Code's status line** (`src/agents/claude-statusline.ts`). Claude keeps one `statusLine`, so the
per-session `--settings` file sets Hangar's wrapper there, run from the same installed copy as `notify` (it
imports only `notify` and `src/protocol`, with the same ESLint fast-start rule). Per update the wrapper:

1. **Passes through** the person's own status line: the `statusLine` of their *user* settings only
   (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`, read bounded and read-only; never a
   project's or local settings file, so no command a repository ships runs). It gets the same stdin; its output
   goes to ours unchanged and its exit code is kept. Its `padding`, `refreshInterval` and `hideVimModeIndicator`
   are copied into ours. Claude Code runs a status line command through a shell, so the wrapper does too (POSIX
   `sh -c`; on Windows Git Bash, else PowerShell): the one documented exception to argument arrays
   ([4.2](#42-launch)), for the person's own string only, with Hangar's variables (the hook token)
   removed from its environment. It gets Claude Code's whole input up to 8 MiB (the 64 KiB hook limit is only
   for what Hangar sends); an input over 8 MiB is cut there, and such an update is not reported. Its output is cut
   at 64 KiB. It runs in its own process group (POSIX; on Windows
   `taskkill /T /F` ends its tree), so at the 10 s deadline, at the output cap and when Claude Code cancels the
   update (SIGTERM or SIGINT to the wrapper) everything it started ends, not just the shell (`sleep 300 | cat`
   included); on a cancel the wrapper then exits without reporting.
2. **Reports** only `rate_limits` and `cost.total_cost_usd`, nothing else of the input, as a `claude:statusline`
   hook with the session's existing hook token and the same challenge first ([5.5](#55-hook-ingress)); no new
   endpoint. Only when they changed or 2 min have passed (so "updated N min ago" stays true), within 500 ms;
   any failure is silent. The coordinator validates and clamps again (`parseClaudeStatusline`,
   `src/protocol/usage.ts`): percentages 0 to 1000 (a spend limit can pass 100), resets as integer epoch seconds
   no further than 40 days ahead, and a window whose reset has passed is dropped.

`rate_limits` arrives only for Pro, Max and Ultra, or behind a gateway with a spend limit, and only after the
first answer (code.claude.com/docs/en/statusline). `cost.total_cost_usd` is shown as an estimate
([6.12](#612-spend-as-reported-by-the-agent)).

**Codex plan limits** (`readCodexUsage`, `src/agents/codex.ts`): off by default, behind the panel's switch "Read
Codex plan limits from its local session log (unofficial)", whose note says the file also holds the conversation.
When it's on, after each Codex hook naming the thread, the coordinator finds that thread's newest session log
(`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`, the last 31 days, not the compressed cold ones) and
reads its last 256 KiB only. The file is opened with `O_NOFOLLOW | O_NONBLOCK` and read only if the open file is
a regular file with the device and inode the search found, so a symlink or FIFO swapped in meanwhile reads nothing
and never blocks the coordinator. Codex's version comes from its npm `package.json`, else its `--version` run
with the launch environment, off the event loop in its own process group (its tree on Windows), ended with
everything it started at 2 s or 4 KiB of output (`runBounded`, `src/platform/process.ts`); it is kept on the
session once the probe answers. Of those lines it looks only at `token_count` events; every other line is dropped at
once, and of the newest `rate_limits` only `primary`/`secondary` (`used_percent`, `window_minutes`, `resets_at`) and
`plan_type` are kept. Nothing from the file is logged, stored or forwarded (a test with a marker in every other
line proves it). The format is defined only in Codex's source, so the reader is gated on the tested versions
(0.180.x); for any other or an unknown version the card says Hangar doesn't read it. Off, or any doubt: "Not
reported by Codex". Codex token counts are never turned into dollars. The upstream request for a documented
source is drafted in [docs/upstream/codex-rate-limits.md](upstream/codex-rate-limits.md), not sent.

**The warning** (no pause): when a reported window reaches the threshold (default 90%, 50 to 100 in the panel),
the session that reported it gets one inbox item per window and period, in **Ready for review**: "Claude
Code: 5-hour limit at 92%", with the text "A warning only: Hangar doesn't pause or stop anything." It is Hangar's
notice (`fromHangar`, `notice` on the item; an adapter's signal of that type is dropped): a finished turn doesn't
replace it and a prompt doesn't accept it; Done or selecting the session does. The windows: Claude `five_hour`,
`seven_day`; Codex `primary`, `secondary` when enabled; a gateway's `spend_limit`. Off for cloud accounts, and for
a router except its spend limit. A period is recognised by its reset time even when that drifts from report to
report: a window warns again only once its reset has moved on by half a window or more, or after a report below
the threshold; a report with no reset time changes nothing. Once the clock has passed the stored reset (the old
window truly ended, and at least 10 min after the last warning), the window starts over and a report past the
threshold warns again at once: one item per window per reset. A reset that passes within those 10 min keeps the
new period's warning pending: the first report past the threshold after them gives it. Before that, whatever the resets say, a window warns
at most once per its own length, at least an hour (`windowsToWarn`; 50 reports with the reset drifting 10 min each, resets
alternating by half a window, or alternating with none, each give one warning).

**Stored** in `state/usage.json` (at most 50 accounts, the warned windows per account, when each was last used,
the two prefs). A sign-in no session has launched with or reported for in 7 days has no card until one does. Rebuilt
from checked parts when read back (`sanitizeUsageFile`). `GET /api/usage` gives the cards and prefs (also in
`/api/state`), `PATCH /api/usage/prefs` takes `{codexPlanLimits?, warnPercent?, providers?}`, and SSE `usage.updated` says
they changed.

**Later**, each needing a maintainer decision: an AWS usage view; router adapters through documented APIs with a
key in the keychain; pi's `after_provider_response` rate-limit headers for API keys; the Console's organisation
usage (an Admin API key in the keychain).

**Usage-provider extensions** (`usage-provider/1`, step 9b, [14](#14-delivery-plan)). A pack can add a
provider that reports usage Hangar can't read itself, LiteLLM being the reference extension in a separate pack
(hangar-crew's `crew-usage-litellm`).

- **Declaration** (`src/protocol/usage-provider.ts`): the pack's `bundle.json` lists them under
  `hangar.usageProviders`, at most 4, each `{id, label, command, intervalSeconds?}`: `id` lowercase letters, digits
  and `-`; `command` a script under the pack's `usage/` folder (`.mjs`, `.cjs` or `.js`) and at most 8 plain
  arguments; `intervalSeconds` 60 to 3600 (default 60); `env`, at most 8 variable names (`[A-Z][A-Z0-9_]{0,63}`)
  it reads from the person's environment, never one given to every provider already (`PATH`, `HOME`, …) nor one
  that changes what a program loads or trusts (`deniedEnvName`: `NODE_*`, `NPM_*`, `LD_*`, `DYLD_*`,
  `AGENT_HANGAR_*`, `GIT_*`, `SSH_*`, `OPENSSL_*`, `SSL_CERT_*`, `PYTHON*`, `PERL*`, `RUBY*`, `BASH_ENV`, `ENV`,
  `GCONV_PATH`, `*_PRELOAD`; checked again when the environment is built). Its id and label may not read like
  one of Hangar's own cards (claude, claude code, codex, opencode, pi, agent hangar, hangar, compared on letters
  and digits after NFKC and stripping, so fullwidth letters and hidden characters don't get past it; letters from
  another script that only look Latin, such as a Cyrillic с, do, a known limit with the card's "third-party" line
  as the backstop, [9](#9-packs-hangar-crew)). Nothing else is accepted (no env values, no shell, no binary),
  and a provider is named `<pack>/<id>`. It is code, so the pack policy ([9](#9-packs-hangar-crew)) treats the
  script as an executable: allowed where a pack's code is, listed in the launcher's "Runs as code", and any other
  file under `usage/` refuses the pack.
- **The run** (`src/coordinator/usage-providers.ts`): Hangar's own Node runs the script from the pack's checked
  copy, after hashing that copy again (a copy changed since it was loaded doesn't run, and the row says so), with
  the declared arguments, the copy as cwd, an **allowlist** of the person's environment (`PROVIDER_BASE_ENV`: `PATH`, `HOME`, `USERPROFILE`,
  `APPDATA`, `LOCALAPPDATA`, `SystemRoot`, `TEMP`/`TMP`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`, `LANG`, `LC_*`, `TZ`, the proxy variables in either case and `NODE_EXTRA_CA_CERTS`;
  plus at most 8 names the provider declares in `env`, never `AGENT_HANGAR_*`), so the person's other secrets (cloud
  keys, tokens) never reach it and the row lists what it asked for (on Windows, Node's process layer also adds the
  system's own folder and user names, such as `WINDIR` and `USERNAME`, which hold no secret); the line
  `usage-provider/1` on stdin and nothing else, in its own process group (its tree on Windows). At most one run
  of a provider at a time, on its interval; ended with everything it started at 10 s or past 64 KiB of output,
  and Hangar's ends of its pipes closed then, so a grandchild that left the group can't keep a descriptor open.
- **The answer**, one JSON object on stdout: `{protocol: "usage-provider/1", accounts: [{id, label, windows?:
  [{key, label?, usedPercent, resetsAt?, windowMinutes?}], spend?: {usd, budgetUsd?, resetsAt?}, limits?: {rpm?,
  tpm?}}], note?}`, or `{protocol, error}`. Up to 10 accounts and 6 windows each; percentages clamped to 0 to
  1000, times in epoch seconds and only up to 40 days ahead, text NFKC-normalized and stripped of control
  characters, zero-width and format characters, bidirectional marks and overrides, variation selectors and tag
  characters, and cut, and the dashboard renders all of it as text. A
  budget becomes a **Budget** window (spend over budget), so the warning reads it like any other window. What
  doesn't fit is dropped; an answer that isn't `usage-provider/1` is dropped whole, and its reason shown on the
  provider's row.
- **Where it goes**: a card per account in Account usage, titled `<label>: <account>` and labelled "Reported by
  <pack>, third-party". The warning threshold applies, once per window and period as for the agents' windows
  (kept across turning the provider off and on, so a toggle doesn't warn again);
  an extension's usage belongs to no session, so its warning goes to the inbox of the **most recently started
  running session**, and with none running the card alone shows "near limit" (the coordinator's log says so).
  It never feeds the per-session spend cap (display and warning only). Enabling goes through `PATCH
  /api/usage/prefs`, which needs the credential and the dashboard's own Origin like every state change.

- **Delivery mode: Hangar runs the extension's command on an interval** (argv array, no shell; at most every
  60 s, a 10 s timeout, output capped at 64 KiB, nothing on stdin but a version line), rather than the extension
  pushing to a local endpoint. Chosen because it adds no listener: nothing new to authenticate on the loopback
  port, no token for another local program to steal or replay, and Hangar alone sets the rate, the size and when
  it stops. The cost is a process per poll, which is small at that interval. The extension keeps its own
  credentials (its config or the OS keychain); Hangar never sees them.
- **Tokens and revocation**: in this mode the extension never calls Hangar, so a token would authenticate
  nothing. Each enabled extension has its own enablement, revoked by turning it off: Hangar stops running it at
  once and forgets its cards. If push is ever added, each extension gets its own revocable token, stored as a
  hash like the hook tokens (and this section changes with a maintainer decision).
- **Never auto-installed or enabled**: a pack's provider is listed (the packs load when the coordinator starts),
  and runs only after the person turns it on (`prefs.providers` in `usage.json`). Turning it on consents to its
  pack at that version and from that source (`providerGrants`). After every pack load the choices are checked
  again, with the prefs as they are then: one whose pack is gone or no longer declares it is dropped, not kept
  for a pack that appears later; one whose pack's version or source changed is turned off and listed as
  "updated, turn on again"; one whose pack is there but can't be used (refused, or a failed fetch) stays on,
  listed with why, and never runs.
- **Untrusted output**: validated against the `usage-provider/1` shape, clamped as above, size-capped, and
  rate-limited; a malformed or oversized answer is dropped and said on the card.
- **Cards** are labelled "reported by <extension>, third-party"; the warning applies; the spend cap does not by
  default.
- **LiteLLM** (the reference): `GET /key/info` on the proxy the person configures, with a key they put in the
  keychain. Its docs distinguish the master key (full admin: not to be used here) from a virtual key with
  read-only routes (`read_only` or `get_spend_routes` permissions), which is what the extension asks for. Fields:
  `spend`, `max_budget`, `budget_reset_at`, and `rpm_limit`/`tpm_limit`.

### 6.14 Keyboard and accessibility

Attention is only useful if it reaches people who don't use a mouse or a screen, so the dashboard's keys and
its announcements follow one set of rules (step 8e). Every shortcut is listed in one place, `web/src/shortcuts.ts`:
the help dialog (**?**), the command palette and try-it show that list, and a test checks try-it names every one.

**The key rule.** While the terminal has focus, every key goes to the agent, except **F6** (leave the terminal for
the session's buttons) and **Shift+F6** (leave it for the session's row). Readline, shells and the agents use
Ctrl+N, Ctrl+K, Ctrl+P, Ctrl+R and the rest, and Tab and Esc, so no Hangar shortcut takes one there; F6 is
the escape because terminals and the agents don't use it. Outside the terminal the global shortcuts work
unless focus is in a text field (the field gets the key; only F6 still moves on) or a dialog is open (it keeps
its keys):

| Keys | Action |
|---|---|
| Ctrl+K (⌘K) | Command palette |
| Alt+N, and Ctrl+N where the browser passes it on | New session |
| Alt+Z | Focus mode: hide or show the sidebar and the inbox |
| ? | The keyboard shortcuts |
| F6 / Shift+F6 | Next or previous pane: the sessions, the terminal, the inbox |

Browsers keep Ctrl+N, Ctrl+T and Ctrl+W for themselves in a normal tab (Chrome never passes them to a page), so
New session is **Alt+N**; Ctrl+N works as well where the browser does pass it on (an installed app window,
some other browsers), and the palette's New session always works. The Alt shortcuts are matched by key
position (`KeyboardEvent.code`), since on a Mac Alt+N types a character. Ctrl+Alt combinations are never taken
(AltGr is Ctrl+Alt on Windows), nor any key that is part of an IME composition (`isComposing`, key code 229, or the key `Process`; one check),
in the global shortcuts, the palette and the inbox. The inbox keys (`]`, `[`, `d`, `Esc`, [6.1](#61-model)) and the sidebar's
Alt+↑/↓ act only with focus there.

**A held key acts only where it went down** (`web/src/key-guard.ts`, one listener on the window, in the capture
phase, before React, xterm.js and the browser's default actions). When a press runs something that moves focus
(a palette entry, a shortcut, a button opening a confirmation), the key's auto-repeats would otherwise land on
the new focus: a held Enter would answer the agent's prompt in the terminal, or press Stop or Remove. So a
repeat counts only on the element where the key went down; anywhere else that key is dropped until its keyup,
the keyup too (Space presses a button on keyup). A repeat of a key the page never saw go down is dropped. Keys
that only move focus (Tab, the arrows, Home, End, Page Up/Down) may follow it, except into the terminal. A key
held in the terminal repeats for the agent as usual. Outside the terminal, Enter and Space never repeat at all, even
where they went down: no Hangar control needs a held Enter, and each repeat would press the same button again
(Space still repeats in a text field, where it types). Every confirmation opens with its safe choice focused
(Keep, Keep it, Cancel), so Enter there never removes; removing takes a press on Remove itself, and Esc there puts
focus back on Close & remove.

**One request per button at a time** (`web/src/pending.ts`). A button that sends a request (Start session,
Resume, Restart fresh, Stop, Remove, and the inbox's Dismiss, Reviewed and Snooze) does nothing while its request
is on its way: a second press, a double click or Enter pressed again waits for the first to settle. Without it a
launch slower than the key-repeat delay started a session, a real agent, per repeat. Start says "Starting…".
These buttons are `aria-disabled` rather than `disabled` while they wait, so focus stays on them (a disabled
button drops focus to the page); Resume and Restart fresh were already `disabled` while busy, and stay so.

**The palette** (Ctrl+K) finds a session by name, group, folder or agent and opens it. **Tab** lists the
selected session's actions, and **`>`** lists the commands, each with its shortcut. An action that ends or
removes a session never runs from the palette: Stop takes you to the session's Stop button, and Close & remove
opens the same confirmation as the button. Names and groups come from sessions, so the palette renders them as
text, as everywhere else.

**Focus mode** (Alt+Z, or the palette) hides the sidebar and the inbox, leaving the terminal; a bar says so,
with "N need you" while something waits, and a button that brings them back. It is a view setting of the tab,
not saved.

**Accessibility.** Every control has a name and a role; focus is always visible (`:focus-visible`); dialogs (the
launcher, the palette, the shortcuts, the full log) are modal, Esc closes them and focus goes back where it
was. Status is never shown by colour alone (a shape and a word, [6.1](#61-model)). A polite live region says
only Hangar's own words (`web/src/announce.ts`): the name of a session that has just started needing you, or
has a turn ready for review, as the person named it (cleaned, at most 40 characters), and the current "N need
you" total as the pill counts it. It never reads an item's title, command or Why, which come from the agent. It
speaks at most every 4 seconds, with the latest summary rather than one message per event, and says nothing
on page load. With `prefers-reduced-motion`, transitions and animations are off and the terminal cursor doesn't
blink. test:ui runs axe-core (a dev dependency only, never shipped: it is MPL-2.0, outside L12's list for what
the package ships) on the dashboard, the launcher, the palette, the shortcuts and focus mode, with no serious
or critical finding allowed, and walks the dashboard by keyboard alone.

**`Intl.Segmenter` is required.** Names are cut and monograms taken at grapheme boundaries (a family emoji, a
flag or a letter with its accents is never split), with `Intl.Segmenter` in the page (`web/src/group-labels.ts`)
and in `cleanDisplayName` (`src/protocol/groups.ts`, also used by the coordinator). It is in Chrome and Edge
from 87, Safari from 14.1 and Firefox from 125, and in Node 24; there is no fallback, so an older browser can't
show the dashboard.

## 7. Reconnect and resync

The rule: **never replay human keystrokes**. Output can be replayed; input cannot.

- **Terminal WS**: the client tracks the last output `offset` it rendered. On disconnect it shows a
  "Reconnecting…" overlay and makes input read-only locally (keystrokes typed while disconnected are dropped
  with a visible note, not queued). It reconnects with exponential backoff (250 ms doubling to 10 s, with
  jitter), putting its offset in the upgrade URL ([5.4](#54-terminal-websocket-apisessionsidterminaloffsetn)). The
  server replays from the ring buffer (`replay-start` … `replay-end`) and continues live. If the offset is gone,
  it sends `gap`; the client resets the terminal and replays what the buffer holds.
- **Replay boundaries (decided by [the replay spike](spikes/replay.md): safe boundary + forced repaint)**: replay
  from an arbitrary offset can start in the middle of an escape sequence or UTF-8 character, and the bytes before
  it may have switched to the alternate screen or set modes the replay never shows. The spike compared a
  terminal-state snapshot in the coordinator (`@xterm/headless`) with checkpoints in the host and a repaint, on
  vim, less, top, tmux and an Ink-like inline program: the repaint restores the screen in every case, the
  snapshot misses some modes, costs about a megabyte per session and is lost on a coordinator restart. So:
  - the host runs each session's output through a small state machine (`src/host/vt.ts`) that keeps a checkpoint
    every 4 KiB at a byte outside any sequence or character, with the modes in force there (alternate screen,
    application cursor keys, bracketed paste, mouse and focus reporting, cursor visibility);
  - a viewer whose offset is still in the ring gets exactly the bytes after it (its terminal already has the
    state); one that needs evicted bytes gets `gap` with the checkpoint's modes as `preamble`, resets its
    terminal, applies them, gets the replay from the checkpoint, and the coordinator then resizes the PTY by one
    column and back, which programs answer with a full redraw. The ring's size is `ringBufferBytes` in
    `config/settings.json` (64 KiB to 64 MiB, default 2 MiB), read when the host starts.
- **SSE**: `Last-Event-ID` resume or `reset` → refetch `/api/state` (see [5.3](#53-sse-apievents)).
- **Coordinator restart**: the SPA sees both streams drop, polls `/api/health`, re-authenticates with its
  credential (still in the open tab's memory), refetches state, and reattaches terminals with their offsets. Host offsets are per host target, so
  they survive a coordinator restart.
- **Host restart** (crash or upgrade): processes die with it (the PTY master closes). Metadata remains;
  sessions show as exited and resumable where a conversation reference exists.
- **Last output**: when a session ends, before the coordinator lets the host forget it, it asks the host for the
  last 64 KiB (`tail`, starting at a checkpoint, with the modes as a preamble) and writes
  `sessions/<id>/last-output.json`. A viewer of an ended session gets it read-only (from its offset if it has
  part of it) and then `exit`; the file is size-bounded and validated when read, and ignored if it is from an
  earlier run.

Built in step 6: everything above. The terminal and the event stream share the backoff (`reconnectDelay` in
`web/src/api.ts`); both also retry at once on the browser's `online` event and, for terminals, when the tab
becomes visible. The coordinator restart has a browser test (`test/ui/dashboard.ui.ts`), the gap and the
repaint a coordinator test with a 64 KiB ring.

## 8. Persistence and configuration

### 8.1 Directories

| | Linux | macOS | Windows |
|---|---|---|---|
| State | `$XDG_STATE_HOME/agent-hangar` or `~/.local/state/agent-hangar` | `~/Library/Application Support/agent-hangar` | `%LOCALAPPDATA%\agent-hangar` |
| Runtime | `$XDG_RUNTIME_DIR/agent-hangar` or `<state>/run` | `<state>/run` | `<state>\run` (logs and locks; IPC uses named pipes) |
| Config | `$XDG_CONFIG_HOME/agent-hangar` or `~/.config/agent-hangar` | `<state>` | `%APPDATA%\agent-hangar` |

`AGENT_HANGAR_HOME` overrides all of them (one directory with `state/`, `run/`, `config/`). Tests and
development always set it, so they never touch a user's live coordinator. Unix socket paths are limited to
about 104 bytes, so when the runtime path is too long we fall back to a short directory created with
`fs.mkdtemp` under `os.tmpdir()` (an unpredictable name), and record its path in `<state>/run-dir`. Before every
use, the coordinator and host `lstat` it and require: a directory, not a symlink, owned by our UID, mode `0700`.
If any check fails, they refuse to use it and create a new one; they never use a predictable shared path.

### 8.2 Files

`coordinator.json` (discovery), `sessions.json`, `groups.json`, `settings.json`, `inbox.json` (items and the
lifecycle state per session), `tokens/credentials.json`, `tokens/control` and `tokens/host` (`0600`),
`sessions/<id>/` (hook config files), `logs/`. Each JSON file has a `schemaVersion`. Writes are atomic (write to
`<file>.<pid>.tmp`, `fsync`, rename; on Windows retry the rename on `EPERM`/`EBUSY` for up to 1 s). Readers
sanitise: unknown keys dropped, wrong types replaced by defaults, oversized files (> 5 MiB) refused with a
backup kept as `<file>.corrupt-<time>`. Such a refusal is logged as a `WARNING` and listed in `/api/state`
`warnings` (`{code: 'not_restored', file, reason, backup}`), so the dashboard can say what could not be restored
and where the backup is; the sessions of a refused `sessions.json` that still run show as unknown. `schemaVersion` must be an integer from 1 to the current version; only
the hand-written `config/settings.json` may omit it. Before each write, `inbox.json` is fitted under 4 MiB
(oldest resolved items first; then open details shortened and marked `truncated`; as a last resort open items,
oldest first from the session with the most, never a session's only open permission), so it always loads back.
`sessions.json` is fitted the same way to at most 1000 records and 4 MiB: the oldest ended sessions (exited,
crashed, or lost for good) are forgotten first, with their session directories; a running, starting or
reconnectable session never is. Loading reads every record and applies the same fit, so a session late in a
long file is never dropped. `<state>/coordinator.lock` (pid and process identity, the lock of
[8.4](#84-installed-copies-and-upgrades)) is held for a coordinator's lifetime, so two coordinators never share a state directory; a second
`start` waits up to 3 s for it, then reports the running coordinator, or the holder if it never answers.
Dropping an open item is logged and sent as a `warning` event. A file with a newer `schemaVersion` than this build knows is refused the
same way, never downgraded. A session read back as `running` becomes `lost` until the host confirms it, and a
persisted `running` lifecycle state becomes `unknown`. The sanitisers are in `src/protocol/storage.ts`.

`usage.json` keeps the usage prefs (which usage providers are turned on, as `<pack>/<id>`) and the warned windows,
never an extension's answer or anything of its credentials: a provider's key stays where the extension keeps it
(the OS keychain, or the person's own environment), and its cards are rebuilt from its next answer. Usage-provider
data is shown and warns; it never feeds the per-session spend cap, which reads only the spend the agent reports
([6.12](#612-spend-as-reported-by-the-agent), [6.13](#613-account-usage)).

### 8.3 Settings layers

Defaults → user config (`config/settings.json`) → project config (none in v0.1) → CLI flags. Security-relevant
settings (bind address, auth) are user-config or flag only; `PATCH /api/settings` accepts only the terminal
read-only switch and refuses any other key. Auth is not a setting. In v0.1 the bind host is `127.0.0.1` or `::1`;
any other value is dropped (remote access is v0.2).

| Setting | Default |
|---|---|
| Bind | `127.0.0.1`, port 4317 (fallback to a free port) |
| Auth | On (launch code → dashboard credential in the tab's memory only, no cookies; see [5.6](#56-dashboard-authentication)) |
| Terminal writable | On (read-only switch per session and global) |
| Ring buffer | 2 MiB per session |
| Max sessions | 50 |
| Development packs (`developmentPacks`) | None: the pinned packs. An absolute path to a folder of pack folders loads those instead, labelled not verified ([9](#9-packs-hangar-crew)); user config only |
| Scripts from development packs (`runUnverifiedDevelopmentScripts`) | `false`: a development pack with skill scripts is refused, its card listing the scripts and naming this setting. `true` lets the agent run them as the person's own unverified code, listed on the card ([9](#9-packs-hangar-crew)); user config only |
| Browser, remote, MCP gateway | Off and not available in v0.1 |

### 8.4 Installed copies and upgrades

`npx agent-hangar` runs from npm's cache, which can be cleaned or replaced at any time. Anything a *running*
session depends on is therefore copied out of it on start:

- `<state>/versions/<id>/` holds `notify.js`, `decide.js`, the host entry and its bundled dependencies
  (node-pty's prebuilt binary for this platform included), written once per version, read-only afterwards,
  verified by a content hash recorded next to it. `<id>` is `<package version>-<16 hex of the hash>`, so two
  builds of one version (a development checkout) never share a directory. The hash is SHA-256 over every file's
  path, size, executable bit and bytes (a spawn-helper that lost `+x` doesn't verify); `<id>.json` next to the
  directory records it. A copy is written to a temporary directory, checked against its source, renamed into
  place and made read-only, directories included (0555), so nobody sees a half-written copy; one that no longer
  verifies is replaced, never used (`src/platform/versions.ts`).
- A copy holds `host/`, `platform/` and `protocol/` from `dist` and the PTY module (its `lib/` and the binary
  for this platform and architecture only), never the CLI or the coordinator.
- Hook config files and the host are started from that copy. The Node binary path is recorded too; if it
  disappears (e.g. an nvm switch), the session view should say "hooks broken" and offer Restart (not in v0.1;
  `doctor` checks the Node it runs on, not the one recorded for a running host).
- The host is started as `node <copy>/host/entry.js --state … --runtime … --config … --version-id <id>`, with
  the coordinator's resolved directories (never re-derived in the detached process), a minimal environment
  (`PATH`, home, temp and locale; no tokens), no stdin, and its output appended to `<state>/logs/host-v1.log`
  (`src/host/launch.ts`; the log is 0600 and rotates to `.1` past 10 MiB). It is ready when a handshake with the
  host secret succeeds; an early exit or a timeout is an error naming the log, unless another host won the race
  for the endpoint, which is then used. An endpoint already served by a host that proves the secret is used,
  unless it is draining (it takes no new sessions, so the start is refused until it exits); its `info.versionId`
  tells the caller which copy it runs.
- A version directory is deleted only when all of these hold, so an upgrade never pulls code out from under a
  live session: no session, host or hook config refers to it in `<state>/versions/refs.json`; no live host
  reports it in `info` (`collectUnusedCopies`); and it was neither installed nor last referenced in the past
  24 h. Any doubt deletes nothing: a refs.json entry that doesn't validate, or a missing refs.json while copies
  exist, is damage. Every deletion is logged. Writes to refs.json, installs and collection run under
  `refs.lock`, so concurrent coordinators don't lose references. Removal never follows a symlink.
- The lock (`src/platform/lock.ts`) is a file created exclusively that holds the holder's PID and process
  identity (its start time, from `/proc` on Linux and `ps` on macOS; Windows has none). It is taken over only
  when the holder is gone: the PID is dead, or a live process with that PID has another identity. Never on age,
  so a suspended holder keeps it. Takeovers are serialized by `<lock>.takeover` and remove only the exact file
  judged stale. Waiting is asynchronous, so the coordinator keeps serving terminals while it waits; after 10 s
  the error names the holder.
- Known limits of the lock: removing a stale file is a read followed by an unlink. For the lock itself that is
  safe, since under the takeover guard nobody else can replace it in between; for a stale takeover guard it is
  not quite, so two processes could both take a guard left by a process that crashed while holding it (it is
  held for milliseconds). Accepted. On Windows there is no process identity, so a dead holder's PID reused by an unrelated process
  keeps the lock until that process exits or someone deletes the file; the timeout error names the holder. For
  `coordinator.lock`, held for a coordinator's lifetime, that is likelier: after a crash on Windows, `start` may
  say the state directory is in use by a PID that now belongs to another program, and the file must be deleted.
- The host writes its own log and rotates it to `.1` past 10 MiB while it runs, under `<log>.lock`, so it and a
  starting coordinator never rotate twice.
- On Windows, the host is a process of the user's logon session: logging off ends it and its sessions. (Sleep
  and locking the screen don't.)
- The coordinator itself may run from the npx cache: restarting it is safe ([7](#7-reconnect-and-resync)).

## 9. Packs (Hangar Crew)

Prompts, roles and skills are not part of this repository. They come from **Hangar Crew**
(`myszon01/hangar-crew`) as packs. A pack is an agentic-bundle harness in its own folder
(`packs/<name>/` in hangar-crew): `bundle.json` (name, version, `hangar-pack` keyword, targets), `AGENTS.md`,
`agents/`, `commands/`, `skills/` and `mcp.json`. Packs are published as npm packages or used as local folders.

v0.1 loads hangar-crew's first-party packs: **crew-core** (planner, tester, developer and reviewer roles;
`/plan` and `/build`; the `hangar-plan` skill and its scripts), and the language packs **crew-java**,
**crew-terraform** and **crew-typescript** (a conventions skill and language roles each), and **crew-usage-litellm**
(only a usage provider, [6.13](#613-account-usage)). A language pack declares
`"hangar": { "requires": ["crew-core"] }` in its `bundle.json`, so choosing one brings crew-core with it, applied
first. A requirement that is missing or in a cycle, or a pack that requires one that can't be used, is an error
shown on the pack's card, and the pack can't be chosen (`packOrder` in `src/protocol/packs.ts`).

- **Source**: one of two, never "latest" at runtime. Both implement one interface, `PackSource` in
  `src/packs/sources.ts`: **resolve** (which packs it offers) → **fetch** (the bytes) → **verify** (what they can be
  trusted with) → **read** (the checked files). `NpmPinnedSource` and `DevelopmentFolderSource` are its two
  implementations in v0.1. Trust is what `verify` returns for that source and pin (`verified`, and whether skill
  scripts may be used); the loader and the policy only read it, so a later source (below) adds an implementation,
  not a special case.
  - **npm** (the default): each pack at the exact version pinned in `src/packs/pins.ts`, the one pin table, with
    the tarball's sha512 integrity next to it. A test checks that every first-party pack has an entry. The pinned
    packages are hangar-crew's **source packages**, `@myszon01/crew-core`, `crew-java`, `crew-terraform`,
    `crew-typescript` and `crew-usage-litellm`: the pack folder as it is in hangar-crew, with `files` limited to it, the `hangar-pack`
    keyword and `bundle.json`'s version, published by hangar-crew's tag-driven release next to its rendered
    per-agent packages (hangar-crew PR #21). The
    integrities are filled in at release ([14](#14-delivery-plan), step 10), because the 0.1.0 tarballs don't
    exist yet. Until then a pack shows "isn't released yet" and is never fetched.
  - **Development**: `developmentPacks` in `config/settings.json`, an absolute path to a folder of pack folders
    (a checkout of hangar-crew's `packs/`). It replaces the pins, and every pack from it is labelled
    "development, not verified" in the launcher and the palette. It is read again each time the dashboard asks, so
    edits show without a restart. Its skill scripts are **off by default** (below).
- **Fetch** (npm): `npm pack <package>@<exact version> --ignore-scripts --registry=https://registry.npmjs.org/
  --@<scope>:registry=https://registry.npmjs.org/ --pack-destination <fresh folder>`, an argument array with no
  shell, with the Windows npm shim resolved as for agents ([10](#10-platform-notes)), run **in** that fresh empty
  folder, never in the coordinator's working directory, so a project's `.npmrc` can't point it elsewhere. The
  registry is named for the scope too, because a `@scope:registry` line in a user's `.npmrc` beats a plain
  `--registry`, and registry settings in the environment are dropped, as are the person's other `npm_config_*`
  (Hangar sets its own) and `NODE_*` (`NODE_OPTIONS` could load code into npm), except `NODE_EXTRA_CA_CERTS`,
  which a TLS-intercepting proxy needs. What npm prints is not read (a large pack's
  `--json` listing outgrows any cap): the tarball is the one `.tgz` npm wrote in that folder, so a pack with too many
  files is refused for that, by the reader. No npm lifecycle script runs, and nothing is installed. The tarball's bytes are
  checked against the pinned integrity **before anything in them is read**, then kept in
  `<state>/packs/tarballs/` and checked again at each load.
- **Read** (`src/packs/tarball.ts`, `src/packs/folder.ts`): only plain files and folders under npm's `package/`.
  Links (hard or symbolic, pax `linkpath` included), devices, FIFOs and unknown entry types are refused. So are
  absolute paths, drive letters, `..`, `.`, backslashes, control characters, Windows-reserved names and
  characters, a path twice (also differing only in case), and a file that is also a folder. Caps: 400 files,
  512 KiB a file, 4 MiB unpacked, 2 MiB packed, 200 characters and 8 levels a path (`PACK_LIMITS`). A
  development folder is walked with `lstat`, and a link anywhere in it (or a junction) is refused, a hard link
  (a file with more than one name, which Windows reports for NTFS too) included. Each file is
  then opened with `O_NOFOLLOW` and `O_NONBLOCK` where the system has them (so a FIFO swapped in can't hang the
  load), and the open handle must be the file `lstat` saw (same device and inode, a plain file with one name,
  read through that handle up to the size cap). After the open its real path must still be the one under the
  folder's real path, and each folder on the way the one that was listed, which catches a folder swapped for a link
  between the `lstat` and the open. A folder must be the same before and after it is listed. A swap and a swap
  back between these checks is a **known limit**: development folders are trusted to the same degree as the
  person's own files, since only their own settings can point Hangar at one, and they are labelled not verified. The checked files are written
  **afresh at every load** to `<state>/packs/source/<name>-<hash>/` (folders 0700, files 0600), never reused from
  an earlier load, and agentic-bundle reads them only from there; that copy is hashed again after it is read and
  must match. Rendering works from what was read into memory, so nothing on disk reaches a session after that.
- **Load**: read `bundle.json`, check the pack's name and version against the pin, and list its skills, commands
  and agents with their names and descriptions. List every executable part (skill `scripts/`, any file marked
  executable, any script by extension). Compute a content hash: sha256 over the sorted paths, sizes and bytes.
  `GET /api/packs` returns, for each pack, its name, version, description, requirements, skills, commands and
  agents, executables (shell in a skill's or command's text included, below), content hash, source (npm package and version, or the development folder), `verified`,
  and the error that stops it, if any. The launcher and the palette show all of it as plain text, never HTML.
- **Apply**: the launcher's Packs choice sends `packs` in the launch request. The coordinator resolves the
  requirements and records the packs on the session as **data**, in load order: for each, a `PackChoice` of name,
  version, source (npm package, version and integrity, or the development folder) and content hash
  (`src/protocol/packs.ts`, checked again when the state file is read). The launcher is only the first writer of
  that list; a defaults layer (below) can fill it in the same way. At **every** start of the session (launch,
  Resume, Restart fresh) Hangar renders the packs again, by name, through agentic-bundle's target adapters into
  `<state>/sessions/<id>/packs/`, and records what that run got. The adapters return entries and Hangar writes
  them, so nothing is written into the project or into the person's own agent configuration. Hangar checks every
  entry itself before writing it, whatever the library promises (`writeEntry` in `src/packs/store.ts`): a
  relative path by the same rules as a pack's own files, no `..`, inside the session's pack folder, no link on the
  way (`lstat` of each folder), nothing already at that path (the file is created exclusively), and caps of 1600 entries, 1 MiB an entry and 16 MiB in
  all. A rendered entry the agent would read as configuration or code of its own is refused too
  (`renderedEntryError` in `src/packs/policy.ts`: an `opencode.json` or `plugin/` folder for OpenCode,
  `extensions/` for pi, `hooks/`, `.mcp.json` or a manifest declaring hooks or servers for Claude Code). **A pack
  may restrict tools, never pre-approve them, and every rendered definition is rebuilt from an allowlist**
  (`withoutGrants` in `src/packs/policy.ts`, applied to every rendered skill, command and agent before it is
  written; three rounds of review found gaps in denylists, so there are none here). Each file is parsed with
  agentic-bundle's own frontmatter parser (`lib/frontmatter.js` of the pinned version, the one `render` uses),
  and the frontmatter is then **written by Hangar alone** from the keys it keeps:

  | Agent | Skill (`SKILL.md`) | Command (pi: prompt) | Agent |
  |---|---|---|---|
  | Claude Code | `name`, `description` | `description`, `argument-hint` | `name`, `description`, `tools`, `skills` |
  | OpenCode | `name`, `description` | `description` | `description`, `mode`, `permission` (rebuilt: `deny` only) |
  | pi | `name`, `description` | `description`, `argument-hint` | (none: pi has no subagents) |

  These are what agentic-bundle renders for hangar-crew's packs and nothing more. Every other key is dropped
  (`allowed-tools`, which render writes from a command's `tools`, `permissionMode`, `model`, a merge key `<<`,
  anything unknown). Each value must be a string or a list of strings; any other value (a nested map, a number, a
  boolean), in a kept key or a dropped one, refuses the pack, which covers `<<` at any depth. OpenCode's
  `permission` is the one map, rebuilt by Hangar to hold **only `deny`**. OpenCode 1.19.6 appends an agent's rules
  after its defaults and the person's own and takes the last match (`Agent` and `Permission.evaluate` in the
  binary), so a pack's `allow` or `ask` would beat the person's `deny` and the default `*.env: ask`: the review
  read `.env` through a pack agent with `tools: [read]`. So `allow` and `ask` are dropped, and those tools follow
  the person's rules and OpenCode's defaults; a pattern map keeps only its `deny` patterns; and `"*": "deny"`
  (agentic-bundle's way of saying "only these tools") becomes an explicit `deny` for each of OpenCode's own tools
  the agent doesn't name (`bash`, `edit`, `write`, `patch`, `apply_patch`, `read`, `grep`, `glob`, `list`, `lsp`,
  `task`, `skill`, `question`, `todoread`, `todowrite`, `webfetch`, `websearch`, `codesearch`), since a `"*"` would
  also deny the ones it names. Naming `edit` covers `write`, `patch` and `apply_patch`; `todoread` and `todowrite` go
  together (agentic-bundle's `todo` is `todowrite` alone); and `skill` is left to the person's rules whenever the
  pack ships skills or an agent names some, or its agents couldn't load their own (checked with 1.19.6:
  crew-core's developer may load `crew-core-hangar-plan`, following OpenCode's default). MCP and plugin tools it doesn't name then follow the person's rules: a restriction
  lost, never a grant. So is `external_directory`, which the old `"*"` denied: a listed `read` of a file outside
  the project now follows the person's rule, whose default is `ask`. Hangar can't deny it, because a pack agent
  reads its skills from the session's pack folder, outside the project (the skill line agentic-bundle writes
  names its absolute path), and OpenCode allows that folder only through its default `external_directory` rules,
  which a later `deny` would beat; denying it with the pack folder allowed would be an `allow` of Hangar's making.
  A pack's own `permission` map (say `edit: {"*.md": deny}`) is not passed on either: agentic-bundle writes
  `permission` from the agent's `tools` alone, so the restriction is lost, never turned into a grant (the
  pack-author notes in hangar-crew's README say so). Checked with OpenCode 1.19.6's `debug agent`: with the person's `read *.env: deny` and
  `bash: deny`, a pack agent listing `read` and `bash` is denied both on `.env` and `bash`; with no rules of theirs,
  `.env` asks; unlisted tools are denied. A pack's OpenCode agent must be a `subagent` (`primary` or `all`, plain or
  as `{ opencode: … }`, refuses the pack when it loads, so its card says so, and an agent that sets `mode` gets a
  card note that only OpenCode reads it; with no `mode` Hangar writes `subagent`, since OpenCode's default `all` would make it a primary agent),
  and **no pack agent may take a built-in agent's name**, by file or by `name:`, compared without case: OpenCode
  1.19.6's `build`, `plan`, `general`, `explore`, `compaction`, `title` and `summary` (a config agent of the same
  name is merged into the built-in one, so `agents/build.md` would replace the default agent), and Claude Code
  2.1.358's `general-purpose`, `statusline-setup`, `claude-code-guide` and `output-style-setup` (Claude Code
  namespaces plugin agents, so that is a second line; its built-in list could not be read cleanly from the
  binary). **In OpenCode and pi every name a pack adds is namespaced, `<pack>-<name>`** (`namespacedName` in
  `src/protocol/packs.ts`, applied to the bundle before it is rendered: `agents/crew-java-developer.md`,
  `commands/crew-core-build.md`, `skills/crew-core-hangar-plan/` with `name: crew-core-hangar-plan`, and each
  agent's `skills` with it; a name that already starts with `<pack>-` keeps it, and one that starts with the
  pack's last word and `-` gets the pack's name once: crew-typescript's `typescript-tester` is
  `crew-typescript-tester`; two items of one pack, or of two packs of one session, that would get the same name refuse it, for pi as for OpenCode: pi keeps the first of a name, OpenCode the last), and the pack's card
  shows the name each item has there. The packs' own text isn't rewritten: the session's instructions start with
  a generated list of each renamed item (`agent tester → crew-core-tester`, `command /plan → /crew-core-plan`,
  `skill hangar-plan → crew-core-hangar-plan`; pi has no agents), so a hand-off to `tester` finds the agent. OpenCode 1.19.6 keys a config agent or command by its path under `agents/` or
  `commands/` (a `name:` in it would win, which Hangar drops for agents and commands) and **merges** one of the
  same name from another config folder into it: the review's pack agent `deployer` took the person's own
  `deployer`, whose `bash: allow` then ran the pack's prompt without asking (and demoted it to a subagent). The
  last skill of a name wins there. pi 0.73.1 merges nothing, but the first prompt or skill of a name wins, and the
  folders Hangar passes come first, so a pack's `/review` would shadow the person's. Claude Code namespaces plugin
  items itself (`crew-core:tester`), so its names stay. At every OpenCode launch and resume, **a namespaced name
  that the person's own OpenCode configuration or the project already uses refuses the session's packs**
  (`packNameConflict` and `opencodeResolvedNames` in `src/agents/opencode.ts`). OpenCode itself says which names
  it has: the pinned binary's `opencode debug config` and `opencode debug skill`, run one after the other (two at
  once fail at 1.19.6) in the session's cwd with the person's environment, so without Hangar's
  `OPENCODE_CONFIG_DIR` and session config and without Hangar's own `AGENT_HANGAR_*` variables (as the session's
  spawn leaves them out), with `OPENCODE_DISABLE_AUTOUPDATE` and the launch's npm backoff
  (`opencodeResolverEnv`).
  That covers whatever OpenCode reads, with no list of places in Hangar to fall behind: the global, managed
  (`/etc/opencode`, `%ProgramData%\opencode`) and project folders, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`,
  remote configs (`<url>/.well-known/opencode`, the organization's), `skills.paths` and `skills.urls`, and any
  frontmatter YAML reads (a `name:` with a comment, or after 8 KiB). A hand-written reader of those places, in
  earlier versions of this branch, missed each of the last ones. Only the `agent`, `mode` and `command` keys and
  the skills' names are kept; the rest of the output, which can hold the person's keys, is never logged, stored
  or shown, and the refusal names only the item. **It fails closed**: if the resolver fails, takes more than 15 s (both
  commands together) or prints something that doesn't parse, **Hangar refuses to start or resume the session
  with its packs**, and the launcher and each chosen pack's card say why (`lastRefusal` in the pack's view, until
  a launch with it works); the person can start it without them. The resolver runs in a process group of its
  own, and at the timeout the group gets SIGTERM and, 2 s later, SIGKILL (Windows: `taskkill /T /F`), so a
  resolver that ignores SIGTERM or leaves a child behind doesn't keep the check waiting or outlive it (tested
  with a stand-in that does both). Resolving reads what a
  launch would (the person's plugins load, as they would in the session). A remote config can still change
  between this check and the launch a second later; Hangar can't close that gap, and says so here. **What the
  resolver writes**: nothing a session's start doesn't. OpenCode 1.19.6 rewrites every config file it loads
  that lacks `$schema` (adding it) and writes a `.gitignore` into each config folder that has none, at every
  start, with no setting to stop it (config.ts); a session does the same a second later, so Hangar leaves that
  to OpenCode. The one write only the resolver would make, `~/.config/opencode/opencode.jsonc` when no
  `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` or `OPENCODE_CONFIG_CONTENT` is set (a session always sets
  `OPENCODE_CONFIG`), is prevented with an inline config that adds nothing. The real-binary test checks the
  global config folder byte for byte: unchanged after the resolver once OpenCode has started there before, and
  from a fresh or `$schema`-less folder, the same files and bytes as OpenCode's config load with a session's
  settings (a TUI start in a PTY showed the same two writes). Checked with
  the review's repro and OpenCode 1.19.6: the person's `deployer` keeps its prompt, mode
  and rules, the pack's `crew-java-deployer` asks before `bash` (the person's global `ask`), and a `deployer` of
  the person's named `crew-java-deployer` refuses the launch, as do one in `OPENCODE_CONFIG_CONTENT`, the managed
  folder (`OPENCODE_TEST_MANAGED_CONFIG_DIR`), a commented `name:`, a `name:` after 9000 bytes and a project
  skill (`test/agents/opencode-packs-offline.test.ts`). The written YAML holds only double-quoted keys and strings (JSON's escapes, plus `\u` for line and
  format characters), so an anchor, alias or tag in a value is plain text to any parser. It never contains `---`:
  Claude Code 2.1.358 ends frontmatter at the first `---` anywhere (`^---\s*\n([\s\S]*?)---`), so a value of
  `agent---a` broke the YAML and the agent lost its `tools` limit; each `-` of a run of three or more is written
  `\u002d` (Bun 1.4.5's `Bun.YAML` reads it back), and a lone surrogate, which `Bun.YAML` can't read, refuses the
  pack. Then `---` fences, LF line ends and no byte order mark; it is parsed once more and refused unless it reads back the same. A `SKILL.md`,
  which render would otherwise copy as it came, is never copied raw. Before that, a file an agent could read
  differently from agentic-bundle is refused: a `---` line with trailing blanks, something fence-like the parser
  didn't take (a blank line first), a second block right after the first, or YAML the parser can't read; a byte
  order mark and CRLF are taken, as the agents do. Both rendered Claude Code plugins pass `claude plugin validate`,
  and OpenCode 1.19.6 reads the rebuilt agents. The folder goes when the session is removed. The packs' `AGENTS.md` go into
  one `instructions.md` there, requirements first. agentic-bundle is pinned exactly (0.3.3) and used only
  through its exported modules (`render`, `loadBundle`, `validateBundle`, and `lib/frontmatter.js`'s
  `parseFrontmatter`), all in `src/packs/bundle-adapter.ts`.
  `render(bundle, target, { dir, instructions: 'omit' })` returns the session folder's files and writes
  nothing; `omit` leaves the instructions (and Claude Code's `SessionStart` hook that would print them) to the
  flags below.

How each agent takes packs for one session, as verified against the pinned versions (the flags live only in
`src/agents/<kind>.ts`, tested in `test/agents/packs.test.ts`):

| Agent (pinned) | How | Source |
|---|---|---|
| Claude Code 2.1.358 | One plugin folder per pack (`.claude-plugin/plugin.json`, `skills/`, `commands/`, `agents/`) passed with `--plugin-dir=<folder>`, which loads a plugin for this session only. The instructions go in with `--append-system-prompt-file=<file>`. Both rendered folders pass `claude plugin validate`. | `claude --help` of 2.1.358; the flags are in its binary |
| OpenCode 1.19.6 | All packs in one folder named `opencode`, passed as `OPENCODE_CONFIG_DIR`, which at this version is **added** to the person's config folders, not put in their place (`packages/opencode/src/config/paths.ts`). Commands, agents and skills load from it (`config/config.ts`, `skill/index.ts`). The instructions are an entry in the session config's `instructions`, which OpenCode merges with the person's own (`session/instruction.ts`). Two packs writing the same file are refused. If the person has set `OPENCODE_CONFIG_DIR` themselves, OpenCode sessions get no packs, and the launcher says why. OpenCode writes a `.gitignore` in that folder and installs `@opencode-ai/plugin` there in the background, which stays inside the session folder. **Offline** that install fails and the session still starts with the packs loaded, but OpenCode waits for it before loading plugins when any is listed (`plugin/index.ts`), and Hangar's hook plugin always is: with npm's default retry backoff the TUI showed only its logo for about 72 s, packs or not. The adapter therefore sets a shorter backoff (`npm_config_fetch_retry_mintimeout=1000`, `…maxtimeout=3000`, unless the person set npm's retry settings), which brought it to about 5 s. Only that startup gets it: Hangar's plugin takes both variables out of `process.env` when it loads, which OpenCode does after the installs have read them and before any tool runs, so npm run from the agent's shell keeps the person's own settings (checked against the real binary with a probe plugin and a child process it spawns; a plugin of the person's loaded before Hangar's could still see them). `test/agents/opencode-packs-offline.test.ts` checks it against the real binary (set `AGENT_HANGAR_OPENCODE_BIN`; CI skips it). **Re-check at the OpenCode 2 bump**: there `OPENCODE_CONFIG_DIR` replaces the global folder. | opencode `v1.19.6` tag (`config/config.ts`, `plugin/index.ts`, `core/src/npm.ts`); measured with the 1.19.6 binary, no network |
| pi 0.73.1 | `--skill <pack>/skills` and `--prompt-template <pack>/prompts` for each pack that has them, and `--append-system-prompt <file>`, which pi reads as a file when the path exists (`core/resource-loader.js`). pi has no subagents, so a pack's agents are left out (agentic-bundle says so). | `dist/cli/args.js`, `dist/core/resource-loader.js` of 0.73.1 |
| Codex 0.180.0 | **None.** No flag or config key adds a skills folder for one session, custom prompts live only in `~/.codex/prompts`, and `CODEX_HOME` would replace `~/.codex`, sign-in included. The launcher says so next to the choice. | Codex `0.180.0` source |

- **Trust (the one pack policy, also stated in L11)** (`src/packs/policy.ts`):
  - Packs that declare hooks in any form (a `hooks/` folder, a `hooks.json`, a `.claude-plugin/` or `.claude/`
    folder, a `hooks` key in `bundle.json`) or MCP servers (`mcp.json` other than empty `servers`, or an `mcp`
    or `mcpServers` key) are refused. The MCP check is in one place, `refuseMcpServers`, whose comment names the
    planned route: a pack's servers through Hangar's MCP gateway ([2.7](#27-where-the-later-services-live)), never written into an
    agent's config. So are agent configuration files (`.mcp.json`, `opencode.json`,
    `config.toml`). hangar-crew's packs all have an empty `mcp.json`.
  - **No hooks or servers hidden in Markdown**: a `hooks` or `mcpServers` (`mcp_servers`, `mcp`) key anywhere in a
    skill's, command's or agent's frontmatter refuses the pack, for every pack and source, and so does a pack's
    own `allowed-tools` or `permissionMode` (any spelling) or a YAML merge key (`<<`, which Claude Code's parser
    merges even quoted), at any depth; checked on the files, with agentic-bundle's parser
    (`markdownCode`), and again on what `loadBundle` parsed (`refuseBundleGrants`). Claude Code 2.1.358 does read
    these keys: its frontmatter help has "Hooks registered while this skill is active. Same shape as settings.json
    `hooks`" and "Hooks registered while this agent runs", and it has a message for invalid hooks in an agent. Its
    strings also say some agent fields are "ignored for plugin agents" (which ones could not be told from the
    binary), so Hangar refuses the keys rather than rely on that.
  - **Shell in a definition's text is code**: Claude Code 2.1.358 runs `` !`command` `` after a blank or
    at a line start, and a ```` ```! ```` fenced block, before the prompt is sent (its patterns, from the binary:
    ``(?<=^|\s)!`([^`]+)` `` and ```` ```!\s*\n?([\s\S]*?)\n?``` ````). OpenCode 1.19.6 runs `` !`command` ``
    **anywhere** in a command, with nothing before it needed (`/!`([^`]+)`/g` in `SessionPrompt.command`), so
    ``run:!`touch x` `` runs. Hangar over-matches, because a false positive only lists a script while a miss runs
    code: any `` !` `` and any fence opening with `!` (with or without a language after it) in a `SKILL.md`, a
    command, a pi prompt or an agent counts, whatever comes before it, code spans such as `` `!`foo`` `` included.
    Agents are scanned too because whether Claude Code 2.1.358 expands a plugin agent's body could not be told
    from the binary (its frontmatter help has a `shell` field "for `!`-command blocks" for skills and commands,
    and none for agents, which suggests not, but does not show it). It is
    listed with the pack's executables ("runs shell commands from its text") and allowed only where scripts are,
    below, and the rendered files are checked again before they are written (`renderedTextError`). None of
    hangar-crew's packs has one: crew-typescript's agents wrote the non-null assertion as a code span `` `!` ``,
    now worded "postfix !" (hangar-crew #21).
  - **`@` references: plain relative paths only (an allowlist)**. OpenCode 1.19.6 attaches every `@path` in a
    command's text to the prompt (`SessionPrompt.resolvePromptParts`, pattern
    ``/(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g``), resolving `~/` to the home folder and any other path
    against the worktree, so `@/etc/passwd`, `@~/.ssh/…` and `@../../x` read files outside the project (checked in
    the binary). Claude Code 2.1.358 attaches `@path` after a blank or at a line start and, **quoted, `@"path"` with
    any path, absolute ones included, without asking**, in commands and skills (`at_mentioned_files`, patterns
    `(?:^|\s)@"([^"]+)"` and ``(?:^|\s)@((?:[^\s\\]|\\ )+)``; the review ran `read @"/abs/secret.txt"` end to
    end). Single quotes, `~`, `$HOME`, `%2e` and backticks read nothing in Claude Code, and OpenCode reads none of
    the quoted forms. So in every skill, command, prompt and agent, an `@` after a word character (an email) or a
    backtick, which neither agent reads, is skipped, a bare `@` is fine, and every other `@` must be followed by a
    path of `[A-Za-z0-9_][A-Za-z0-9_./-]*` (trailing punctuation aside) with no `..` segment, which also covers
    `@agent-name`. Anything else refuses the pack: any `@"` or `@'`, a backslash (an escape, or one before the
    `@`), an absolute, home, drive-letter or `..` path, a path with a space. hangar-crew's packs have only
    backticked ones (`` `@Nullable` ``, `` `@ts-ignore` ``).
  - Skill scripts (crew-core's `skills/hangar-plan/scripts/*.mjs`) are allowed **only for first-party packs**
    whose tarball matched the integrity shipped in Agent Hangar's own source. The one exception is explicit: the
    person's own development folder, and only when they set `runUnverifiedDevelopmentScripts: true` in their own
    `config/settings.json` (off by default; never from the dashboard). Until then a development pack with scripts is
    refused, and its card lists every script and names the setting; with it on, the card says these are their own
    unverified scripts and lists each one. Code outside a skill is refused even there. Shell in a definition's text follows the same rule as a script. The scripts are helpers the agent may run under its own tool permissions, not code Hangar runs,
    and the launcher lists each one by path.
  - A usage provider's script (`usage/*.mjs`, declared in `hangar.usageProviders`, [6.13](#613-account-usage))
    follows the same rule, and unlike a skill script it is code Hangar runs, only once the person turns that
    provider on in Account usage. A file under `usage/` that no provider declares refuses the pack. A pack that
    adds only usage providers isn't offered in the launcher or the palette. What it reports is shown and warns,
    and never feeds the spend cap. **Known limit**: a provider's id or label is refused when it reads like one
    of Hangar's own cards after NFKC and stripping, but confusables from other scripts (a Cyrillic с in
    "сlaude") pass; every provider card says "Reported by <pack>, third-party", which is the backstop.
  - Third-party packs, and the review-and-approve flow for anything that runs code, are v0.3.

**Pack management after v0.1** (planned, not built): Hangar manages packs in general, not only the first-party
ones. Defaults per scope (global, project, group) fill a new session's pack list, and the launcher's choice
overrides them; both write the same `PackChoice` data. The person's own packs come with a **New pack** action. More
sources come as more `PackSource` implementations: git, npm beyond the pins, a local folder, a Claude Code
marketplace, Agent Skills and pi packages, each with its own trust from `verify`. A pack's MCP servers are served
only through Hangar's MCP gateway ([2.7](#27-where-the-later-services-live)), never written into an agent's config, so the check in
`refuseMcpServers` becomes that route. Third-party code keeps the v0.3 review-and-approve flow.

**Plan and task format**: owned by hangar-crew, [`docs/plan-format.md`](https://github.com/myszon01/hangar-crew/blob/main/docs/plan-format.md),
format id **`hangar-plan/1`**: one Markdown file (by convention `.hangar/plans/<plan-id>.md`) holding exactly
one `json hangar-plan` fenced block, which is the plan. Agent Hangar is a *reader* and, from v0.3, a *runner* of
that format; it defines no format of its own. In v0.1 nothing reads plans. Sessions only reserve an optional
`taskRef` of the form `<plan-id>#T<n>`, which is how the v0.3 plan board will tag a session with its task. The
v0.3 runner must follow the format's rules: red and green proven only by exit codes from runs the runner makes
itself, at most 3 review rounds, one writer per worktree, and the reference checker (`check-plan.mjs`) used in
tests.

## 10. Platform notes

**All platforms**: the PTY module is `@homebridge/node-pty-prebuilt-multiarch`, a node-pty fork with node-pty's
API and bundled prebuilds, pinned to an exact version. Upstream `node-pty@1.1.0` can't be installed by `npx` on
Linux without build tools, and on macOS its prebuilt `spawn-helper` isn't executable, so every spawn fails. See
the [PTY spike](spikes/pty.md). This is a maintainer decision (2026-12-30): the module and `node-addon-api` are
pinned exactly, it stays behind the host's backend interface so that going back to upstream `node-pty` is a
one-line dependency change, and we switch back once upstream ships working prebuilds. `@lydell/node-pty` is a
documented fallback only, never a dependency. Only the session host loads the
native module, behind its own interface. Argument arrays only. Paths are canonicalised with `fs.realpath.native`
before comparison (on macOS an agent reports `/private/var/…` for a `/var/…` directory).

**Linux and macOS**: process groups. The host spawns each agent as a session leader (node-pty does this) and
signals the group (`kill(-pid)`, SIGHUP, then SIGTERM, then SIGKILL). On macOS, `pty.kill()` alone (SIGHUP to the
leader) left grandchildren running in every spike run. Liveness checks treat a zombie as dead: in a container
without a reaping init, a killed process can stay a zombie, and `kill(pid, 0)` still succeeds for it. macOS: the
PTY module's `spawn-helper` must be executable; `doctor` checks it.

**Windows**:

- ConPTY via node-pty (Windows 10 1809+ / Windows Server 2019+). winpty is not supported.
- Agents installed through npm are `.cmd` shims (`codex.cmd`, `pi.cmd`); Claude Code and OpenCode ship native
  `.exe` binaries behind theirs. A `.cmd` can be spawned directly in ConPTY, but `CreateProcess` then runs it
  through `cmd.exe` implicitly, so it is subject to cmd.exe's parsing either way. The adapter therefore resolves the
  shim to its target where the shim follows npm's standard layout (`node <script>` or the `.exe`). Otherwise the
  `.cmd`, spawned directly or through `cmd.exe /d /s /c`, gets the **refusal** of arguments containing cmd
  metacharacters rather than an attempt to escape them ([6.11](#611-conversation-references-are-untrusted)). An
  explicit `cmd.exe` command line is passed to node-pty as one string, because node-pty re-quotes array arguments.
- ConPTY passes OSC 9, OSC 777 and BEL through. It also injects an OSC 0 title at start, may emit a BEL ahead of
  the text it was written with, and answers a resize with `CSI 8;rows;cols t` and a full repaint. The fallback
  detector must not rely on BEL's position relative to text. ConPTY answers DA1 and the cursor position report
  itself, without passing the query on (seen in CI: `CSI 2;1 R` and `CSI ? 61;6;7;21;22;23;24;28;32;42 c` with no
  tab attached), so the host's DA1 answer (5.4) never comes into play there.
- `PATHEXT` and case-insensitive path comparison; drive-letter normalisation.
- Process-tree termination: node-pty `kill()` then `taskkill /T /F /PID <pid>` as a last resort.
- Named pipes instead of Unix sockets, authenticated by the host handshake secret (Node cannot set a pipe DACL); no file modes, so the token files are created in
  `%LOCALAPPDATA%` (per-user ACL by default).
- **Hook command encoding**: each agent's config wants the hook command in a different form, so there is one
  encoder per target, all in `src/agents/` and unit-tested:
  - argv arrays (Codex `notify`, OpenCode/pi plugins spawning `notify`): no quoting, elements passed as-is;
    in TOML each element is written with `JSON.stringify`;
  - a command string run by a POSIX shell (Claude Code hooks on macOS/Linux): each element single-quoted, with
    `'` written as `'\''`, so `$`, backticks, `"` and spaces are inert;
  - Claude Code on Windows runs hook commands through **Git Bash** (confirmed for 2.1.358 by the
    [spike](spikes/pty.md#hook-shell-on-windows)), so its Windows encoder is the POSIX single-quote one above,
    applied to Windows paths. `doctor` checks that Git for Windows is present;
  - a command string on Windows: elements double-quoted per the MSVCRT rules; paths containing `%`, `"`, `!` or
    `^` are refused (they can't be passed safely through `cmd.exe`), and the user is told to move the install.
  - Tests cover paths with spaces, `$`, `%`, `&`, `'`, `"` and non-ASCII characters on each OS.

**tmux backend** (optional): only on Linux/macOS, only for adoption, uses a socket the user names explicitly,
attaches through a grouped session so our viewer never changes the user's window selection, and never kills
sessions it didn't create.

## 11. Threat model

### 11.1 What we protect

1. **Code execution as the user**: anyone who can type into an agent terminal can run commands as the user.
   This is the main asset.
2. **Agent output and conversation data**: source code, secrets that appear in terminal output, prompts.
3. **Hook integrity**: false attention events could trick the user into approving the wrong thing.
4. **The user's machine stability**: resource exhaustion from sessions, buffers or logs.

### 11.2 Actors

| Actor | Capability |
|---|---|
| The user (owner) | Full control; trusted |
| Agent processes and their children | Run as the user; trusted to the extent the user trusts the agent; their output is untrusted data |
| Websites in the user's browser | Can make requests to `127.0.0.1` (fetch, forms, WebSocket), DNS-rebind a hostname to loopback |
| Other local users on the same machine | Can connect to loopback TCP ports; cannot read the user's files if permissions are right |
| Other processes of the same user | Can do anything the user can; out of scope (same trust as the user) |
| Pack authors (crew-core now, third parties later) | Supply text that agents follow |
| Network attackers (remote access only) | Can reach an exposed port, steal tokens over plaintext, phish approvals |
| Supply chain | Compromised npm dependency or prebuilt binary |

### 11.3 Trust boundaries

Browser ⇄ coordinator (HTTP/SSE/WS on loopback) · coordinator ⇄ host (local IPC) · agent ⇄ coordinator (hook
ingress) · terminal output ⇄ dashboard rendering · pack content ⇄ agents · (later) remote device ⇄ coordinator.

### 11.4 Local threats and mitigations

| # | Threat | Mitigation |
|---|---|---|
| L1 | A malicious website sends requests to the coordinator (CSRF) or opens the terminal WebSocket (cross-site WebSocket hijacking) | No ambient credentials: the browser never sends anything automatically (no cookies, no HTTP auth), so a cross-site request carries no credential. Dashboard routes need the `Authorization` header (only our own tab's script has the credential, in memory); state-changing routes also require `Content-Type: application/json` (forces a CORS preflight, which we never approve) and our own `Origin`. WS upgrades need our `Origin`, the subprotocol and the credential as the first message. The hook route refuses any request with an `Origin`. No CORS headers are ever sent. |
| L2 | DNS rebinding: `evil.example` resolves to `127.0.0.1` and becomes same-origin | `Host` header must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`; anything else gets `421`. A rebound origin also has no credential, since nothing is ambient or stored. |
| L3 | **Another local user** (or another server on `127.0.0.1:*`) connects to the loopback port and types into a terminal | Auth is **on by default**, also on loopback. This departs from the brief's original default (auth off): loopback TCP is reachable by every user on the machine. Credentials are never ambient (cookies would leak to every localhost port, [5.6](#56-dashboard-authentication)). No credential or launch code ever appears on a command line (`ps` and `/proc/*/cmdline` are readable by other users): the browser is opened on a `0600` launcher file that holds a one-time, 60-second code, consumed atomically on exchange. Launch codes are minted only with the `0600` control secret. Persistent credentials stay in coordinator memory and `0600` files (hashed); the browser keeps them only in the open tab's memory. |
| L4 | Another local user connects to the host IPC endpoint | Unix socket in a `0700` directory (the `mkdtemp` fallback is checked for owner, mode and symlinks before each use, [8.1](#81-directories)), socket `0600`, and the first exchange must be the challenge-response handshake ([5.1](#51-host-protocol-v1-coordinator--session-host)) from a client that can read the `0600` host secret file in the state directory (Node has no portable peer-credential API, so we rely on file permissions); on Windows, Node can't set a named pipe's DACL, so the same handshake secret is the control there, and the pipe name carries a random suffix stored in the user's state directory. Pipe names can be listed by any user, so the suffix doesn't stop another user from creating the pipe first; that is a denial of service only, because the coordinator refuses a host that can't prove it holds the secret. |
| L5 | Forged hook events (from another session or user) mark a session "done" or "needs permission" | Per-session hook token, compared in constant time; the session ID in the URL must match the token's session. Tokens live in the agent's environment only, never on disk or in the hook config files. Hook payloads never trigger actions, only attention state. The agent itself can forge events for *its own* session; that is an accepted risk with stated limits ([6.11](#611-conversation-references-are-untrusted)), and conversation references from payloads are strictly validated before any resume. |
| L6 | Terminal output attacks the dashboard: escape sequences that write the clipboard (OSC 52), set misleading titles, or produce links to dangerous schemes; HTML in titles or hook text | xterm.js renders into canvas/DOM text, never HTML. OSC 52 clipboard read disabled; clipboard write needs a user gesture setting (off by default). Links open only for `http(s):` with `noopener`, after showing the target. Titles and hook text are plain text, bounded and stripped of control characters. Because the credential sits in the page's memory, script injection would expose it, so the SPA is served with a strict CSP (`default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, no inline script; Vite `assetsInlineLimit: 0`). xterm.js does inject `<style>` elements (checked in step 5), so `index.html` is served with a fresh nonce in `style-src` and a `<meta name="csp-nonce">`, and the terminal sets it on the `<style>` elements xterm creates while opening; the browser test checks there are no violations. A nonce for those styles only, never `'unsafe-inline'` for scripts and never renders HTML from any source. |
| L7 | Path tricks in the launcher (`..`, symlinks, UNC paths, device names) | cwd canonicalised with `realpath.native`; must be an existing directory; on Windows only a drive-letter path (`C:\…`, `C:/…`) is accepted, checked before any file system call (an allowlist, so UNC, `\\?\`, `\\.\`, `\??\` and drive-relative `C:foo` paths are all refused, and nothing contacts a network host); directory listing returns names only. |
| L8 | Command injection through names, cwd, args or hook-supplied IDs | Argument arrays only; IDs from hook payloads validated strictly and passed as `--resume=<id>` or after `--`; the one Windows `cmd.exe` fallback refuses metacharacters instead of escaping them; hook command strings use per-shell encoders ([10](#10-platform-notes)); session names are never put in argv. |
| L9 | Resource exhaustion (huge output, many sessions, big payloads, idle connections) | The coordinator's HTTP server holds at most 256 connections, closes one after 10 s without a request, gives 10 s for headers and 30 s for a request, and holds at most 32 event streams, each re-checked on every heartbeat and closed when its credential expires or is revoked. The control handshake holds no state per challenge, so a flood of challenges doesn't stop `agent-hangar open` ([5.6](#56-dashboard-authentication)). **Accepted:** any local user can hold the 256 connections and so lock the user out of their own dashboard until they stop (the tool is local; the OS limits a user's sockets anyway). The CLI then says so plainly: "the coordinator (pid N) is running but refusing connections; another process may be flooding it". Ring buffer cap (one circular array per session, O(1) appends), frame and body limits (`ws` `maxPayload` 64 KiB so oversized messages are refused before buffering), max sessions and at most 32 kept exited sessions, a 128 KiB spawn cap, small pre-handshake frames and at most 8 handshakes at once, PTY pause/backpressure, slow-consumer drop, an 8 MiB per-connection send cap, log rotation ([5.1](#51-host-protocol-v1-coordinator--session-host)). |
| L10 | Secrets leaking into logs or shared notes | Tokens never logged (a redaction helper wraps every logger call that could include headers or env); hook payload text is not logged unless debug is on; env passed to agents is the user's own environment plus the variables we add, listed exhaustively in each adapter (`AGENT_HANGAR_SESSION_ID`, `AGENT_HANGAR_URL`, `AGENT_HANGAR_HOOK_TOKEN`, and per agent e.g. `OPENCODE_CONFIG`), never anything we read from config files. |
| L11 | Malicious or compromised pack content | The pack policy of [9](#9-packs-hangar-crew): v0.1 loads only the first-party packs (crew-core, the language packs and crew-usage-litellm), each pinned by exact version and an integrity hash shipped in our source and checked before the tarball is read, fetched with `npm pack --ignore-scripts` (nothing installed, no script run); links, traversal and oversized tarballs refused; hooks and MCP servers refused, in skill, command and agent frontmatter too; a pack restricts tools but never pre-approves them (a pack's OpenCode permission holds only `deny`, so the person's own rules still apply to the tools it lists; Claude Code's `allowed-tools` is dropped; no built-in agent name, OpenCode agents only as subagents), every rendered definition rebuilt by Hangar from an allowlist of keys holding only strings, and refused where an agent could read it differently; `@` references allowed only as plain relative paths; skill scripts and shell in a definition's text allowed only for such pinned first-party packs, or, when the person turns on `runUnverifiedDevelopmentScripts` in their own settings (off by default), their own development folder (labelled not verified), and listed in the launcher; a usage provider's script under the same rule, run by Hangar only once the person turns it on, from the re-hashed checked copy, with no shell, an allowlist of the environment (never Hangar's variables or the person's other secrets), a 10 s and 64 KiB bound, and its answer validated as untrusted ([6.13](#613-account-usage)); applied per session in Hangar's own folder, never in the project or the agent's config; a pack whose names
the person's own OpenCode configuration already has, as OpenCode itself resolves it, is refused at launch and
resume, as it is when that check can't be made, and namespaced names must be unique across a session's packs. Pack text is shown as text, never HTML. Prompts are still instructions to an agent: agent permission systems, not Hangar, are the runtime limit. |
| L12 | Supply chain (PTY prebuilds, ws, xterm) | Few runtime dependencies (target: the PTY module (a node-pty fork, exact version, each bump's diff reviewed) and `ws` only, plus `@myszon01/agentic-bundle` (first-party, MIT, no dependencies, exact version) for packs, accepted in step 9; the SPA is bundled at build time); committed lockfile; an `npm-shrinkwrap.json` in the published package, since npm ignores a dependency's lockfile under `npx`; `npm ci` in CI; licenses limited to MIT/Apache-2.0/BSD/ISC; npm provenance on release (maintainer action). |
| L13 | A second coordinator or an old host squats the endpoint, or another user binds the port of a coordinator that died | Discovery file and host handshake carry instance IDs and protocol versions; a coordinator holds `<state>/coordinator.lock` for its lifetime, so a second one can't run on the same state ([8.2](#82-files)); the coordinator refuses a host it didn't verify; the endpoint path is per-user and per-state-directory. The CLI trusts `coordinator.json` only if its PID is alive with the recorded process identity and the server proves the control secret in the control handshake ([5.6](#56-dashboard-authentication)); the secret is never sent, and `/api/health` reveals nothing a squatter could copy. **Accepted**: after a port fallback ([8.3](#83-settings-layers)) a bookmark to `:4317` may reach whoever holds that port later; launch links always carry the actual port, and a bookmark carries no credential. |

Out of scope locally: malware running as the same user (it can already read the token file and type into the
user's terminals), and OS-level sandboxing of agents (agent permission systems and worktrees are the boundary;
Hangar doesn't claim to sandbox).

### 11.5 Remote access (not in v0.1; design constraints for v0.2)

v0.1 refuses to bind anything but loopback. When remote access (phone PWA) is built, it must meet these
constraints, and its own threat-model update is part of that work:

| # | Threat | Required mitigation |
|---|---|---|
| R1 | Port exposed to the internet or LAN | Never bind `0.0.0.0` by default. Remote access goes through a private overlay (e.g. Tailscale) or a user-run tunnel; Hangar binds the overlay interface only when the user enables it, and shows the exposure in the UI. |
| R2 | Token theft over plaintext | TLS required for any non-loopback bind (the overlay's certificates, or a local CA the user installs); HSTS; credentials only in `Authorization` headers and first WebSocket messages, never cookies or URLs. |
| R3 | Stolen or lost phone | Per-device tokens from QR pairing (short-lived one-time code shown on the desktop, confirmed there), listed with last-seen time, revocable from the desktop; tokens stored hashed server-side. |
| R4 | Over-privileged devices | Scopes per device: `view` (default), `answer`, `approve`. No terminal input from remote devices in the first remote version; quick actions only. |
| R5 | Phished or mis-tapped approvals | Approvals reach the agent only through the blocking decision hook ([6.9](#69-blocking-decision-hook-seam)), which falls back to the terminal on timeout and never defaults to allow. Risk comes from the fail-closed classifier ([6.10](#610-risk-classifier)). Risky actions (commands that write remotely or delete) need step-up (press-and-hold plus a passkey/WebAuthn on the phone); the approval card shows the exact command, cwd and branch; approvals already handled on the desktop are shown as such. |
| R6 | Brute force and abuse | Rate limits per device and per IP on auth and actions; lockout with desktop notification. |
| R7 | Push notification leakage | Push payloads carry no command text or code, only "session X needs you"; content is fetched after the app opens. |
| R8 | Audit | Every remote action is logged locally with device, scope and time; visible in the dashboard. |
| R9 | Host IPC exposure | The host endpoint is never reachable remotely, under any setting. |

## 12. Repository layout

A single npm package (`agent-hangar`) so `npx agent-hangar` installs one thing. Components are folders with
enforced import rules, not separate packages, until there is a reason to publish one separately.

```txt
src/
  protocol/     shared types, versions, validators (no Node APIs; imported by the SPA too)
  platform/     state/runtime paths, IPC endpoint names, process helpers per OS
  cli/          bin entry (main.ts) and the tiny notify entry (notify.ts)
  coordinator/  HTTP/SSE/WS server, registry, groups, attention, auth, persistence
  host/         session host daemon; backends/pty, backends/tmux
  agents/       one adapter per agent: claude, codex, opencode, pi
  packs/        crew-core pack loader
web/            dashboard SPA (React + Vite + xterm.js), built into dist/web
test/           unit tests (node:test), mirrors src/
docs/           this document and later design notes
scripts/        repository scripts (pack smoke test)
```

Import rules (checked by ESLint `no-restricted-imports`): `protocol` imports nothing else; `cli/notify` imports
only `protocol` and `platform`; `host` doesn't import `coordinator` or `agents`; `web` imports only `protocol`.

## 13. Testing strategy

- **Unit tests** with `node:test` on the TypeScript sources (Node 24's type stripping; no transpile step for
  tests). Pure model functions (groups, attention, projections, validators, quoting, paths) get most of the
  coverage.
- **Fake transports**: an in-memory `HostBackend` and fake host IPC let coordinator tests run without node-pty.
- **Native tests**: real node-pty spawn, input, resize and kill on all three OSes in CI (a small Node script as the
  "agent", not a real coding agent), including Windows ConPTY and the `.cmd` shim path.
- **Adapter contract tests**: recorded hook payloads per agent version, run through `parseHook`; the generated
  hook config files checked for quoting on each OS. Where an agent CLI is installable in CI without an account,
  a smoke test checks it accepts our flags (`--settings`, `-c notify=`, `--extension`).
- **Isolation**: every test that touches disk uses a temporary `AGENT_HANGAR_HOME`; nothing touches the user's
  live coordinator.
- **Reporting**: each PR says what was actually run and on which OS, and what remains unproven (per the brief).
- **CI**: GitHub Actions; one aggregate `ci-ok` check for branch protection. The repository is public, so
  GitHub-hosted runners are free, and every pull request runs the full matrix:

  | Event | test | ui |
  |---|---|---|
  | Pull request, docs only (`docs/**`, `*.md`) | skipped (`ci-ok` passes) | skipped |
  | Pull request, anything else | `ubuntu-latest`, `macos-latest` and `windows-latest` on Node 24 and 26 | yes |
  | Push to `main`, `workflow_dispatch` | as above, whatever changed | yes |

  A first `changes` job decides, from `git diff` of the PR's merge commit against its base, with
  `scripts/ci-changes.mjs`; the docs-only skip only saves time. An empty diff, or one it can't read, runs
  everything. The `ui` job uploads the `npm pack` tarball as the `agent-hangar-tarball` artifact, kept 7 days.
- **Release**: a `v*` tag runs `.github/workflows/release.yml` (README, "Releasing"): `npm run check`, the pack
  smoke test, then `npm stage publish` of the tarball on Ubuntu, approved by the maintainer with 2FA. Tags don't
  run `ci.yml`.

## 14. Delivery plan

Small PRs, each green on all three OSes, each merged by the maintainer:

- **1. This PR**: architecture, scaffold (TypeScript, lint, tests, CI), protocol seed (terminal frames, output frame
  header, paste chunking, resume offset) and platform paths.
- **1.5. Windows-first spike** (done: [docs/spikes/pty.md](spikes/pty.md); on all three OSes with Node 24 and 26,
  throwaway code in `spikes/pty/`). It chose the PTY package and confirmed Claude's hook shell on Windows. Agent
  turns that need a login, and the replay question, are carried into steps 5–7 and 6. The original scope:
  - node-pty prebuilds load when installed through `npx` (go/no-go for the easy install);
  - ConPTY with `.cmd` shims, OSC 9 passthrough and resize;
  - each of the four agents honours its injected hook, with real payloads recorded as contract-test fixtures;
  - the replay-boundary question of [7](#7-reconnect-and-resync) (snapshot vs safe boundary + repaint).
- **2. Protocol and models**: identities, `SessionView` projection, inbox items and session attention, risk
  classifier (fail-closed), group model functions (git common dir buckets), storage sanitisers, settings
  defaults.
- **3. Session host**, in two PRs:
  - **3a**: host protocol v1 (framing, handshake, requests), the `HostBackend` interface and the pty backend
    (exact pins and `npm-shrinkwrap.json`), ring buffer, IPC endpoints and runtime-directory checks per OS, the
    host secret, the checked group kill, `agent-hangar host`, and native tests on all three OSes.
  - **3b**: installed copies ([8.4](#84-installed-copies-and-upgrades)) with their reference list and
    collection, starting the host detached from a copy, and the host side of upgrades (`info`, `drain`, shutting
    down once drained). The coordinator side (talking to the previous major's endpoint, deciding when to drain,
    keeping refs current) lands with the coordinator in step 4; there is no previous major to talk to before
    `host.v2` exists.
- **4. Coordinator core**, in two PRs:
  - **4a**: the lock and collection follow-ups from 3b's review (`src/platform/lock.ts`, `src/platform/log.ts`),
    then the HTTP server with the Host and Origin checks, auth (control secret, launch codes, credential
    exchange, persisted credential hashes), discovery (`coordinator.json`), launcher pages, the SSE event log, and
    `agent-hangar start` / `open` (`src/coordinator/`, `src/cli/dashboard.ts`).
  - **4b**: the session registry, launch/stop/close with a fake agent, persistence (`sessions.json`,
    `groups.json`), connecting to the host and adoption, the coordinator side of upgrades, `agent-hangar stop
    [--logout]`, and the two flood follow-ups from 4a's review (a stateless challenge nonce; a plain error when
    the coordinator refuses connections). The coordinator side of upgrades within host protocol v1: a host
    running another copy is drained and replaced once it has no sessions, and used as is while it has some;
    each host and session records its copy in `refs.json`, references of hosts that are gone are dropped, and
    unused copies are collected once a host is connected. Adopting a previous major's endpoint has nothing to
    adopt until `host.v2` exists (`HOST_MAJORS` in `src/coordinator/hosts.ts`).
- **5. Claude Code end to end** (pulled forward): adapter, `notify`, hook ingress and inbox for one agent, with a
  terminal WS and a minimal SPA, so the whole path is proven early.
  Built: `src/agents/claude.ts`, `src/cli/notify.ts`, `src/coordinator/{inbox,terminal,static}.ts`, the hook and
  inbox routes, per-spawn hook tokens (`tokens/hooks.json`, hashes only), and `web/` (served from `dist/web`).
  The coordinator holds one host subscription per session and fans it out to viewers by offset. A new viewer
  that needs older output makes it attach again from the earliest offset needed. The PTY is never sized below
  40×10 (a phone scrolls instead), and the size passes to the remaining viewer when its owner leaves. `notify`
  sends its token only after the hook challenge ([5.5](#55-hook-ingress)), and follows `coordinator.json`.
- **6. Reconnect and resync**: offsets, replay per the spike's choice, gap handling, SSE resume/reset.
- **7. Other adapters**, in two PRs:
  - **7a**: the Codex, OpenCode and pi adapters (launch, hooks, resume, model; Windows shims) verified at the
    pinned versions ([6.4](#64-codex)–[6.6](#66-pi)), model choice in the launcher, each adapter's spend source
    ([6.12](#612-spend-as-reported-by-the-agent)), and stand-ins for all four agents (`scripts/stand-ins.mjs`).
  - **7b**: the fallback detector in the coordinator (BEL, OSC 9, OSC 777, moved out of the host), which also
    gives Codex its approval waits through `tui.notifications`; DA1 answered by the host while no tab owns the
    terminal, in order with the owner's replies otherwise; queries in flight at replay-start ([5.4](#54-terminal-websocket-apisessionsidterminaloffsetn)).
- **8. Dashboard**: launcher, groups, inbox and Ready for review, command palette, accessibility pass. In parts:
  8a (terminal states), 8b (groups), 8b2 (git check, spend and the spend cap, the row menu), and
  - **8c**: account usage ([6.13](#613-account-usage)): Claude Code's status line wrapper, Codex plan limits
    (opt-in, unofficial), cloud and router cards, the warning at a threshold, and Claude's cost as a display-only
    estimate. The usage-provider extensions it leaves a seam for are planned in step 9.
  - **8d**: the inbox ([6.1](#61-model)): the "N need you" pill, Claude Code's permission previews from its tool
    hooks ([6.3](#63-claude-code)) with "Why:" from the classifier, snooze, undo, "N new", the inbox keys, the
    status-unknown hint, and each agent's waits checked against 6.1. Still no decision from Hangar (6.9 stays
    reserved) and nothing paused.
  - **8e**: the command palette (Tab actions, the `>` prefix), Ctrl+N, the focus toggle and the full
    accessibility pass.
- **9. Packs**, in two pull requests:
  - **9a**: the first-party packs (crew-core and the language packs that require it), pinned in one table,
    fetched with `npm pack`, checked against the pinned integrity before reading, the pack policy, `GET
    /api/packs`, the launcher's Packs choice (with the reason next to it for an agent that takes none) and the
    palette's pack entries, applied per session through agentic-bundle ([9](#9-packs-hangar-crew)).
  - **9b**: **usage-provider extensions** (`usage-provider/1`, [6.13](#613-account-usage)): the declaration in
    the pack policy, the runner, `prefs.providers`, the cards and the warning, the Usage extensions list in Account
    usage; with LiteLLM as the reference extension in hangar-crew's `crew-usage-litellm` pack.
- **10. `doctor`**, packaging smoke test from a packed tarball, in two pull requests:
  - **10a** (before any publishing): `doctor` and `status`; the package made publishable (`"private"` dropped;
    the npm name is `package.json`'s alone, `agent-hangar`); the pack smoke test (`scripts/pack-smoke.mjs`, in
    CI on Ubuntu, macOS and Windows) extended to the installed package end to end: `doctor --json` (no fail, no
    home path), `start`, sign-in with `open --print`, `GET /api/packs`, a session of a fake `claude` found on
    PATH, stop and close it, `stop`, drain the session host and see it exit, `npm uninstall`, and nothing
    written outside Hangar's folder or into the project. The Release workflow refuses a tag whose commit isn't
    on `main`; the README's "Release steps" put merge before tag.
  - **10b** (after the crew packages are live on npm): the pins, and the version commit.
  Release checklist: **fill in the pack
  integrities** in `src/packs/pins.ts` from the published 0.1.0 tarballs (`npm view <package>@0.1.0
  dist.integrity`, checked against a fresh `npm pack`), and check that `GET /api/packs` then shows each pack as
  verified. Run `test/agents/opencode-packs-offline.test.ts` against the pinned OpenCode binary
  (`AGENT_HANGAR_OPENCODE_BIN`). At the OpenCode 2 bump, **re-check `OPENCODE_CONFIG_DIR`** (it replaces the global
  folder there, so the pack folder would hide the person's own) and the background install's wait, before
  moving the pin ([9](#9-packs-hangar-crew)).

### Later (after v0.1)

- **Pack management** ([9](#9-packs-hangar-crew), "Pack management after v0.1"): defaults per global, project and
  group; the person's own packs with New pack; git, npm, local, Claude Code marketplace, Agent Skills and pi
  package sources as `PackSource` implementations; a pack's MCP servers only through Hangar's MCP gateway
  ([2.7](#27-where-the-later-services-live)). Each needs the maintainer's go-ahead.

### Mock elements and their step (client acceptance of the step 5 PR, 2026-12-31)

Every element of the 2026-12-30 mocks that step 5 doesn't build is listed here with the step that builds it, or
"not in v0.1" with the reason, so nothing is dropped silently. Step 5 already uses the mocks' words and shapes of
[6.1](#61-model) (◆ Needs you, ✓ Ready for review, ✕ Failed, ◌ Running, ○ Idle, ? Status unknown), **Review** in
Ready for review, and a confirmation for Close & remove.

**Where the mocks disagree with each other, this document decides** (settled 2026-12-31, after both client
passes): the attention words are those of [6.1](#61-model) everywhere, so **Running**, not "Working", and
**Status unknown**, not "Unknown". **Failed** is the attention of a session whose agent reported an error;
**Crashed** is the *session* status of one whose process ended abnormally (a non-zero exit or a signal), and the
dashboard shows the session status once a session has ended. Viewing never accepts: Ready-for-review items are
`acknowledged`, and `accepted` is kept for the v0.3 Review screen with its evidence ([6.1](#61-model)).

| Mock element | Step |
|---|---|
| Top-bar "N need you" pill | Done in 8d: sessions whose attention is Needs you, hidden ones included (the pill says how many are hidden); it opens the session of the oldest such item |
| Command preview and context line on permission items. Needs the `PreToolUse` hook (the `Notification` hook has only a message), which also gives `agentRequestId` for matching ([6.1](#61-model)). | Done in 8d ([6.3](#63-claude-code)): `PreToolUse` and `PostToolUse`, read-only, no decision |
| The "Why:" rationale on items | Done in 8d, on permission items: the classifier's tier and its reason in words (`riskReason`, [6.10](#610-risk-classifier)); text from the agent itself is never shown as a reason |
| Inbox keymap (`]` next, `⏎` open, `d` dismiss, `Esc`) | Done in 8d, with `[` previous; keys act only with focus in the inbox, never in the terminal or a field. The full accessibility pass: done in 8e ([6.14](#614-keyboard-and-accessibility)) |
| Undo toast after Dismiss / Review | Done in 8d: `POST /api/inbox/:id/reopen`, 8 s by the server's clock ([6.1](#61-model)) |
| `cols×rows` readout in the terminal header | Done in 8a |
| Model choice in the launcher | 7a (per adapter: each agent's own flag, in `src/agents/<kind>.ts`) |
| Spend cap in the launcher | 7a (the source per adapter, [6.12](#612-spend-as-reported-by-the-agent)); done in 8b2: the launcher field (OpenCode and pi; disabled with the reason for Claude Code and Codex), a stop at the cap (resumable) and the review item saying why, the resume basis; in the 8c follow-up it stays capped on Resume until the cap is raised, and Restart fresh counts from $0 (maintainer decision 2027-01-01). maintainer decision 2026-12-31: enforced only from spend the agent reports |
| Cost "as reported by agents" | 7a (recorded on the session); done in 8b2: shown on the session's header, labelled "as reported by <agent>" (Claude Code's figure, if one arrives, as its estimate at API list prices; Codex never in dollars); never estimated by Hangar |
| The "git clean" check in the launcher | Done in 8b2: read-only `git status --porcelain` in the cwd, 2 s limit, nothing the repository configures runs ([4.2](#42-launch)) |
| Snooze on inbox items | Done in 8d: 15 min, 1 h, or until the next turn; "N snoozed", and left out of "N need you" ([6.1](#61-model)) |
| "Install hooks" for unknown sessions | Not in v0.1: Hangar never edits the user's `~/.claude` or project settings ([6.3](#63-claude-code)); sessions it starts get hooks through `--settings`. An unknown session gets a "start it from Hangar to get its status" hint: done in 8d, on the "Status unknown" note |
| Last output and **Open full log** for a crashed session | Last output: done in 6 (the last 64 KiB, kept by the coordinator at exit, so it survives a reload and a coordinator restart; not when the host itself died). Full log: done in 8a (the last 256 KiB as plain text, [4.3](#43-close-stop-resume)) |
| The crash tip | Done in 8a, only from the exit code or signal (the mock's "tests in watch mode" tip would need the agent's output read as fact, which Hangar doesn't do) |
| Focus toggle (hide the sidebar and inbox) | Done in 8e: Alt+Z or the palette; a bar says so, with "N need you" ([6.14](#614-keyboard-and-accessibility)) |
| Terminal footer: "Typing on" (who has the size) and `cols×rows` | Done in 8a |
| The session row's and the header's ⋯ menus (rename, move to group, colour, remove) | The row's ⋯ menu: move to group done in 8b; rename, colour, hide and Close & remove done in 8b2. The header keeps its Stop and Close & remove buttons |
| The launcher's Group field | Done in 8b (automatic, a custom group, or a new one named there) |
| The New session dialog's pre-flight line ("✓ claude 2.1 found · ✓ hooks installed · ✓ folder exists · ✓ git clean") | Done in 10a without the version: "✓ <agent> found on PATH", "hooks are added at launch, for this session only" (Hangar installs nothing in the user's settings), "✓ Folder exists" and the git note. **The agent's version in the launcher: later**: it would have the coordinator run agent binaries (`--version`) outside a launch just for a label; `agent-hangar doctor` shows the versions |
| Custom groups: create, rename, colour, collapse, reorder, delete, and moving sessions by menu, keyboard and drag | Done in 8b ([2.2](#22-coordinator)). Selecting several sessions at once: not in v0.1 |
| The mocks' "other states" list (Starting, Lost, Status unknown, Crashed, ended sessions) | Done in 8a as state cards: crashed, exited and lost sessions, and first run. The first-run card lists the supported agents found on PATH (and the ones not found) since 10a, from `/api/agents`; Hangar never installs hooks into the user's settings ([6.3](#63-claude-code)), sessions it starts get them. "Plan coordinator stopped" comes with the plan board (v0.3); "Hangar isn't running" is the existing banner |
| Command palette Tab actions and the `>` command prefix | Done in 8e: Ctrl+K; Tab lists a session's actions, `>` the commands, each with its shortcut; Stop and Close & remove go through the session's own controls ([6.14](#614-keyboard-and-accessibility)) |
| Ctrl+N for New session | Done in 8e as **Alt+N**, with Ctrl+N where the browser passes it on (Chrome keeps it for a new window in a normal tab), and in the palette. No shortcut takes a key in the terminal; F6 leaves it ([6.14](#614-keyboard-and-accessibility)) |
| "1 new ↑" in the inbox when items arrive above the fold | Done in 8d: "N new ↑" or "↓", whichever way the new items are out of view (the inbox is oldest first, so usually ↓) |
| Install from a git URL (`npm install -g git+https://…#<sha>`) fails in npm's git-dependency prepare step (ENOTDIR), leaving a dangling global link (client acceptance B). Unsupported until then; try-it says so. Look at `prepack` and `files` first | 10 (packaging) |
| A "Lost connection to Hangar" banner | Done in 5; reconnecting with resync (backoff, `Last-Event-ID`, terminals reattach at their offset, input dropped while disconnected) done in 6 |
| **Restart fresh** for a crashed session (a new conversation in the same folder, [4.3](#43-close-stop-resume)) | Done in 8a, for any ended session |
| **Hide from sidebar** (a running session too: it keeps running, only the sidebar row goes; section 4.3) | Done in 8b2 (the row's ⋯ menu; "Show N hidden sessions" lists them) |
| The crash screen's reassurance line ("The worktree and conversation are safe…", with the last step saved) | Done in 8a, worded only from what Hangar knows (its folder and the stored conversation); no "last saved step", which only the agent knows |

### Follow-ups from the design review (2026-12-30)

Tracked here until each lands in the step named:

| Follow-up | Step |
|---|---|
| Move fallback attention detection (BEL/OSC parsing and its meaning) out of the session host into the coordinator; the host only streams bytes. Keeps meaning out of the process whose restart kills sessions. | 7b (done: 6.7) |
| Drop the tmux adopt backend from v0.1 (revisit after v0.1). | 3 |
| Drop Codex chain-notify from v0.1; document that our `-c notify` overrides the user's own for Hangar sessions. | 7a (done: 6.4, and the launcher warns) |
| Defer undoable project-level pack installs; v0.1 applies packs per session only and refuses agents that can't. | 9 |
| Host handshake: the challenge-response of [5.1](#51-host-protocol-v1-coordinator--session-host) is used on every platform (resolved; required on Windows because Node can't set a pipe DACL). | 3 |
| Hook liveness: no `SessionStart` (or the agent's first event) within N seconds of launch → `unknown` with "hooks may be broken". | Done in 5: a running session with no hook within 30 s stays `unknown`, is logged, gets a `hooks_silent` warning event, and its view's `hooksSilent` (persisted, so it survives a coordinator restart) shows "Status unknown: no Hangar hooks heard from this agent" in the dashboard |
| API capability negotiation for a cached, offline PWA: `/api` reports `HTTP_API_VERSION` and capabilities; the client checks before use. | Done in 4a (`/api/health` reports `protocol`; `/api/state`, behind the credential, `capabilities`); the SPA's check lands with the full dashboard in 8 |
| The CLI notices when the browser never exchanges the launch code (a confined Snap or Flatpak browser, [5.6](#56-dashboard-authentication)) and suggests `open --print`. 4a always prints that hint instead. | 8 (the SPA exists now; the CLI still always prints the `open --print` hint) |
| `agent-hangar stop` and `stop --logout` (revokes every credential; `CredentialStore.revokeAll` exists). | Done in 4b |
| A version field in the hook-ingress body and in SSE events. | Done in 2 (`src/protocol/events.ts`); used in 5 |
| A push outbox (queued notifications with retry) for the v0.2 phone app. | v0.2 |
| A fake agent that emits hooks like a real one, for end-to-end tests. | Done in 5: `test/coordinator/fixtures/fake-agent.mjs` reports through the real `notify`, with Claude's parser |
| A browser-level UI test (Playwright against the built SPA); also checks the CSP against xterm.js style injection. | Done in 5: `test/ui` (`npm run test:ui`, the `ui` CI job). xterm.js does inject `<style>` elements, so they get the page's nonce (L6); the test checks for no CSP violations. More views in 8 |
| Spike: check whether Claude Code subagents share the parent's `session_id` in hook payloads (affects the child-attribution rules in [2.7](#27-where-the-later-services-live)). Needs a logged-in agent; not answerable in 1.5's credential-free CI. | Needs a logged-in agent: with the recordings (5 / 7) |
| Record the payloads that need a model turn (Claude `Stop`/`Notification` and the subagent `session_id`; Codex `notify`, OpenCode and pi once they are in scope) as fixtures. **maintainer decision (2026-12-30): approved, by hand, under all of these conditions.** (1) A throwaway account used only for this, never the maintainer's own login or any shared account; the maintainer creates it and logs in, and Hangar's agents never handle its credentials, which go nowhere in the repo, logs, notes or commits. (2) An empty temporary project and synthetic prompts only ("say hi", "create hello.txt"). (3) A scrubber that redacts the real username, home directory, hostnames, absolute paths, emails and model output (`message`, `last_assistant_message`, any transcript text), on top of the temp-dir scrub. (4) A CI check over `test/fixtures` that fails on any remaining absolute path, email, hostname-like string or unscrubbed model text. (5) Fixtures are written only by the extract script, never edited by hand; each fixture's README entry records the agent version, the OS and that it was recorded by hand. The scrubber and the CI check come first, in the step that records (5 or 7). The maintainer, or someone they choose, runs the capture on their machine with a short, exact script from that PR and hands back the raw logs for the extract script. | 5 / 7 |
| **maintainer request (2026-12-30): a "Try it" checklist**, `docs/try-it.md`, in the step 5 PR, linked from the README and that PR's body, so the maintainer can run Hangar on their own machine. Plain language, numbered steps, under one screen per section, each saying what you should see and what to do if you don't. Covers: before you start (supported OS, Node version, Claude Code installed and logged in, rough time); install **without npm publishing** (clone, `npm ci`, `npm run build`, `npm link`, or the `npm pack` tarball from the PR's CI artifact; one command per line, Windows variants); a throwaway empty folder only; the test path (start, open the launch link, launch Claude Code, a harmless prompt that asks permission such as "create hello.txt", see it in the inbox, approve, see it continue, deny one, close and reopen the tab and find the session still there, stop it); what Hangar writes and where, how to stop it, and how to uninstall and remove every file; how to report a problem (version, OS, `agent-hangar doctor` once step 10 exists, the log path, and a reminder to check for personal paths first). Optional and separate: the hand-recording capture script, under all five conditions of the row above. It describes only what that step ships, and says so where something doesn't work yet. No secrets or personal details in examples. | Done in 5: [try-it.md](try-it.md). The capture script waits for the step that records |
| Host-side defence in depth on Windows (security review of the step 3a PR): the host refuses a `.cmd`/`.bat` argv containing cmd metacharacters, even though [10](#10-platform-notes) makes the adapter responsible for this. | Done in 5 (`src/host/server.ts`, test on a simulated win32 host) |
| Check Claude's hooks in the interactive TUI, not only `claude -p` (the spike saw only print mode). | Needs a logged-in agent: the maintainer's try-it run, or the recordings (5 / 7) |
| Test the Windows Claude hook encoder (Git Bash single quotes, inferred in 1.5) with real hooks and paths containing spaces (`C:\Program Files\nodejs`), `'`, `$`, `%` and non-ASCII, before dropping the `$`/backtick refusal. Also Windows without Git, the replay boundary (7), Codex `notify`, OpenCode and pi, still open from 1.5. | 5 / 7 |
| On each upstream `node-pty` release, check whether it ships working Linux prebuilds (installs with no build tools) and a macOS `spawn-helper` with mode 755. When it does, switch back to it: a one-line dependency change behind the host's backend interface (maintainer condition, 2026-12-30). Rerun `spike-pty` with the new version to check. | ongoing, from 3 |
| Ship `npm-shrinkwrap.json` and pin `node-addon-api` exactly (a lockfile doesn't reach `npx` users); a clear load-failure error and `doctor` check for platforms without a prebuild. See the [PTY spike](spikes/pty.md#supply-chain). Done in 3a; the `doctor` check in 10a, which reuses `ptyLoadFailureMessage`. | 3 / 10 |
| Code and tests for the conversation-ID validators and the per-target hook command encoders ([6.11](#611-conversation-references-are-untrusted), [10](#10-platform-notes)). | 5 / 7 |
| Pin GitHub Actions to commit SHAs instead of `@v5` tags. Not done in PR #1: this session's GitHub access is limited to our own repositories, so it can't look up the upstream SHAs; do it with Dependabot (or a session that can read `actions/*`). | 2 |
| Align with `hangar-plan/1` once hangar-crew's review settles: a `.hangar/runs/<plan-id>.jsonl` reader, interventions and decisions, per-task assignees and worktrees, the approval digest, and an undo mechanism. | v0.3 |

## 15. Open questions and dependencies

| Item | Owner | Status |
|---|---|---|
| crew-core and `docs/plan-format.md` (`hangar-plan/1`) are in hangar-crew PR #1, not yet merged. Delivery step 9 needs crew-core on `main` (or a published version) to pin. | maintainer (merge) | Merged: the four packs are on hangar-crew's `main`. Source packages agreed (2027-01-01): hangar-crew's release also publishes each pack's source as `@myszon01/<pack>`, the names 9a pins (hangar-crew PR #21, open). Step 10 fills in the integrities from those |
| npm name: unscoped `agent-hangar` for v0.1 (unclaimed: registry 404 on 2026-12-30). `private: true` is gone since 10a; publishing is a maintainer action (README → Releasing). | maintainer | With the first release |
| Auth on by default on loopback (L3) departs from the brief's default. | maintainer | Decided here (security design); the maintainer can overrule |
| Codex approval events: confirm whether the pinned Codex version offers a hook richer than `notify` + OSC 9. | maintainer | Answered in 6.4: 0.180.0 has lifecycle hooks, but they run shell strings and need trusting, so approval waits come from `tui.notifications` (7b) |
| OpenCode and pi event names drift between versions; pin tested versions per adapter. | maintainer | Pinned in 6.5 and 6.6 (opencode-ai 1.19.6, pi 0.73.1), with contract tests on synthetic fixtures; recorded fixtures wait for the maintainer's capture |
