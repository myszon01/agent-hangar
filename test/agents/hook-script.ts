/** Runs a generated plugin/extension in this Node process, with a stand-in for `notify` that records its arguments. */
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
