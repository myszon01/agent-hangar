// Writes test/fixtures/hooks/<agent>/<version>/<platform>/<Event>.json from the `fixture` lines of an agents.mjs
// log (a CI job log works: everything before `SPIKE-AGENT ` on a line is ignored). The fixtures are only ever
// produced this way, never edited by hand (test/fixtures/hooks/README.md).
// Usage: node extract-fixtures.mjs <log> <agent> <version>. Throwaway spike code (docs/spikes/pty.md).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [log, agent, version] = process.argv.slice(2);
if (!log || !agent || !version) throw new Error('usage: extract-fixtures.mjs <log> <agent> <version>');
const root = new URL('../../test/fixtures/hooks/', import.meta.url);
let written = 0;
for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
  const at = line.indexOf('SPIKE-AGENT ');
  if (at < 0) continue;
  const record = JSON.parse(line.slice(at + 'SPIKE-AGENT '.length));
  if (record.kind !== 'fixture') continue;
  const payload = JSON.parse(record.payload);
  // The file is named after the agent's own event name (hook.cjs records Hangar's, e.g. `claude-SessionStart`).
  const event = payload.hook_event_name;
  if (typeof event !== 'string' || !/^[A-Za-z]+$/.test(event)) throw new Error(`no usable hook_event_name in ${record.event}`);
  if (!/^(linux|darwin|win32)$/.test(record.platform)) throw new Error(`unexpected platform ${record.platform}`);
  const dir = join(root.pathname.replace(/^\/([A-Za-z]:)/, '$1'), agent, version, record.platform);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${event}.json`), `${JSON.stringify(payload, null, 2)}\n`);
  written++;
}
console.log(`wrote ${written} fixtures`);
