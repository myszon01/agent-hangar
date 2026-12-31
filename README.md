# Agent Hangar

Run, watch and steer real terminal coding agents (Claude Code, Codex, OpenCode and pi) from one local
dashboard, on macOS, Linux and Windows.

> **Status: pre-alpha.** v0.1 is being built in small pull requests; see
> [docs/architecture.md](docs/architecture.md#14-delivery-plan). The current build runs Claude Code in the
> dashboard with its terminal and the attention inbox: **[try it on your machine](docs/try-it.md)**.

## What it will do (v0.1)

- **Real terminals.** Each agent runs its own TUI in a PTY; the dashboard shows it through xterm.js. No chat
  imitation, so every agent keeps its own features, keys and permission prompts.
- **Sessions and project groups.** Sessions grouped by project, with names, colours and drag-and-drop.
- **Attention inbox.** One list of every session waiting on you or finished, driven by each agent's own hooks
  (Claude Code hooks, Codex `notify`, an OpenCode plugin, a pi extension), not by the model remembering to call a
  tool.
- **Reconnect.** Sessions live in a separate session host, so they survive a closed tab, a dropped connection or a
  coordinator restart. Output is replayed on reconnect; your keystrokes never are.
- **Command palette.** Ctrl/Cmd+K to find, launch and act on sessions.
- **Windows, natively.** ConPTY through node-pty. tmux is optional, only for adopting existing tmux sessions.

Later: a shared browser for you and your agents, a phone app, connectors and a plan board.

## Requirements

- Node.js 24 or newer (`.nvmrc` pins the newest LTS we test).
- macOS, Linux, or Windows 10 1809 / Windows Server 2019 or newer.
- At least one agent CLI on your PATH: `claude`, `codex`, `opencode` or `pi`.

## Usage

Not published yet: to run it from a clone, follow [docs/try-it.md](docs/try-it.md). Once released, it will
start with:

```bash
npx agent-hangar
```

## Development

```bash
npm ci
npm run check      # lint, typecheck, unit tests, build
npm test           # unit tests only (node:test on the TypeScript sources)
npm run dev -- --help
```

Tests and local runs should set `AGENT_HANGAR_HOME` to a temporary directory so they never touch a real
coordinator's state. CI runs on Ubuntu, macOS and Windows with Node 24 and 26.

See [docs/architecture.md](docs/architecture.md) for components, protocols, the hook flow per agent and the threat
model. Contributor notes for humans and coding agents are in [AGENTS.md](AGENTS.md).

## Security

Agent Hangar gives whoever controls the dashboard the ability to type into your agents' terminals, which means
running commands as you. By design it will listen on loopback only, require a token even there, and check
`Host` and `Origin` on every request. See the [threat model](docs/architecture.md#11-threat-model).

## License

[MIT](LICENSE)
