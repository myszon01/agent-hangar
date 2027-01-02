/**
 * The one pack policy (docs/architecture.md, section 9, and L11), applied to a pack's files before anything of
 * them is written or read by agentic-bundle:
 *
 * - `bundle.json` names the pack as expected, at an exact version, with the `hangar-pack` keyword;
 * - hooks are refused in any form (a `hooks/` folder, a `hooks.json`, a Claude plugin folder, a `hooks` key);
 * - MCP servers are refused: `mcp.json` may only be empty, and the manifest may not declare any;
 * - every part that runs as code is listed (skill scripts, files marked executable, script files), and allowed
 *   only for a first-party pack whose tarball matched the integrity pinned in Hangar's source, or for a
 *   development folder the person named in their own config (their own checkout, labelled not verified).
 */
import { createHash } from 'node:crypto';
import { PACK_LIMITS, PACK_NAME, PACK_VERSION, type PackExecutable, type PackTarget } from '../protocol/packs.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

export interface InspectedPack {
  name: string;
  version: string;
  requires: string[];
  executables: PackExecutable[];
  contentHash: string;
}

const SCRIPT_EXTENSIONS = /\.(mjs|cjs|js|ts|mts|cts|sh|bash|zsh|fish|py|rb|pl|php|ps1|psm1|bat|cmd|exe|com|vbs)$/i;

/** sha256 over each file's path, size and bytes, in path order: the same files always give the same hash. */
export function packContentHash(files: readonly PackFile[]): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    hash.update(`${f.rel}\0${f.content.length}\0`);
    hash.update(f.content);
  }
  return hash.digest('hex');
}

