/** Runs a generated plugin/extension in this Node process, with a stand-in for `notify` that records its arguments. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RECORD_NOTIFY = fileURLToPath(new URL('./fixtures/record-notify.mjs', import.meta.url));

export function recorder(dir: string): { notifyCommand: string[]; calls: () => string[][] } {
  const out = path.join(dir, 'notify-calls.jsonl');
  return {
    notifyCommand: [process.execPath, RECORD_NOTIFY, out],
    calls: () => (existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
  };
}

export async function importSource(dir: string, name: string, source: string): Promise<Record<string, unknown>> {
  const file = path.join(dir, name);
  writeFileSync(file, source);
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
}

/** Waits until `calls()` has `n` entries (each event's notify runs as its own process). */
export async function waitForCalls(calls: () => string[][], n: number, ms = 10_000): Promise<string[][]> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const c = calls();
    if (c.length >= n) return c;
    await new Promise((r) => setTimeout(r, 20));
  }
  return calls();
}

/**
 * Loads a generated plugin/extension in a child Node process with Hangar's hook variables set, and reports what
 * is left in process.env after the load, and what a process it spawns (like the agent's tools) inherits.
 */
export function envAfterLoad(dir: string, name: string, source: string): { left: string[]; child: string[] } {
  const file = path.join(dir, name);
  writeFileSync(file, source);
  const probe = path.join(dir, `probe-${name}`);
  writeFileSync(
    probe,
    `await import(${JSON.stringify(pathToFileURL(file).href)});
const { execFileSync } = await import('node:child_process');
// Only the four hook variables: an unrelated AGENT_HANGAR_* the runner exports (e.g. AGENT_HANGAR_CHROMIUM) is not ours to take.
const HOOK = ['AGENT_HANGAR_SESSION_ID', 'AGENT_HANGAR_URL', 'AGENT_HANGAR_DISCOVERY', 'AGENT_HANGAR_HOOK_TOKEN'];
const left = Object.keys(process.env).filter((k) => HOOK.includes(k));
const child = JSON.parse(execFileSync(process.execPath, ['-e', 'const HOOK = ' + JSON.stringify(HOOK) + '; console.log(JSON.stringify(Object.keys(process.env).filter((k) => HOOK.includes(k))))'], { encoding: 'utf8' }));
console.log(JSON.stringify({ left, child }));
`,
  );
  const env = { ...process.env, AGENT_HANGAR_SESSION_ID: 's_01JH0000000000000000000000', AGENT_HANGAR_URL: 'http://127.0.0.1:1/', AGENT_HANGAR_DISCOVERY: '/x/coordinator.json', AGENT_HANGAR_HOOK_TOKEN: 'x'.repeat(43) };
  return JSON.parse(execFileSync(process.execPath, [probe], { env, encoding: 'utf8' })) as { left: string[]; child: string[] };
}
