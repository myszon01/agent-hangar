/** A fake agent adapter for the coordinator's session tests: runs fixtures/fake-agent.mjs with Node. */
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentAdapters } from '../../src/agents/adapter.ts';
import { parseClaudeHook } from '../../src/agents/claude.ts';
import { payloadSpend } from '../../src/agents/script.ts';

export const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

export interface FakeAgentControl {
  /** Extra arguments for the next launches, e.g. ['--exit', '3']. */
  extra: string[];
  /** When false, detect() finds nothing (agent not installed). */
  installed: boolean;
  /** When true, the agent reports through `notify` like Claude Code (off by default). */
  hooks: boolean;
  /** false: the fake agent takes no packs. */
  packs?: boolean;
  /** Set: packNameConflict answers this (the person's own config already has one of the packs' names). */
  packNameConflict?: string;
}

/** Kind `claude`, with Claude's hook parser: the fake agent reports through the real `notify`. */
export function fakeAdapters(): { adapters: AgentAdapters; control: FakeAgentControl } {
  const control: FakeAgentControl = { extra: [], installed: true, hooks: false };
  const adapter: AgentAdapter = {
    kind: 'claude',
    label: 'Claude Code',
    model: { placeholder: 'sonnet', note: 'fake', supported: true },
    // Stands in for an agent that reports spend and takes a cap (OpenCode, pi), for the spend tests.
    spend: { figure: 'reported', cap: true, source: 'fake' },
    startHook: true,
    noResumeReason: 'Nothing to resume: the fake agent hadn\'t started a conversation yet.',
    detect: async () => (control.installed ? { executable: process.execPath, version: 'fake' } : undefined),
    packs: () => (control.packs === false ? { none: 'fake: no packs' } : { layout: { target: 'claude', oneFolder: false } }),
    packNameConflict: async (names) => (control.packNameConflict !== undefined && names.agents.length + names.skills.length + names.commands.length > 0 ? control.packNameConflict : undefined),
    buildLaunch: ({ install, sessionDir, resume, notifyCommand, model, packs }) => ({
      argv: [
        install.executable,
        FAKE_AGENT,
        '--dir',
        sessionDir,
        ...(control.hooks ? ['--notify', JSON.stringify(notifyCommand)] : []),
        ...(resume !== undefined ? ['--resume', resume.value] : []),
        ...(model !== undefined ? ['--model', model] : []),
        ...(packs?.folders ?? []).flatMap((f) => ['--pack', f]),
        ...control.extra,
      ],
      env: { FAKE_AGENT: '1' },
    }),
    // Claude's parser, plus a `spend` event (as OpenCode and pi report it) for the spend tests.
    parseHook: (event, payload) => {
      if (event !== 'spend') return parseClaudeHook(event, payload);
      const usd = payloadSpend(payload);
      return { signals: [], ...(usd !== undefined && { spendUsd: usd }) };
    },
  };
  return { adapters: new Map([['claude', adapter]]), control };
}
