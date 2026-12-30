# Hook payload fixtures

Real hook payloads, recorded by the step 1.5 spike (`spikes/pty/agents.mjs`, see `docs/spikes/pty.md`) and used by
the adapter contract tests. They are organised as `<agent>/<version>/<platform>/<Event>.json`.

Machine paths are replaced by `<home>` (the agent's home directory) and `<cwd>` (the session's working
directory), and Claude's project directory name by `<project-slug>`. Session and prompt IDs are the random ones
from the recording run. Fixtures never contain credentials: the recording runs without any.

When an agent version is bumped, record its payloads again rather than editing these by hand.
