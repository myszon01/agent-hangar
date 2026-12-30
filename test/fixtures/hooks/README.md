# Hook payload fixtures

Real hook payloads, recorded by the step 1.5 spike (`spikes/pty/agents.mjs`, see `docs/spikes/pty.md`) and used by
the adapter contract tests. They are organised as `<agent>/<version>/<platform>/<Event>.json`.

Machine paths are replaced by `<home>` (the agent's home directory) and `<cwd>` (the session's working
directory), and Claude's project directory name by `<project-slug>`. Session and prompt IDs are the random ones
from the recording run. Fixtures never contain credentials: the recording runs without any.

They are written only by `spikes/pty/extract-fixtures.mjs` from an agents job log (`node
spikes/pty/extract-fixtures.mjs <log> claude-code 2.1.358`), never by hand. Paths keep the separator the agent
wrote (`\\` in JSON on Windows). When an agent version is bumped, record its payloads again.
