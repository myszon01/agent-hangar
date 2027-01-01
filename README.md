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

### Releasing

Releases are done by the maintainer. `package.json` stays `"private": true` until the packaging step (delivery
step 10 in [docs/architecture.md](docs/architecture.md#14-delivery-plan)) makes the package publishable and
settles its npm name; until then a release tag fails at the Release workflow's first step.

`main` only accepts pull requests, so a release is a version PR followed by a tag:

```bash
# 1. Bump the version on a branch and merge it through a pull request
git switch -c release/v0.1.0 origin/main
npm version 0.1.0 --no-git-tag-version     # package.json and npm-shrinkwrap.json
git commit -am "Release v0.1.0"
git push -u origin release/v0.1.0          # open a PR, merge it

# 2. Tag main (or publish a GitHub release with that tag); the tag starts the Release workflow
git switch main && git pull
git tag v0.1.0 && git push origin v0.1.0

# 3. Approve the staged version with 2FA (npm prompts for the code)
npm install -g npm@12 && npm login
npm run approve                            # `npm run approve -- --dry-run` only shows what's staged
```

The [Release workflow](.github/workflows/release.yml) checks that the tag is `v` plus the `package.json` version,
runs `npm run check`, packs the tarball, runs the pack smoke test, keeps the tarball as the run's
`agent-hangar-tarball` artifact, and then *stages* it with `npm stage publish`: it stays off npm until you approve
it. A version that is already published or staged is skipped, so re-running a release is safe. *Actions → Release →
Run workflow* does a dry run (once the workflow is on `main`).

One-time npm setup:

1. Turn on 2FA for your npm account. Create a granular access token with read and write access that can publish
   the new package (a name not yet on npm can't be selected, so allow all packages, or the scope for a scoped
   name); it doesn't need to bypass 2FA. Add it as the repository secret `NPM_TOKEN` (*Settings → Secrets and
   variables → Actions*).
2. After the first release, you can switch to npm Trusted Publishing: on npmjs.com, in the package's *Settings →
   Trusted Publisher → GitHub Actions*, enter this repository and `release.yml`. Then set the repository variable
   `NPM_PUBLISH_MODE` to `publish` (*Settings → Secrets and variables → Actions → Variables*) and delete the
   `NPM_TOKEN` secret: releases then go live when the tag is pushed, with provenance. To keep the 2FA approval
   step instead, leave `NPM_PUBLISH_MODE` unset.

## Security

Agent Hangar gives whoever controls the dashboard the ability to type into your agents' terminals, which means
running commands as you. By design it will listen on loopback only, require a token even there, and check
`Host` and `Origin` on every request. See the [threat model](docs/architecture.md#11-threat-model).

## License

[MIT](LICENSE)
