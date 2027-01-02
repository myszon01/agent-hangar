/**
 * The only place Agent Hangar uses agentic-bundle (docs/architecture.md, section 9), through its public library
 * API at an exact pinned version (0.3.3). Its `render` returns a session folder's files and never writes or
 * reads an environment variable; Hangar checks every entry and writes it itself (writeEntry in store.ts).
 */
import { loadBundle, render, validateBundle, type Bundle, type Entry } from '@myszon01/agentic-bundle';
// The frontmatter reader and writer render uses, so Hangar reads a definition exactly as agentic-bundle does (an
// exported module of the pinned version; section 9).
import { parseFrontmatter as parse, stringifyFrontmatter as stringify } from '@myszon01/agentic-bundle/lib/frontmatter.js';

import type { PackTarget } from '../protocol/packs.ts';

export type { Bundle, Entry };

/** A Markdown file's frontmatter and body, as agentic-bundle reads them (a byte order mark ignored). Throws on YAML it can't parse. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  return parse(text);
}

/** Frontmatter and body written as agentic-bundle writes them: `---` fences, LF, no byte order mark. */
export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  return stringify(data, body);
}

export async function readBundle(dir: string): Promise<{ bundle: Bundle; errors: string[]; warnings: string[] }> {
  const bundle = await loadBundle(dir);
  const { errors, warnings } = validateBundle(bundle);
  return { bundle, errors, warnings };
}

/**
 * The files for one pack in one session folder `dir` (absolute), as agentic-bundle renders them for `target`,
 * without the pack's instructions (AGENTS.md), which the agent gets through its own flag (`instructions: 'omit'`,
 * which also leaves out Claude Code's SessionStart hook). Paths are relative to `dir`.
 *
 * - claude: the plugin layout for `--plugin-dir` (`.claude-plugin/`, skills/, commands/, agents/).
 * - opencode: the config-folder layout (agents/, commands/, skills/) for OPENCODE_CONFIG_DIR, with the skills'
 *   absolute paths under `dir` in agent prompts.
 * - pi: skills/ and prompts/ for `--skill` and `--prompt-template`.
 */
export function renderPack(bundle: Bundle, target: PackTarget, dir: string, warn: (message: string) => void = () => {}): Entry[] {
  return render(bundle, target, { dir, instructions: 'omit', warn }).entries;
}

/** A pack's instructions (its AGENTS.md), or undefined when it has none. */
export function packInstructions(bundle: Bundle): string | undefined {
  const text = bundle.instructions?.trim();
  return text === undefined || text === '' ? undefined : text;
}
