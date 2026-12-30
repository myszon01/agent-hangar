# Agent Hangar: contributor notes

- Node >= 24, TypeScript, ESM. Tests run with `node --test` directly on `.ts` files (Node's type stripping), so
  use only erasable TypeScript syntax (no `enum`, `namespace` or parameter properties) and import with `.ts`
  extensions; `tsc` rewrites them to `.js` in `dist/`.
- Read [docs/architecture.md](docs/architecture.md) before changing a component. Module boundaries are enforced
  by ESLint (`src/protocol` has no Node APIs; `src/cli/notify.ts` stays tiny; `src/host` doesn't import the
  coordinator or agents). Agent-specific flags and hook formats live only in `src/agents/<kind>.ts`.
- Launch processes with argument arrays, never shell strings. Validate everything that crosses a process boundary
  in `src/protocol`.
- Never write tokens or secrets to code, logs, commits or fixtures. Tests use a temporary `AGENT_HANGAR_HOME`.
- Run `npm run check` before opening a pull request, and say in the PR what was verified and on which OS.
- Never push to `main`; open a pull request. Merges, tags, releases and npm publishing are done by the maintainer.
- The plan/task format belongs to hangar-crew (`docs/plan-format.md`); don't define a second one here.
