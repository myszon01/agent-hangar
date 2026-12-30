// Hook command for the agent probe: records the event name, argv and stdin payload. Throwaway spike code.
const fs = require('node:fs');
const path = require('node:path');
const event = process.argv[2] ?? 'unknown';
let stdin = '';
try {
  stdin = fs.readFileSync(0, 'utf8');
} catch {
  // no stdin
}
const record = { event, argv: process.argv.slice(3), stdin, env: { AGENT_HANGAR_SESSION_ID: process.env.AGENT_HANGAR_SESSION_ID ?? null } };
fs.writeFileSync(path.join(process.env.SPIKE_HOOK_DIR, `${event}-${Date.now()}-${process.pid}.json`), JSON.stringify(record, null, 2));
