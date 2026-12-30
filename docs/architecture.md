# Agent Hangar architecture

Status: draft for v0.1, written 2026-12-30. Owner: CTO. Changes go through pull requests.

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

Decisions already made by the Founder (not reopened here): Node >= 24, TypeScript, ESM; a React + Vite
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
| Reconnect and resync (terminal WS and SSE) | Pack picker per group/session, third-party pack import, v0.3 |
| Command palette | Worktree per session, split view, templates, v0.3 |
| Windows support | |
| Loading crew-core role packs from hangar-crew | |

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
| `agent-hangar` / `agent-hangar start` | Starts the coordinator in the foreground (or attaches to a running one), starts the session host if none is running, prints and opens the dashboard URL. |
| `agent-hangar notify <agent>:<event>` | The hook entry point. Reads the session from the environment, posts one event, exits 0. Never prints to stdout. See [6.2](#62-the-notify-cli). |
| `agent-hangar host` | Runs the session host daemon (normally started by the coordinator, detached). |
| `agent-hangar status` | Reads the discovery file and reports whether the coordinator and host are up. |
| `agent-hangar stop` | Stops the coordinator; with `--all`, also asks the host to end every session (confirmation required). |
| `agent-hangar doctor` | Checks node-pty loads, agents are on PATH and their versions, state directory permissions. |

The CLI starts fast: `notify` must not load the coordinator, React, or node-pty. It is a separate entry module
with only `node:` imports.

### 2.2 Coordinator

A standalone Node process using `node:http` and `ws` (no Express). It owns:

- **Session registry**: the dashboard's view of each session (name, cwd, agent kind, status, group, colour,
  conversation reference, attention). It is projected to the browser through an allowlist of fields (see
  [3](#3-identities)); PIDs, pipe paths, hook tokens and conversation file paths stay server-side.
- **Launch**: validates the request, canonicalises cwd, resolves the agent executable, builds the argument array
  and environment through the agent adapter (hook injection included), and asks the host to spawn.
- **Groups**: automatic cwd buckets plus durable custom groups, with pure model functions shared with the SPA
  (so keyboard and drag-and-drop follow the same rules). Writes carry a revision number; a stale revision gets
  `409` instead of silently overwriting another window.
- **Attention**: ingests hook events and fallback signals, keeps one attention state per session, and publishes
  changes on SSE.
- **Settings and persistence**: atomic JSON files in the state directory.
- **Discovery**: writes `coordinator.json` (port, pid, protocol version, start time) so the CLI, hooks and a second
  `agent-hangar` invocation find it.
- **Auth**: the dashboard token and per-session hook tokens (see [11](#11-threat-model)).

The coordinator holds no terminal process. If it crashes or is upgraded, sessions keep running in the host and
it re-adopts them on start.

### 2.3 Session host (PTY daemon)

A small, long-lived daemon that owns the agent processes and their PTYs. It is deliberately dumb: spawn, list,
attach, write, resize, signal, and an output ring buffer per session. It does not know about groups, agents or
the dashboard. Keeping it small makes it rarely need restarting, which is what lets sessions survive coordinator
upgrades.

- **Backend interface** (`HostBackend`): `spawn`, `list`, `write`, `resize`, `kill`, `onData`, `onExit`.
  Two implementations:
  - `pty`: node-pty with prebuilt binaries; ConPTY on Windows 10 1809+ (no winpty).
  - `tmux` (optional, adopt-only in v0.1): lists sessions on a user-chosen tmux socket and attaches to one
    through a node-pty running `tmux attach` on a grouped session. Never required, never the default.
- **Ring buffer**: the last N bytes of output per session (default 2 MiB, configurable), each chunk tagged with a
  monotonically increasing byte offset. Used for reconnect ([7](#7-reconnect-and-resync)).
- **Fallback attention detector**: scans the output stream for BEL outside escape sequences and for
  OSC 9 / OSC 777 notifications, and reports them as low-confidence signals ([6.7](#67-fallback-bell-and-osc)).
- **One writer at a time** is not enforced by the host (several viewers may type, as in tmux); the coordinator
  applies the read-only switch before input reaches the host.

The host is started by the coordinator as a detached process (`spawn` with `detached: true`, stdio to a log file,
`unref()`). Only one host runs per user and state directory; the IPC endpoint doubles as the lock.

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

## 3. Identities

Kept separate on purpose (from the brief):

| Identity | Example | Who sees it |
|---|---|---|
| Session ID | `s_01JH…` (ULID) | Everyone; the stable dashboard identity |
| Host target | `{ backend: 'pty', hostId: 'h_…' }` or `{ backend: 'tmux', socket, session }` | Coordinator and host only |
| Conversation reference | Claude session ID, Codex thread ID, OpenCode session ID, pi session file | Coordinator only (used for resume); the SPA gets `resumable: true` |
| Group ID / cwd bucket | `g_…` / canonical cwd | Everyone |
| Hook token | 32 random bytes, base64url | Agent process env and coordinator memory only |
| Principal | `local-owner` | Coordinator |

The browser receives a `SessionView` built by an allowlist projection (name, cwd, kind, status, attention, group,
colour, resumable, createdAt, recreatedFromId). A unit test asserts that adding a field to the registry record
does not leak it.

## 4. Process model and lifecycle

### 4.1 Start

1. `agent-hangar start` reads `coordinator.json`. If a coordinator answers `GET /api/health` with a matching
   protocol version, it opens the dashboard and exits.
2. Otherwise it binds `127.0.0.1` on the persisted port (default 4317), falling back to an OS-chosen port if
   taken (the dashboard origin then changes; server-side groups make that harmless).
3. It connects to the host endpoint; if nothing answers, it starts `agent-hangar host` detached and retries
   with backoff for up to 5 s.
4. It runs **adoption**: `host.list()` returns live sessions; each is matched to persisted metadata by host ID.
   Live sessions with metadata are re-registered; live sessions without metadata are shown as "unknown
   session" (adoptable, never killed automatically); metadata without a live session becomes a dead session
   that can be resumed.
5. It writes `coordinator.json` atomically and opens `http://127.0.0.1:<port>/#token=<dashboard-token>`.

### 4.2 Launch

```txt
POST /api/sessions {kind, cwd, name?, groupId?, args?}
 → validate (types, lengths, kind allowlist)
 → canonicalise cwd (realpath.native; must exist and be a directory)
 → adapter.detect(): resolve executable on PATH (PATHEXT on Windows), cache version
 → create session dir, hook token, adapter.buildLaunch() → argv[], env, hook files
 → host.spawn({argv, cwd, env, cols, rows})
 → registry.add + persist + SSE session.created
 → 201 {session: SessionView}
```

Errors are returned as `{error: {code, message}}` with an actionable message (`agent_not_found`,
`cwd_not_found`, `spawn_failed`), and nothing is registered.

### 4.3 Close, stop, resume

Wording follows the UX review:

- **Hide**: dashboard-only; the session keeps running.
- **Stop agent**: the coordinator asks the host to end the process tree (SIGHUP then SIGTERM then SIGKILL after
  timeouts on Unix; ConPTY close then process-tree kill on Windows). Metadata stays; the session is resumable if
  a conversation reference was reported.
- **Close & remove**: stop, then delete metadata and the session directory (confirmation in the UI).
- **Resume**: spawns the agent again with `adapter.resumeArgs(ref)` in the same cwd, new host target, same session
  ID, and `recreatedFromId` kept for lineage. Never silently starts a fresh conversation: no reference means no
  Resume button.

A termination failure leaves the session in place with the error shown. The host never signals PID 0 or a
negative PID, and only signals processes it spawned.

## 5. Protocols

All protocol versions live in `src/protocol/` and are imported by the coordinator, host, CLI and SPA. Every
payload that crosses a process boundary is validated by hand-written validators in that module (no runtime
schema library in v0.1, to keep the `notify` path tiny); types are derived from the same module.

### 5.1 Host protocol v1 (coordinator ⇄ session host)

- **Transport**: Unix domain socket at `<runtime-dir>/host.sock` (mode `0600`, directory `0700`) on macOS and
  Linux; named pipe `\\.\pipe\agent-hangar-<random>-host` on Windows, with the random part kept in the
  state directory.
- **Framing**: length-prefixed frames: 4-byte big-endian length, 1-byte type (`0x01` JSON, `0x02` binary
  output), payload. Max frame 1 MiB.
- **Handshake**: `{"t":"hello","protocol":"agent-hangar.host.v1","role":"coordinator","proof":…}` → host replies
  with its version, `hostInstanceId` and its own proof. Both proofs are HMACs over a fresh nonce with the host
  secret (32 random bytes in `<state>/tokens/host`, `0600`), so neither side sends the secret itself. A client
  that fails the handshake is disconnected. Mismatched major version: the coordinator refuses and tells the user to run
  `agent-hangar stop --all` or keep the old version until sessions end.
- **Requests** (JSON, correlated by `id`): `spawn`, `list`, `write`, `resize`, `kill`, `attach`
  (`{hostId, fromOffset}`), `detach`.
- **Events**: `data` (binary frame: `hostId`, `offset`, bytes), `exit` (`hostId`, `exitCode`, `signal`),
  `bell` / `osc-notify` (fallback attention).
- **Backpressure**: the host pauses the PTY (`pty.pause()`) when a subscriber's socket buffer exceeds a high-water
  mark and resumes below the low-water mark; a subscriber that stays above the limit for 10 s is dropped and
  must re-attach from an offset.

### 5.2 HTTP JSON (dashboard ⇄ coordinator)

All routes are under `/api`, require auth (except `/api/health` and `/api/auth/session`), accept and return
`application/json`, and limit request bodies to 64 KiB.

| Method and route | Purpose |
|---|---|
| `GET /api/health` | `{ok, protocol, version}`; no auth, no state |
| `POST /api/auth/session` | Exchanges the dashboard token for a session cookie |
| `GET /api/state` | Sessions, groups (with revision), attention, settings, capabilities, `eventsSeq` |
| `POST /api/sessions` | Launch |
| `PATCH /api/sessions/:id` | Rename, colour, group move |
| `POST /api/sessions/:id/stop` · `/resume` · `/attention/ack` | Lifecycle and attention actions |
| `DELETE /api/sessions/:id` | Close & remove |
| `GET /api/agents` | Detected agents and versions |
| `GET /api/fs/dirs?path=&q=` | Launcher directory browsing (directories only, no file contents) |
| `PUT /api/groups` | Replace the group model with `If-Match: <revision>` |
| `PATCH /api/settings` | Settings, including the terminal read-only switch |
| `POST /api/hooks/:sessionId` | Hook ingress from `notify` (hook token auth, not cookie) |
| `GET /api/packs` | Loaded packs (crew-core) |

### 5.3 SSE `/api/events`

Small lifecycle events, not terminal bytes. Each event has a coordinator-wide `id` (monotonic integer for this
coordinator instance) and the `instanceId` it belongs to:

`session.created | session.updated | session.exited | session.removed | attention.changed | groups.changed |
settings.changed | packs.changed | reset`

The coordinator keeps the last 1,000 events in memory. On reconnect the client sends `Last-Event-ID`; if the ID
is from another instance or older than the buffer, the server sends a single `reset` and the client refetches
`/api/state`. The client uses `fetch` streaming (not `EventSource`) so it can send headers and control retries.

### 5.4 Terminal WebSocket `/api/sessions/:id/terminal`

- **Subprotocol**: `agent-hangar.terminal.v1`; the server refuses an upgrade without it.
- **Server → client**: binary frames are raw terminal output. JSON text frames are control:
  `{"type":"hello","offset":n,"cols":c,"rows":r,"readOnly":bool}`, `{"type":"replay-start","from":n}`,
  `{"type":"replay-end","offset":n}`, `{"type":"gap","from":n,"to":m}` (requested offset fell out of the ring
  buffer), `{"type":"exit","code":n}`.
- **Client → server** (text frames only): `{"type":"input","data":"…"}` (max 8,192 UTF-8 bytes),
  `{"type":"resize","cols":120,"rows":40}` (cols 2–500, rows 1–200), `{"type":"resume","offset":n}`.
  Unknown types, extra keys, prototype keys (`__proto__`, `constructor`, `prototype`) and oversized frames are
  rejected and the socket is closed with code 1008.
- **Read-only**: when the session or global switch is read-only, input frames are dropped and counted, never
  forwarded.

### 5.5 Hook ingress

`POST /api/hooks/:sessionId` with `Authorization: Bearer <hook-token>` and body
`{"agent":"claude","event":"notification","payload":{…}}` (max 64 KiB). The coordinator compares the token in
constant time against the session's token, hands the payload to the adapter's `parseHook`, and answers `204`.
The payload is untrusted text: it is bounded, stripped of control characters and only ever rendered as text.

## 6. Attention and the hook flow per agent

### 6.1 Model

Each session has one attention state, derived from the latest signal:

| State | Meaning | Shape and word in the UI |
|---|---|---|
| `needs-permission` | Agent is waiting for a permission decision in its TUI | ◆ Needs you |
| `needs-input` | Agent asked a question or is idle waiting for a prompt after asking | ◆ Needs you |
| `done` | Turn finished; result ready for review | ✓ Done |
| `error` | Agent reported an error or exited non-zero | ✕ Failed |
| `running` | Prompt submitted / tool running | ring, Running |
| `idle` | Nothing pending | ○ Idle |
| `unknown` | No hooks installed (adopted tmux session, unsupported version) | ? Status unknown |

Signals carry `source: 'hook' | 'fallback'`. A hook signal always wins over a fallback one. Acknowledging
(selecting the session, or the inbox action) moves `done` to `idle`; `needs-*` clears only when the next hook
says the agent moved on (`running`, `done`), because the decision itself happens in the agent's TUI. The inbox
is a list over sessions in `needs-*`, `done` and `error`, oldest first.

The attention marker is not the decision UI: in v0.1 the user answers permission prompts in the real terminal.

### 6.2 The `notify` CLI

```txt
agent-hangar notify <agent>:<event> [json-arg]
```

- Reads `AGENT_HANGAR_SESSION_ID`, `AGENT_HANGAR_URL` (e.g. `http://127.0.0.1:4317`) and
  `AGENT_HANGAR_HOOK_TOKEN` from the environment set at launch. If any is missing, exits 0 immediately: this is
  how hooks stay harmless in sessions Hangar didn't start.
- Reads the payload from stdin (Claude Code, OpenCode plugin) or the last argv (Codex), up to 64 KiB; extra input
  is discarded.
- Posts once with a 750 ms total timeout. On any error (refused, timeout, non-2xx) exits 0 silently.
- Never writes to stdout (Claude Code treats stdout of some hooks as context or decisions) and never to stderr
  unless `AGENT_HANGAR_DEBUG=1`.
- Never blocks the agent's decision: it doesn't return hook decisions or exit 2.
- Starts in under ~60 ms: only `node:` built-ins and the protocol module.

The hook command is written as an absolute path to the running Node binary plus the CLI script
(`"<node>" "<…>/dist/cli/notify.js"`), so it works when `agent-hangar` is run through `npx` and isn't on PATH.

### 6.3 Claude Code

Injected with `claude --settings <session-dir>/claude-settings.json`. Settings passed this way are merged with
the user's own settings, so their hooks keep running; ours are additive.

| Hook event | Our event | Attention |
|---|---|---|
| `SessionStart` | `claude:session-start` | records `session_id` as the conversation reference; `idle` |
| `UserPromptSubmit` | `claude:prompt` | `running` |
| `Notification` (matcher `permission_prompt`) | `claude:permission` | `needs-permission` |
| `Notification` (matcher `idle_prompt`) | `claude:idle` | `needs-input` |
| `Stop` | `claude:stop` | `done` |
| `SessionEnd` | `claude:session-end` | `idle` / exited |

Resume: `claude --resume <session_id>`. The hook JSON on stdin carries `session_id`, `cwd` and
`hook_event_name`; the adapter reads only those and the notification `message` (bounded).

### 6.4 Codex

Injected with `codex -c 'notify=["<node>","<…>/notify.js","codex:notify"]'`. Codex runs the `notify` program
with a JSON argument (`type: "agent-turn-complete"`, thread ID, last assistant message) at the end of each turn.

- `agent-turn-complete` → `done`, and the thread ID becomes the conversation reference (`codex resume <id>`).
- Codex's `notify` doesn't fire on approval requests in the versions we know. Permission waits therefore come
  from the fallback: we also set `-c tui.notifications=true` so the Codex TUI emits a terminal notification
  (OSC 9) when it needs approval, which the host detects. This is still deterministic (emitted by Codex's code,
  not the model) but carries less detail. If a pinned Codex version offers a richer hook, the adapter switches
  to it.
- `-c notify=…` replaces a user's own `notify` setting for that session. The adapter reads the user's
  `~/.codex/config.toml` (or `$CODEX_HOME`), and if a `notify` is set there, passes it to our CLI as
  `AGENT_HANGAR_CHAIN_NOTIFY` (JSON argv) so `notify` runs it after posting. Their program is run with an
  argument array, never a shell.

### 6.5 OpenCode

OpenCode loads plugins from config. The adapter writes `<session-dir>/opencode/hangar-plugin.js` and a config
file that lists it, and points OpenCode at it with the `OPENCODE_CONFIG` environment variable (merged with the
user's global and project config). The plugin subscribes to OpenCode events and spawns our `notify` CLI with
the event JSON on stdin:

| OpenCode event | Our event | Attention |
|---|---|---|
| `session.created` / `session.updated` | `opencode:session` | conversation reference (session ID) |
| `permission.updated` (asked) | `opencode:permission` | `needs-permission` |
| `session.idle` | `opencode:idle` | `done` |
| `session.error` | `opencode:error` | `error` |

The plugin is fire-and-forget (`spawn` with `detached`, no await on the result) so it can't slow the agent.
Event names are checked against the pinned OpenCode version in the adapter's tests; OpenCode has renamed events
before.

### 6.6 pi

pi loads TypeScript extensions; the adapter passes `--extension <session-dir>/pi/hangar-extension.ts`. The
extension listens to pi's lifecycle events (`session_start`, `agent_start`, `agent_end`) and to events from the
permission and ask-user extensions when present, and spawns `notify` the same way as the OpenCode plugin.

- `agent_start` → `running`; `agent_end` → `done`; `session_start` → conversation reference (session file,
  kept server-side).
- pi has no built-in permission prompt. If `@gotgenes/pi-permission-system` or `pi-ask-user` is installed, their
  prompt events map to `needs-permission` / `needs-input`. Without them, pi's own `agent_end` is the only signal
  besides the fallback.
- Child agents (pi-subagents) must not overwrite the top-level conversation reference: the extension only
  reports `session_start` for the top-level session, and the coordinator ignores a reference change after the
  first unless the event says it's a deliberate new session.

### 6.7 Fallback: bell and OSC

The host scans PTY output with a small state machine (not regexes over text): BEL (`0x07`) outside any escape
sequence, `OSC 9 ; <text> ST` and `OSC 777 ; notify ; <title> ; <body> ST`. These raise a
`source: 'fallback'` signal → `needs-input` with the bounded text, unless a hook signal arrived in the last 2 s.
We don't scrape screen contents for prompts.

### 6.8 Hook flow (sequence)

```txt
Agent (e.g. Claude Code)          notify CLI                   Coordinator              Dashboard
   | Notification(permission_prompt) |                             |                        |
   |---- runs hook, JSON on stdin --->|                             |                        |
   |                                  |-- POST /api/hooks/:id ----->|                        |
   |                                  |   Bearer <hook token>       |-- adapter.parseHook    |
   |                                  |<---------- 204 -------------|-- attention: needs-permission
   |<---- exit 0, no output ----------|                             |-- SSE attention.changed ->|
   |                                  |                             |                        |-- inbox row ◆
   |  (user answers in the terminal; next hook UserPromptSubmit/Stop moves state on)          |
```

If the coordinator is down, `notify` gets a connection refusal in a few milliseconds and exits 0; the agent is
unaffected and the state is corrected on the next hook after the coordinator is back.

## 7. Reconnect and resync

The rule: **never replay human keystrokes**. Output can be replayed; input cannot.

- **Terminal WS**: the client tracks the last output `offset` it rendered. On disconnect it shows a
  "Reconnecting…" overlay and makes input read-only locally (keystrokes typed while disconnected are dropped
  with a visible note, not queued). It reconnects with exponential backoff (250 ms doubling to 10 s, with
  jitter) and sends `{"type":"resume","offset":n}`. The server replays from the ring buffer (`replay-start` …
  `replay-end`) and continues live. If the offset is gone, it sends `gap`; the client resets the terminal and
  replays the whole buffer, which agent TUIs then repaint on the next resize (the client sends one after
  replay).
- **SSE**: `Last-Event-ID` resume or `reset` → refetch `/api/state` (see [5.3](#53-sse-apievents)).
- **Coordinator restart**: the SPA sees both streams drop, polls `/api/health`, re-authenticates with its
  cookie, refetches state, and reattaches terminals with their offsets. Host offsets are per host target, so
  they survive a coordinator restart.
- **Host restart** (crash or upgrade): processes die with it (the PTY master closes). Metadata remains;
  sessions show as exited and resumable where a conversation reference exists.

## 8. Persistence and configuration

### 8.1 Directories

| | Linux | macOS | Windows |
|---|---|---|---|
| State | `$XDG_STATE_HOME/agent-hangar` or `~/.local/state/agent-hangar` | `~/Library/Application Support/agent-hangar` | `%LOCALAPPDATA%\agent-hangar` |
| Runtime | `$XDG_RUNTIME_DIR/agent-hangar` or `<state>/run` | `<state>/run` | `<state>\run` (logs and locks; IPC uses named pipes) |
| Config | `$XDG_CONFIG_HOME/agent-hangar` or `~/.config/agent-hangar` | `<state>` | `%APPDATA%\agent-hangar` |

`AGENT_HANGAR_HOME` overrides all of them (one directory with `state/`, `run/`, `config/`). Tests and
development always set it, so they never touch a user's live coordinator. Unix socket paths are limited to
about 104 bytes, so when the runtime path is too long we fall back to a short directory under `os.tmpdir()` named
by a hash of the state path, created `0700`.

### 8.2 Files

`coordinator.json` (discovery), `sessions.json`, `groups.json`, `settings.json`, `tokens/dashboard` and `tokens/host` (`0600`),
`sessions/<id>/` (hook config files), `logs/`. Each JSON file has a `schemaVersion`. Writes are atomic (write to
`<file>.<pid>.tmp`, `fsync`, rename; on Windows retry the rename on `EPERM`/`EBUSY` for up to 1 s). Readers
sanitise: unknown keys dropped, wrong types replaced by defaults, oversized files (> 5 MiB) refused with a
backup kept as `<file>.corrupt-<time>`.

### 8.3 Settings layers

Defaults → user config (`config/settings.json`) → project config (none in v0.1) → CLI flags. Security-relevant
settings (bind address, auth) are user-config or flag only.

| Setting | Default |
|---|---|
| Bind | `127.0.0.1`, port 4317 (fallback to a free port) |
| Auth | On (dashboard token + cookie; see [11](#11-threat-model)) |
| Terminal writable | On (read-only switch per session and global) |
| Ring buffer | 2 MiB per session |
| Max sessions | 50 |
| Browser, remote, MCP gateway | Off and not available in v0.1 |

## 9. Packs (Hangar Crew)

Prompts, roles and skills are not part of this repository. They come from **Hangar Crew**
(`myszon01/hangar-crew`) as packs. A pack is an agentic-bundle harness in its own folder
(`packs/<name>/` in hangar-crew): `bundle.json` (name, version, `hangar-pack` keyword, targets), `AGENTS.md`,
`agents/`, `commands/`, `skills/` and `mcp.json`. Packs are published as npm packages or used as local folders.

v0.1 loads the **crew-core** pack (planner, tester, developer and reviewer roles; `/plan` and `/build`; the
`hangar-plan` skill):

- **Source**: an npm package or a local folder (development), resolved from a pinned version in our config,
  never "latest" at runtime.
- **Load**: read `bundle.json`, list skills/commands/agents with their names and descriptions, list every
  executable part (skill `scripts/`, hooks, MCP servers), compute a content hash, and expose all of it at
  `GET /api/packs` (shown in the palette and the launcher).
- **Apply**: at launch, if the user ticks "crew-core" in the launcher, Hangar applies the pack to that session
  through agentic-bundle's library: per session where the agent supports it (e.g. a session-scoped
  `--settings` / config directory), otherwise as a project install that is recorded and can be undone.
- **Trust**: v0.1 refuses any pack that declares hooks or MCP servers (crew-core's `mcp.json` is empty). Skill
  scripts (crew-core's `check-plan.mjs`, `run-phase.mjs`, `worktree.mjs`) are helpers that the agent runs
  through its own tool permissions, not code Hangar runs; v0.1 allows them only for first-party packs pinned by
  version and hash, and lists them in the UI. Third-party packs, and the review-and-approve flow for anything
  that runs code, are v0.3.

**Plan and task format**: owned by hangar-crew, [`docs/plan-format.md`](https://github.com/myszon01/hangar-crew/blob/main/docs/plan-format.md),
format id **`hangar-plan/1`**: one Markdown file (by convention `.hangar/plans/<plan-id>.md`) holding exactly
one `json hangar-plan` fenced block, which is the plan. Agent Hangar is a *reader* and, from v0.3, a *runner* of
that format; it defines no format of its own. In v0.1 nothing reads plans. Sessions only reserve an optional
`taskRef` of the form `<plan-id>#T<n>`, which is how the v0.3 plan board will tag a session with its task. The
v0.3 runner must follow the format's rules: red and green proven only by exit codes from runs the runner makes
itself, at most 3 review rounds, one writer per worktree, and the reference checker (`check-plan.mjs`) used in
tests.

## 10. Platform notes

**All platforms**: node-pty with its prebuilt binaries (no compiler needed for supported Node versions; if a
prebuild is missing, `doctor` explains the fallback build requirements). Argument arrays only. Paths are
canonicalised with `fs.realpath.native` before comparison.

**Linux and macOS**: process groups — the host spawns each agent as a session leader (node-pty does this) and
signals the group. macOS: node-pty's `spawn-helper` must keep its executable bit after `npm install`; `doctor`
checks it.

**Windows**:

- ConPTY via node-pty (Windows 10 1809+ / Windows Server 2019+). winpty is not supported.
- Agents installed through npm are `.cmd` shims (`claude.cmd`, `codex.cmd`). ConPTY's `CreateProcess` can't
  run a `.cmd` directly. The adapter resolves the shim to the underlying Node script where the shim follows npm's
  standard layout and runs `node <script>`; otherwise it falls back to `cmd.exe /d /s /c` with arguments quoted
  by a single, tested quoting function (cmd's metacharacters escaped). Native `.exe` agents are spawned
  directly.
- `PATHEXT` and case-insensitive path comparison; drive-letter normalisation.
- Process-tree termination: node-pty `kill()` then `taskkill /T /F /PID <pid>` as a last resort.
- Named pipes instead of Unix sockets, authenticated by the host handshake secret (Node cannot set a pipe DACL); no file modes, so the token files are created in
  `%LOCALAPPDATA%` (per-user ACL by default).
- Hook commands are written with `"<node.exe>" "<notify.js>"` quoting suitable for each agent's config format;
  this is the most likely source of Windows bugs and gets its own tests.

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
| L1 | A malicious website sends requests to the coordinator (CSRF) or opens the terminal WebSocket (cross-site WebSocket hijacking) | Every request needs auth; the session cookie is `HttpOnly; SameSite=Strict; Path=/`; state-changing routes require `Content-Type: application/json` (forces a CORS preflight, which we never approve) and an `Origin` that equals our own origin; WS upgrades require that `Origin` and the subprotocol. No CORS headers are ever sent. |
| L2 | DNS rebinding: `evil.example` resolves to `127.0.0.1` and becomes same-origin | `Host` header must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`; anything else gets `421`. Cookies are host-bound, so a rebound origin has none. |
| L3 | **Another local user** connects to the loopback port and types into a terminal | Auth is **on by default**, also on loopback. This departs from the brief's original default (auth off): loopback TCP is reachable by every user on the machine. The dashboard token is 32 random bytes, stored `0600` (per-user ACL on Windows), and reaches the browser only in the URL fragment (`#token=`), which isn't sent to the server or written to logs; the SPA exchanges it for the cookie and removes it from the address bar. |
| L4 | Another local user connects to the host IPC endpoint | Unix socket in a `0700` directory, socket `0600`, and the first frame must be the handshake from a client that can read the `0600` host secret file in the state directory (Node has no portable peer-credential API, so we rely on file permissions); on Windows, Node can't set a named pipe's DACL, so the same handshake secret is the control there, and the pipe name carries a random suffix stored in the user's state directory. The coordinator refuses a host that can't prove it holds the secret (prevents squatting). |
| L5 | Forged hook events (from another session or user) mark a session "done" or "needs permission" | Per-session hook token, compared in constant time; the session ID in the URL must match the token's session. Tokens live in the agent's environment only, never on disk or in the hook config files. Hook payloads never trigger actions, only attention state. |
| L6 | Terminal output attacks the dashboard: escape sequences that write the clipboard (OSC 52), set misleading titles, or produce links to dangerous schemes; HTML in titles or hook text | xterm.js renders into canvas/DOM text, never HTML. OSC 52 clipboard read disabled; clipboard write needs a user gesture setting (off by default). Links open only for `http(s):` with `noopener`, after showing the target. Titles and hook text are plain text, bounded and stripped of control characters. |
| L7 | Path tricks in the launcher (`..`, symlinks, UNC paths, device names) | cwd canonicalised with `realpath.native`; must be an existing directory; Windows device paths (`\\.\`, `\\?\`) and UNC paths refused in v0.1; directory listing returns names only. |
| L8 | Command injection through names, cwd or args | Argument arrays only; the one Windows `cmd.exe` fallback uses a single, fuzz-tested quoting function; session names are never put in argv. |
| L9 | Resource exhaustion (huge output, many sessions, big payloads) | Ring buffer cap, frame and body limits, max sessions, PTY pause/backpressure, slow-consumer drop, log rotation. |
| L10 | Secrets leaking into logs or Notion | Tokens never logged (a redaction helper wraps every logger call that could include headers or env); hook payload text is not logged unless debug is on; env passed to agents is the user's own environment plus our three variables, never anything we read from config files. |
| L11 | Malicious or compromised pack content | v0.1 loads only crew-core, pinned by version and content hash, and refuses packs with executable parts. Prompts are still instructions to an agent: agent permission systems, not Hangar, are the runtime limit. |
| L12 | Supply chain (node-pty prebuilds, ws, xterm) | Few runtime dependencies (target: `node-pty`, `ws` only; the SPA is bundled at build time); committed lockfile; `npm ci` in CI; licenses limited to MIT/Apache-2.0/BSD/ISC; npm provenance on release (Founder action). |
| L13 | A second coordinator or an old host squats the endpoint | Discovery file and host handshake carry instance IDs and protocol versions; the coordinator refuses a host it didn't verify; the endpoint path is per-user and per-state-directory. |

Out of scope locally: malware running as the same user (it can already read the token file and type into the
user's terminals), and OS-level sandboxing of agents (agent permission systems and worktrees are the boundary;
Hangar doesn't claim to sandbox).

### 11.5 Remote access (not in v0.1; design constraints for v0.2)

v0.1 refuses to bind anything but loopback. When remote access (phone PWA) is built, it must meet these
constraints, and its own threat-model update is part of that work:

| # | Threat | Required mitigation |
|---|---|---|
| R1 | Port exposed to the internet or LAN | Never bind `0.0.0.0` by default. Remote access goes through a private overlay (e.g. Tailscale) or a user-run tunnel; Hangar binds the overlay interface only when the user enables it, and shows the exposure in the UI. |
| R2 | Token theft over plaintext | TLS required for any non-loopback bind (the overlay's certificates, or a local CA the user installs); HSTS; cookies `Secure`. |
| R3 | Stolen or lost phone | Per-device tokens from QR pairing (short-lived one-time code shown on the desktop, confirmed there), listed with last-seen time, revocable from the desktop; tokens stored hashed server-side. |
| R4 | Over-privileged devices | Scopes per device: `view` (default), `answer`, `approve`. No terminal input from remote devices in the first remote version; quick actions only. |
| R5 | Phished or mis-tapped approvals | Risky actions (commands that write remotely or delete) need step-up (press-and-hold plus a passkey/WebAuthn on the phone); the approval card shows the exact command, cwd and branch; approvals already handled on the desktop are shown as such. |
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
- **CI**: GitHub Actions on `ubuntu-latest`, `macos-latest` and `windows-latest` with Node 24 and 26; one
  aggregate `ci-ok` check for branch protection.

## 14. Delivery plan

Small PRs, each green on all three OSes, each merged by the Founder:

1. **This PR**: architecture, scaffold (TypeScript, lint, tests, CI), protocol seed (terminal frame validator) and
   platform paths.
2. **Protocol and models**: identities, `SessionView` projection, group model functions, attention state
   machine, storage sanitisers, settings defaults.
3. **Session host**: host protocol v1, pty backend, ring buffer, IPC endpoints per OS, native tests.
4. **Coordinator core**: HTTP server, auth (token + cookie, Host/Origin checks), discovery, launch/stop/close with
   a fake agent, persistence, adoption.
5. **Terminal WS + minimal SPA**: Vite + React shell, xterm.js terminal, input/resize, read-only switch.
6. **Reconnect and resync**: offsets, replay, gap handling, SSE resume/reset.
7. **Agent adapters + notify**: Claude Code, Codex, OpenCode, pi; hook ingress; fallback detector.
8. **Dashboard**: launcher, groups, attention inbox, command palette, accessibility pass.
9. **Packs**: crew-core loader and per-session apply (depends on hangar-crew).
10. **tmux adopt backend** (optional), `doctor`, packaging smoke test from a packed tarball.

## 15. Open questions and dependencies

| Item | Owner | Status |
|---|---|---|
| Base branch: the repository has no `main` yet, so the first PR can't target it. | Founder | Requested in Notion |
| crew-core and `docs/plan-format.md` (`hangar-plan/1`) are in hangar-crew PR #1, not yet merged. Delivery step 9 needs crew-core on `main` (or a published version) to pin. | Founder (merge) | Open |
| npm name `agent-hangar` appears unclaimed (registry 404 on 2026-12-30). Reserving or publishing it is a Founder action; `package.json` is `private: true` until then. | Founder | Later, with the first release |
| Auth on by default on loopback (L3) departs from the brief's default. | CTO | Decided here (security design); the Founder can overrule |
| Codex approval events: confirm whether the pinned Codex version offers a hook richer than `notify` + OSC 9. | CTO | Verify in the adapter PR |
| OpenCode and pi event names drift between versions; pin tested versions per adapter. | CTO | Adapter PR |
