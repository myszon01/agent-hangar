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

Not published yet: to run it from a clone, follow [docs/try-it.md](docs/try-it.md). Once released:

```bash
npm install -g agent-hangar     # or run it once with: npx agent-hangar start
agent-hangar doctor             # checks Node, the terminal module, your agents and folders; changes nothing
agent-hangar start              # starts Hangar and opens the dashboard
```

`agent-hangar status` says whether it is running; `agent-hangar stop` stops it (sessions keep running).

`agent-hangar doctor` goes to no network and prints no file contents or environment values, with your home
folder as `~`: paste its output (or `doctor --json`) into a bug report.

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

Releases are done by the maintainer. The npm package name is `package.json`'s `name` alone; the command is always
`agent-hangar`. (A scoped name such as `@myszon01/agent-hangar` would also need `"publishConfig": {"access":
"public"}`.)

**One-time setup** (before the first release):

1. Turn on 2FA for your npm account. Create a granular access token with read and write access that can publish
   the new package (a name not yet on npm can't be selected, so allow all packages, or the scope for a scoped
   name), and that may publish without a 2FA code (the workflow publishes directly; with staging, below, it
   needn't).
2. In this repository's *Settings → Environments*, create the environment `npm`. Under deployment branches and
   tags, allow the tag pattern `v*` and the branch `main`. Add the token to it as the secret `NPM_TOKEN`, and
   delete any repository-level `NPM_TOKEN` (*Settings → Secrets and variables → Actions*), so only the publish
   job, on a release tag or `main`, can read it. (Until it's moved, a repository secret still works.)
3. Only for staging (below): on your machine, `npm install -g npm@12.2.3 && npm login` (`npm run approve` needs
   npm 12).

**Release steps** (in this order; Hangar Crew goes first, because Agent Hangar pins each crew pack by the sha512
of its published tarball):

1. **Hangar Crew**: release it by its own README's release steps (merge its version PR, tag `main`; its run
   publishes), and check that its packages are live on npm.
2. **The pins pull request, here**: a pull request fills in `src/packs/pins.ts` with each crew pack's published
   version and sha512, each checked against npm on its own. Merge it. Pins are never edited by hand on `main`.
3. **The version pull request, here**: it sets `version` in `package.json` and `npm-shrinkwrap.json`. Merge it
   into `main`.
4. **Tag `main`**, only after that merge, from a fresh pull: `git switch main && git pull && git tag v0.1.0 && git
   push origin v0.1.0`. Never tag a pull request's branch, or tag before the merge. The Release workflow checks
   that the tag is `v` plus `package.json`'s version and that its commit is on `main`, runs `npm run check`, packs
   the tarball, runs the pack smoke test, and **publishes** the tarball on npm with the `npm` environment's token:
   pushing the tag is the approval.
5. **Check** that `npm view agent-hangar version` shows the new version.
6. **A wrong tag**: delete it (`git push origin :refs/tags/v0.1.0`, then `git tag -d v0.1.0`) and tag again.
   **Deleting a GitHub release does not delete its tag**, and a tag that stays can start the workflow again.

Steps 3 and 4 as commands:

```bash
git switch -c release/v0.1.0 origin/main
npm version 0.1.0 --no-git-tag-version     # package.json and npm-shrinkwrap.json
git commit -am "Release v0.1.0"
git push -u origin release/v0.1.0          # open a PR, merge it

git switch main && git pull
git tag v0.1.0 && git push origin v0.1.0   # starts the Release workflow, which publishes
```

The [Release workflow](.github/workflows/release.yml) keeps the tarball as the run's `agent-hangar-tarball`
artifact. A version that is already published is skipped, so re-running a release is safe; a published version
can't be published again, so a broken one needs a new version. *Actions → Release → Run workflow* does a dry run,
which publishes nothing; a manual run that publishes is refused except on `main`.

**Staging instead (opt-in):** set the repository variable `NPM_PUBLISH_MODE` to `stage` (*Settings → Secrets and
variables → Actions → Variables*). The workflow then *stages* the tarball with `npm stage publish` (skipping a
version already staged), and it stays off npm until you approve it with 2FA: `npm run approve` (`npm run approve
-- --dry-run` only shows what's staged).

**After v0.1: Trusted Publishing.** On npmjs.com, in the package's *Settings → Trusted Publisher → GitHub
Actions*, enter this repository, `release.yml` and the environment `npm`; then delete the `NPM_TOKEN` secret:
releases publish with provenance and no token.

## Security

Agent Hangar gives whoever controls the dashboard the ability to type into your agents' terminals, which means
running commands as you. By design it will listen on loopback only, require a token even there, and check
`Host` and `Origin` on every request. See the [threat model](docs/architecture.md#11-threat-model).

## License

[MIT](LICENSE)
