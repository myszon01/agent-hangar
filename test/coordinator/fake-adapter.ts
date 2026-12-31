/** A fake agent adapter for the coordinator's session tests: runs fixtures/fake-agent.mjs with Node. */
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentAdapters } from '../../src/agents/adapter.ts';

export const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

export interface FakeAgentControl {
  /** Extra arguments for the next launches, e.g. ['--exit', '3']. */
  extra: string[];
  /** When false, detect() finds nothing (agent not installed). */
  installed: boolean;
}

export function fakeAdapters(): { adapters: AgentAdapters; control: FakeAgentControl } {
  const control: FakeAgentControl = { extra: [], installed: true };
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => (control.installed ? { executable: process.execPath, version: 'fake' } : undefined),
    buildLaunch: ({ install, sessionDir, resume }) => ({
      argv: [install.executable, FAKE_AGENT, '--dir', sessionDir, ...(resume !== undefined ? ['--resume', resume.value] : []), ...control.extra],
      env: { FAKE_AGENT: '1' },
    }),
  };
  return { adapters: new Map([['claude', adapter]]), control };
}
