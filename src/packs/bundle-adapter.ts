/**
 * The only place Agent Hangar uses agentic-bundle (docs/architecture.md, section 9). agentic-bundle has no
 * documented library API yet, so this imports its lib/ modules at an exact pinned version (0.2.2), as hangar-crew
 * does. When it gains a documented `exports` entry, the imports below change and nothing else does.
 *
 * Its adapters return entries and never write; Hangar writes them itself, into a session's own folder.
 */
import path from 'node:path';
import { loadBundle, validateBundle, type Bundle } from '@myszon01/agentic-bundle/lib/bundle.js';
import { TARGETS, type Entry } from '@myszon01/agentic-bundle/lib/targets/index.js';

import type { PackTarget } from '../protocol/packs.ts';

export type { Bundle, Entry };

export async function readBundle(dir: string): Promise<{ bundle: Bundle; errors: string[]; warnings: string[] }> {
  const bundle = await loadBundle(dir);
  const { errors, warnings } = validateBundle(bundle);
  return { bundle, errors, warnings };
}

/**
 * The files for one pack in one session folder `dir`, as agentic-bundle renders them for `target`, without the
 * pack's instructions (AGENTS.md), which the agent gets through its own flag. Paths are relative to `dir`.
 *
 * - claude: the plugin layout for `--plugin-dir` (`.claude-plugin/`, skills/, commands/, agents/). Its package
 *   would add a SessionStart hook (a shell command) to load AGENTS.md; both are left out.
 * - opencode: the user config layout (agents/, commands/, skills/) for OPENCODE_CONFIG_DIR. agentic-bundle puts
 *   the skills' absolute path in agent prompts from XDG_CONFIG_HOME, so it is set to `dir`'s parent for the
 *   call; `dir` must end in `opencode`.
 * - pi: the pi package layout (skills/, prompts/) for `--skill` and `--prompt-template`.
 */
export function renderPack(bundle: Bundle, target: PackTarget, dir: string, warn: (message: string) => void = () => {}): Entry[] {
  let entries: Entry[];
  if (target === 'opencode') {
    if (path.basename(dir) !== 'opencode') throw new Error('an OpenCode pack folder must be named opencode');
    const saved = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = path.dirname(dir);
    try {
      const out = TARGETS['opencode']!.install(bundle, { scope: 'user', dir, warn });
      entries = [out].flat().flatMap((group) => group.entries);
    } finally {
      if (saved === undefined) delete process.env['XDG_CONFIG_HOME'];
      else process.env['XDG_CONFIG_HOME'] = saved;
    }
  } else {
    entries = TARGETS[target]!.package(bundle, { warn }).entries;
  }
  const dropped = target === 'claude' ? new Set(['AGENTS.md', 'hooks/hooks.json']) : new Set(['AGENTS.md', 'package.json']);
  return entries.filter((e) => !dropped.has(e.path));
}

/** A pack's instructions (its AGENTS.md), or undefined when it has none. */
export function packInstructions(bundle: Bundle): string | undefined {
  const text = bundle.instructions?.trim();
  return text === undefined || text === '' ? undefined : text;
}