function parseJson(file: PackFile, what: string): unknown {
  try {
    return JSON.parse(file.content.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new PackRefusedError(`its ${what} is not valid JSON`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * THE one MCP check: a pack may declare no MCP server, in its manifest or its `mcp.json`. After v0.1, packs with
 * MCP servers are to run them only through Hangar's MCP gateway (section 2.7, `agent-hangar gateway` and `/api/mcp`, reached by
 * agents over loopback with a per-session MCP token), never written into an agent's config. That route replaces
 * this refusal; nothing else in the loader knows about MCP. (Agent config files that could name servers, such as
 * `.mcp.json`, are refused with the other configuration files below.)
 */
function refuseMcpServers(manifest: Record<string, unknown>, byPath: ReadonlyMap<string, PackFile>): void {
  if (mcpKeyIn(manifest) !== undefined) throw new PackRefusedError('its bundle.json declares MCP servers, which Hangar refuses');
  const mcp = byPath.get('mcp.json');
  if (mcp === undefined) return;
  const value = parseJson(mcp, 'mcp.json');
  const servers = isObject(value) ? (value.servers ?? value.mcpServers ?? {}) : undefined;
  const keys = isObject(value) ? Object.keys(value).filter((k) => k !== 'servers' && k !== 'mcpServers' && k !== '$schema') : [];
  if (!isObject(servers) || Object.keys(servers).length > 0 || keys.length > 0) throw new PackRefusedError('its mcp.json declares MCP servers, which Hangar refuses');
}

/** The same check for a rendered agent manifest (renderedEntryError): the key declaring MCP servers, if any. */
function mcpKeyIn(manifest: Record<string, unknown>): string | undefined {
  return ['mcp', 'mcpServers'].find((k) => manifest[k] !== undefined);
}

/** The same check for a rendered file: agent MCP configuration (Claude Code's `.mcp.json`). */
const MCP_CONFIG_FILES: ReadonlySet<string> = new Set(['.mcp.json']);

/**
 * Checks `files` against the policy and says what the pack is. `expected` is the name Hangar has it under (its
 * pin, or its development folder) and, for a pinned pack, the version. `mayRunCode` is true for a verified
 * first-party pack or a development folder. Throws PackRefusedError with the reason otherwise.
 */
export function inspectPack(files: readonly PackFile[], expected: { name: string; version?: string }, mayRunCode: boolean, noCodeReason = 'Hangar allows scripts only for pinned first-party packs'): InspectedPack {
  const byPath = new Map(files.map((f) => [f.rel, f]));
  const manifestFile = byPath.get('bundle.json');
  if (manifestFile === undefined) throw new PackRefusedError('it has no bundle.json');
  if (manifestFile.content.length > 64 * 1024) throw new PackRefusedError('its bundle.json is too large');
  const manifest = parseJson(manifestFile, 'bundle.json');
  if (!isObject(manifest)) throw new PackRefusedError('its bundle.json is not an object');
  const { name, version } = manifest;
  if (typeof name !== 'string' || !PACK_NAME.test(name) || name.length > PACK_LIMITS.maxNameChars) throw new PackRefusedError('its bundle.json has no valid name');
  if (name !== expected.name) throw new PackRefusedError(`its bundle.json names it ${name}, not ${expected.name}`);
  if (typeof version !== 'string' || !PACK_VERSION.test(version)) throw new PackRefusedError('its bundle.json has no exact version');
  if (expected.version !== undefined && version !== expected.version) throw new PackRefusedError(`it is version ${version}, not the pinned ${expected.version}`);
  if (!Array.isArray(manifest.keywords) || !manifest.keywords.includes('hangar-pack')) throw new PackRefusedError('its bundle.json lacks the hangar-pack keyword');
  const hangar = manifest.hangar === undefined ? {} : manifest.hangar;
  if (!isObject(hangar)) throw new PackRefusedError('its bundle.json "hangar" is not an object');
  const requires = hangar.requires === undefined ? [] : hangar.requires;
  if (!Array.isArray(requires) || requires.length > PACK_LIMITS.maxRequires || !requires.every((r): r is string => typeof r === 'string' && PACK_NAME.test(r))) {
    throw new PackRefusedError('its bundle.json "hangar.requires" is not a list of pack names');
  }
  if (requires.includes(name)) throw new PackRefusedError('it requires itself');

  // Hooks, in any form agentic-bundle or an agent would read.
  if (manifest['hooks'] !== undefined) throw new PackRefusedError('its bundle.json declares hooks, which Hangar refuses');
  refuseMcpServers(manifest, byPath);
  for (const f of files) {
    const lower = f.rel.toLowerCase();
    if (lower.startsWith('hooks/') || lower === 'hooks.json' || lower.endsWith('/hooks.json') || lower.startsWith('.claude-plugin/') || lower.startsWith('.claude/')) {
      throw new PackRefusedError(`it declares hooks (${f.rel}), which Hangar refuses`);
    }
    if (lower === '.mcp.json' || lower === 'opencode.json' || lower === 'opencode.jsonc' || lower.endsWith('config.toml')) {
      throw new PackRefusedError(`it carries agent configuration (${f.rel}), which Hangar refuses`);
    }
  }

  const executables: PackExecutable[] = files
    .filter((f) => /^skills\/[^/]+\/scripts\//.test(f.rel) || f.executable || SCRIPT_EXTENSIONS.test(f.rel))
    .map((f) => ({ path: f.rel, kind: 'skill-script' as const }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const e of executables) {
    if (!e.path.startsWith('skills/')) throw new PackRefusedError(`it has code outside a skill (${e.path})`);
  }
  if (executables.length > 0 && !mayRunCode) {
    const shown = executables.slice(0, 12).map((e) => e.path).join(', ');
    const more = executables.length > 12 ? ` and ${executables.length - 12} more` : '';
    throw new PackRefusedError(`it has ${executables.length === 1 ? 'a script' : `${executables.length} scripts`} (${shown}${more}): ${noCodeReason}`);
  }
  return { name, version, requires, executables, contentHash: packContentHash(files) };
}

/**
 * What a rendered pack may not contain for each agent, checked on every entry before it is written, whatever the
 * renderer promises: files the agent would read as configuration, hooks or code of its own. OpenCode 1.19.6 reads
 * `opencode.json(c)` from OPENCODE_CONFIG_DIR and loads JS plugins from its `plugin(s)/` folder
 * (config/config.ts); pi loads `extensions/`; a Claude Code plugin can carry hooks, MCP and LSP servers.
 */
export function renderedEntryError(target: PackTarget, rel: string, json: unknown): string | undefined {
  const lower = rel.toLowerCase();
  const top = lower.split('/')[0]!;
  const common = top === 'node_modules' || lower === 'package.json' || lower.endsWith('/package.json');
  if (target === 'opencode' && (common || top === 'plugin' || top === 'plugins' || lower === 'opencode.json' || lower === 'opencode.jsonc' || lower === 'tui.json')) return `${rel} would be OpenCode configuration or code`;
  if (target === 'pi' && (common || top === 'extensions' || lower === 'settings.json')) return `${rel} would be pi configuration or code`;
  if (target === 'claude') {
    if (MCP_CONFIG_FILES.has(lower)) return `${rel} would declare MCP servers, which Hangar refuses`;
    if (common || top === 'hooks' || lower === '.lsp.json' || lower === 'settings.json' || top === 'bin') return `${rel} would be Claude Code hooks, servers or code`;
    if (lower === '.claude-plugin/plugin.json') {
      const manifest = isObject(json) ? json : undefined;
      if (manifest !== undefined && mcpKeyIn(manifest) !== undefined) return 'its Claude Code plugin manifest declares MCP servers, which Hangar refuses';
      const bad = manifest === undefined ? 'not an object' : ['hooks', 'lspServers', 'outputStyles'].find((k) => manifest[k] !== undefined);
      if (bad !== undefined) return `its Claude Code plugin manifest declares ${bad}`;
    }
  }
  return undefined;
}
