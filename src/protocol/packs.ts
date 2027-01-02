/**
 * Packs (docs/architecture.md, section 9): what `GET /api/packs` says about each pack, the limits a pack's files
 * must keep, and the rules for the paths inside its tarball. Pure, shared with the dashboard.
 *
 * A pack's text (its descriptions, its instructions) is instructions to an agent and untrusted: the dashboard
 * shows it as plain text only, never as HTML, and every string here is cut to a bounded length.
 */

export const PACK_LIMITS = {
  /** Files in one pack, after extraction (crew-core has 18). */
  maxFiles: 400,
  /** One file's size. */
  maxFileBytes: 512 * 1024,
  /** All of a pack's files together, unpacked. */
  maxTotalBytes: 4 * 1024 * 1024,
  /** The tarball itself, before it is unpacked. */
  maxTarballBytes: 2 * 1024 * 1024,
  /** A path inside a pack, in characters, and its depth. */
  maxPathChars: 200,
  maxPathDepth: 8,
  /** Packs one pack may require, directly or not. */
  maxRequires: 16,
  /** Descriptions as the dashboard shows them. */
  maxDescriptionChars: 300,
  maxNameChars: 64,
} as const;

/** A pack's name, and a skill's, command's or agent's: lowercase words joined by hyphens (agentic-bundle's rule). */
export const PACK_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A pack version Hangar pins: exact semver, never a range or a tag such as "latest". */
export const PACK_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

/** An npm integrity string for a tarball: sha512, base64 (what `npm pack --json` and the registry give). */
export const PACK_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * Why a path inside a pack can't be used, or undefined when it can. Paths are relative, use `/`, and stay
 * inside the pack: no absolute path, drive letter, `..`, `.`, empty part, backslash, control character or NUL,
 * and no name Windows can't hold (a trailing dot or space, or a reserved device name such as CON or LPT1).
 * Checked before anything is written, so nothing lands outside the pack's folder on any platform.
 */
export function packPathError(rel: string): string | undefined {
  if (rel === '') return 'an empty path';
  if (rel.length > PACK_LIMITS.maxPathChars) return `a path longer than ${PACK_LIMITS.maxPathChars} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rel)) return 'a control character in a path';
  if (rel.includes('\\')) return 'a backslash in a path';
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return 'an absolute path';
  if (/[<>:"|?*]/.test(rel)) return 'a character Windows does not allow in a path';
  const parts = rel.split('/');
  if (parts.length > PACK_LIMITS.maxPathDepth) return `a path more than ${PACK_LIMITS.maxPathDepth} folders deep`;
  for (const part of parts) {
    if (part === '' || part === '.') return 'an empty or "." part in a path';
    if (part === '..') return 'a ".." in a path';
    if (/[. ]$/.test(part)) return 'a name ending in a dot or a space';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(part)) return `a reserved name (${part})`;
  }
  return undefined;
}

/** The agentic-bundle targets Hangar renders a pack for, one session at a time. */
export type PackTarget = 'claude' | 'opencode' | 'pi';

/** How an agent takes packs for one session (its adapter says): one folder per pack, or all in one. */
export interface PackLayout {
  target: PackTarget;
  /** OpenCode reads one config folder: every pack goes in it, and two packs may not write the same file. */
  oneFolder: boolean;
}

/** Where a pack came from: a pinned npm version Hangar checked, or a local folder for development (not checked). */
export type PackSourceRef = { kind: 'npm'; package: string; version: string; integrity: string } | { kind: 'development'; folder: string };

/**
 * A session's pack, as data: which pack, at which version, from where, with which content. The launcher's
 * choice is its first writer; a later defaults layer (global, per project, per group) fills in the same shape.
 * Recorded again at each run with what was applied then.
 */
export interface PackChoice {
  name: string;
  version: string;
  source: PackSourceRef;
  contentHash: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A stored pack choice, checked field by field (storage.ts); undefined if anything is off. */
export function sanitizePackChoice(raw: unknown, maxPathChars: number): PackChoice | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r['name'] !== 'string' || !PACK_NAME.test(r['name']) || r['name'].length > PACK_LIMITS.maxNameChars) return undefined;
  if (typeof r['version'] !== 'string' || !PACK_VERSION.test(r['version']) || r['version'].length > 64) return undefined;
  if (typeof r['contentHash'] !== 'string' || !SHA256_HEX.test(r['contentHash'])) return undefined;
  const src = r['source'];
  if (typeof src !== 'object' || src === null || Array.isArray(src)) return undefined;
  const s = src as Record<string, unknown>;
  let source: PackSourceRef;
  if (s['kind'] === 'npm' && typeof s['package'] === 'string' && /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(s['package']) && s['package'].length <= 214 && typeof s['version'] === 'string' && PACK_VERSION.test(s['version']) && typeof s['integrity'] === 'string' && (s['integrity'] === '' || PACK_INTEGRITY.test(s['integrity']))) {
    source = { kind: 'npm', package: s['package'], version: s['version'], integrity: s['integrity'] };
  } else if (s['kind'] === 'development' && typeof s['folder'] === 'string' && s['folder'].length > 0 && s['folder'].length <= maxPathChars && !s['folder'].includes('\0')) {
    source = { kind: 'development', folder: s['folder'] };
  } else {
    return undefined;
  }
  return { name: r['name'], version: r['version'], source, contentHash: r['contentHash'] };
}

/** One skill, command or agent of a pack, as the dashboard lists it. */
export interface PackItem {
  name: string;
  description: string;
  /** Something the card says about the item, e.g. that a setting applies to one agent only. */
  note?: string;
}

/** A file in a pack that runs as code: a skill's script. Listed so the person sees what the agent may run. */
export interface PackExecutable {
  /** Path inside the pack, e.g. `skills/hangar-plan/scripts/plan.mjs`. */
  path: string;
  /** A script in a skill, or a skill or command whose text runs shell before the prompt (`` !`…` ``, ```` ```! ````). */
  kind: 'skill-script' | 'inline-shell' | 'usage-provider';
}

export interface PackView {
  name: string;
  version: string;
  description: string;
  /** Packs this one pulls in (`hangar.requires`), in load order. */
  requires: string[];
  skills: PackItem[];
  commands: PackItem[];
  agents: PackItem[];
  executables: PackExecutable[];
  /** sha256 of the pack's files (path, then bytes, in path order), hex: the same content gives the same hash. */
  contentHash: string;
  source: PackSourceRef;
  /** The tarball matched the integrity pinned in Hangar's source. Always false for a development folder. */
  verified: boolean;
  /** Usage providers it declares (usage-provider/1, section 6.13): Hangar runs one only once the person turns it on. */
  usageProviders: { id: string; label: string; script: string; args: string[]; intervalSeconds: number; env: string[] }[];
  /** Set when the pack can't be used; the dashboard shows it on the pack's card, and the launcher won't offer it. */
  error?: string;
  /** Why the last launch or resume with this pack was refused (e.g. its names clash with the person's OpenCode config); cleared by one that works. */
  lastRefusal?: string;
}

/**
 * The name a pack's skill, command or agent `name` gets in the agents that key them by name alone (OpenCode, which
 * merges a config agent or command into the person's own of the same name, and pi, where the first one loaded
 * wins): `<pack>-<name>`, unless it already starts with that (section 9). Claude Code namespaces plugins itself.
 */
export function namespacedName(pack: string, name: string): string {
  const prefix = pack.replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const lower = name.toLowerCase();
  if (lower.startsWith(`${prefix}-`)) return name;
  // crew-typescript's typescript-tester is crew-typescript-tester, not crew-typescript-typescript-tester.
  const last = prefix.slice(prefix.lastIndexOf('-') + 1);
  return lower.startsWith(`${last}-`) && lower.length > last.length + 1 ? `${prefix}-${name.slice(last.length + 1)}` : `${prefix}-${name}`;
}

/** Whether a session can take the pack: one that only adds usage providers (section 6.13) isn't offered in the launcher. */
export function forSessions(pack: Pick<PackView, 'skills' | 'commands' | 'agents' | 'usageProviders'>): boolean {
  return pack.skills.length + pack.commands.length + pack.agents.length > 0 || pack.usageProviders.length === 0;
}

/** Whether `target` gets namespaced names (namespacedName). */
export const NAMESPACED_TARGETS: readonly PackTarget[] = ['opencode', 'pi'];

/** Cuts a pack's text to `max` code points, on one line: it is shown as plain text and never as HTML. */
export function packText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * The packs to apply for `chosen`, requirements first, each once: a language pack brings crew-core with it.
 * `requires(name)` gives a pack's `hangar.requires`, or undefined when Hangar has no such pack. A cycle, a missing
 * requirement or too many packs is an error, named for the pack's card.
 */
export function packOrder(chosen: readonly string[], requires: (name: string) => readonly string[] | undefined): { ok: true; order: string[] } | { ok: false; error: string } {
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string, path: string[]): string | undefined => {
    if (state.get(name) === 'done') return undefined;
    if (state.get(name) === 'visiting') return `a cycle in its requirements: ${[...path, name].join(' → ')}`;
    const needs = requires(name);
    if (needs === undefined) return path.length === 0 ? `no pack named ${name}` : `${path[path.length - 1]} requires ${name}, which Hangar doesn't have`;
    state.set(name, 'visiting');
    for (const need of needs) {
      const error = visit(need, [...path, name]);
      if (error !== undefined) return error;
    }
    state.set(name, 'done');
    order.push(name);
    if (order.length > PACK_LIMITS.maxRequires) return `more than ${PACK_LIMITS.maxRequires} packs in its requirements`;
    return undefined;
  };
  for (const name of chosen) {
    const error = visit(name, []);
    if (error !== undefined) return { ok: false, error };
  }
  return { ok: true, order };
}
