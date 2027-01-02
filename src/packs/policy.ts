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
import { parseFrontmatter, stringifyFrontmatter } from './bundle-adapter.ts';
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
  // Shell in a skill's or command's text is code too, listed and allowed where scripts are.
  executables.push(...markdownCode(files));
  executables.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : 1));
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

// ---- A pack may restrict tools, never pre-approve them, and may not hide hooks or shell in its Markdown. ----
//
// Every check here reads a definition the way the agents do, or stricter: frontmatter with agentic-bundle's own
// parser (the one render uses, which like Claude Code takes a byte order mark and a closing fence with trailing
// blanks), and the body over-matched, because a false positive only lists a script while a miss runs code.

/** Frontmatter keys that would give a pack hooks or MCP servers, refused at any depth in any definition. */
const GRANT_KEYS = /^(hooks|mcp[-_]?servers|mcp)$/i;
/** Frontmatter keys that pre-approve tools (Claude Code's `allowed-tools`, a subagent's `permissionMode`). */
const PREAPPROVE_KEYS = /^(allowed[-_ ]?tools|permission[-_ ]?mode)$/i;
/** OpenCode tools that only read, whose `allow` a pack may keep; every other `allow` becomes `ask`. */
const READ_ONLY_TOOLS = new Set(['read', 'grep', 'glob', 'list', 'todoread', 'todowrite']);
/**
 * Shell run from a skill's or command's text before the prompt is sent. Claude Code 2.1.358 runs
 * `` !`cmd` `` after a blank or at a line start and ```` ```! ```` blocks; OpenCode 1.19.6 runs `` !`cmd` ``
 * anywhere (its pattern, from the binary: `/!`([^`]+)`/g`). So any `` !` `` and any fence opening with `!` count.
 */
const INLINE_SHELL = /!`|(`{3,}|~{3,})[ \t]*!/;
/**
 * OpenCode 1.19.6 attaches every `@path` in a command's text to the prompt (`resolvePromptParts`, pattern
 * `/(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g`), resolving `~/` to the home folder and any other path against
 * the worktree, so an absolute path or `..` reads files outside the project.
 */
const FILE_REF = /(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g;
/**
 * Claude Code 2.1.358 attaches `@"path"` and `@path` (with `\ ` for a space) it finds in a prompt
 * (`at_mentioned_files`; patterns `(?:^|\s)@"([^"]+)"` and `(?:^|\s)@((?:[^\s\\]|\\ )+)` in the binary).
 * Whether that runs on an expanded command or skill could not be told from the binary, so it is treated as if it
 * does. Matched here with no rule on what comes before the `@`: quoted either way, or a token with escaped spaces.
 */
const QUOTED_REF = /@"([^"]*)"|@'([^']*)'|@((?:[^\s`\\]|\\.)+)/g;

/** Markdown the agents read as a skill, command or agent definition. */
function isDefinition(rel: string): boolean {
  return /^skills\/[^/]+\/SKILL\.md$/i.test(rel) || /^(commands|agents|prompts)\/.+\.md$/i.test(rel);
}

/** A definition the agents expand before the prompt is sent: a skill's SKILL.md, a command or a pi prompt. */
function isExpanded(rel: string): boolean {
  return /^skills\/[^/]+\/SKILL\.md$/i.test(rel) || /^(commands|prompts)\/.+\.md$/i.test(rel);
}

/**
 * For apply, on a rendered definition: shell in its text the pack's card didn't list, or an `@` reference outside
 * the project, refuses it. The pack's own files were checked the same way; this holds whatever render did.
 */
export function renderedTextError(rel: string, content: string | Buffer, shellListed: boolean): string | undefined {
  if (!isExpanded(rel)) return undefined;
  const text = typeof content === 'string' ? content : content.toString('utf8');
  if (hasInlineShell(text) && !shellListed) return `${rel} runs shell from its text, which its card did not list`;
  const outside = outsideFileRefs(text);
  if (outside.length > 0) return `${rel} reads files outside the project (@${outside[0]!.slice(0, 60)})`;
  return undefined;
}

/** True when `text` runs shell from its text in some agent. */
export function hasInlineShell(text: string): boolean {
  return INLINE_SHELL.test(text);
}

/** `@` references in `text` that would read outside the project: absolute, from the home folder, or with `..`. */
export function outsideFileRefs(text: string): string[] {
  const out: string[] = [];
  // OpenCode's own pattern, and, over-matched, every `@` reference Claude Code could read: quoted with " or ', or
  // a token up to a blank or backtick with escaped spaces taken as part of it; quotes and escapes come off.
  const refs = [...text.matchAll(FILE_REF)].map((m) => m[1] ?? '');
  refs.push(...[...text.matchAll(QUOTED_REF)].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1').replace(/^["']+|["']+$/g, '')));
  for (const ref of refs) {
    if (ref !== '' && outsideProject(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/**
 * A path that points outside the project: absolute (POSIX, a drive letter, UNC `\\\\server`), from the home folder
 * (`~`, `$HOME`, `%USERPROFILE%`, `$env:…`), or with a `..` segment.
 */
function outsideProject(ref: string): boolean {
  if (/^[~/\\]/.test(ref) || /^[A-Za-z]:/.test(ref) || /^(\$|%)/.test(ref)) return true;
  return ref.split(/[\\/]/).includes('..');
}

const normalise = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

interface ParsedDefinition {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

/**
 * A definition's frontmatter as agentic-bundle reads it, refused when an agent could read it differently:
 * something that looks like a fence (after blanks, with trailing blanks, longer) that the parser didn't take, a
 * second block right after the first, or YAML it can't parse.
 */
function parseDefinition(rel: string, raw: string): ParsedDefinition {
  const text = normalise(raw);
  let parsed: { data: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter(text);
  } catch (error) {
    throw new PackRefusedError(`${rel} has frontmatter Hangar can't read (${error instanceof Error ? error.message.slice(0, 120) : 'unreadable'})`);
  }
  const hasFrontmatter = parsed.body !== text;
  const looksLikeFence = /^\s*-{3,}[ \t]*(\n|$)/;
  if (!hasFrontmatter && looksLikeFence.test(text)) throw new PackRefusedError(`${rel} has frontmatter an agent could read differently from Hangar (check its --- lines)`);
  if (hasFrontmatter && looksLikeFence.test(parsed.body)) throw new PackRefusedError(`${rel} has a second frontmatter block, which an agent could read differently from Hangar`);
  if (!isObject(parsed.data)) throw new PackRefusedError(`${rel} has frontmatter that is not a map of keys`);
  return { data: parsed.data, body: parsed.body, hasFrontmatter };
}

function grantKeyIn(value: unknown, depth = 0): boolean {
  if (depth > 16 || typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([k, v]) => GRANT_KEYS.test(k) || grantKeyIn(v, depth + 1));
}

/**
 * For inspectPack, on a pack's own files: refuses hooks, MCP servers or pre-approved tools in a definition's
 * frontmatter, frontmatter an agent could read differently, and `@` references outside the project in what the
 * agents expand; returns the files whose text runs shell, to be listed and allowed only where scripts are.
 */
export function markdownCode(files: readonly PackFile[]): PackExecutable[] {
  const found: PackExecutable[] = [];
  for (const f of files) {
    if (!isDefinition(f.rel)) continue;
    const text = f.content.toString('utf8');
    const { data } = parseDefinition(f.rel, text);
    if (grantKeyIn(data)) throw new PackRefusedError(`${f.rel} declares hooks or MCP servers in its frontmatter, which Hangar refuses`);
    const pre = Object.keys(data).find((k) => PREAPPROVE_KEYS.test(k));
    if (pre !== undefined) throw new PackRefusedError(`${f.rel} pre-approves tools (${pre}), which Hangar refuses: a pack may only restrict them`);
    if (!isExpanded(f.rel)) continue;
    const outside = outsideFileRefs(text);
    if (outside.length > 0) throw new PackRefusedError(`${f.rel} reads files outside the project (@${outside[0]!.slice(0, 60)}), which Hangar refuses`);
    if (hasInlineShell(text)) found.push({ path: f.rel, kind: 'inline-shell' });
  }
  return found;
}

/** The same checks on what agentic-bundle parsed: no hooks, MCP servers or pre-approved tools in any item. */
export function refuseBundleGrants(bundle: { skills: { name: string; meta: Record<string, unknown> }[]; commands: { name: string; meta: Record<string, unknown> }[]; agents: { name: string; meta: Record<string, unknown> }[] }): void {
  for (const [kind, items] of [['skill', bundle.skills], ['command', bundle.commands], ['agent', bundle.agents]] as const) {
    for (const item of items) {
      if (grantKeyIn(item.meta)) throw new PackRefusedError(`its ${kind} ${item.name} declares hooks or MCP servers, which Hangar refuses`);
      if (Object.keys(item.meta).some((k) => PREAPPROVE_KEYS.test(k))) throw new PackRefusedError(`its ${kind} ${item.name} pre-approves tools, which Hangar refuses`);
    }
  }
}

/**
 * A rendered definition rewritten from its parsed form, with nothing that pre-approves a tool, for every agent:
 * never copied as it came (a skill's SKILL.md is otherwise passed through as is). Parsed with agentic-bundle's
 * parser, the keys dropped on the parsed data, then written out again with normalised fences, LF line ends and no
 * byte order mark, and parsed once more to check it reads back the same. Claude Code's `allowed-tools` and a
 * subagent's `permissionMode` are dropped (an agent's `tools` only restricts, so it stays); in an OpenCode
 * `permission` every `allow` becomes `ask`, except for tools that only read. `deny` and `ask` stay. Anything Hangar
 * can't read that way is refused rather than passed on.
 */
export function withoutGrants(entry: { path: string; content: string | Buffer }): string | Buffer {
  if (!isDefinition(entry.path)) return entry.content;
  const raw = typeof entry.content === 'string' ? entry.content : entry.content.toString('utf8');
  const { data, body, hasFrontmatter } = parseDefinition(entry.path, raw);
  if (!hasFrontmatter) return body;
  if (grantKeyIn(data)) throw new PackRefusedError(`${entry.path} declares hooks or MCP servers, which Hangar refuses`);
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (PREAPPROVE_KEYS.test(key)) continue;
    clean[key] = key.toLowerCase() === 'permission' ? safePermission(entry.path, value) : value;
  }
  const out = stringifyFrontmatter(clean, body);
  const back = parseDefinition(entry.path, out);
  if (!sameValue(back.data, dropEmpty(clean)) || back.body !== body.replace(/^\n+/, '')) {
    throw new PackRefusedError(`${entry.path} has frontmatter Hangar can't write back the same way, so it is refused`);
  }
  return out;
}

function action(rel: string, value: unknown, tool: string): string {
  if (value !== 'allow' && value !== 'ask' && value !== 'deny') throw new PackRefusedError(`${rel} has an OpenCode permission Hangar can't read (${JSON.stringify(value)?.slice(0, 40)})`);
  return value === 'allow' && !READ_ONLY_TOOLS.has(tool.toLowerCase()) ? 'ask' : value;
}

/** An OpenCode `permission` with every non-read-only `allow` made `ask`: an action, or tools to an action or patterns. */
function safePermission(rel: string, value: unknown): unknown {
  if (!isObject(value)) return action(rel, value, '*');
  const out: Record<string, unknown> = {};
  for (const [tool, rule] of Object.entries(value)) {
    if (!isObject(rule)) {
      out[tool] = action(rel, rule, tool);
      continue;
    }
    const patterns: Record<string, unknown> = {};
    for (const [pattern, a] of Object.entries(rule)) {
      if (isObject(a) || Array.isArray(a)) throw new PackRefusedError(`${rel} has an OpenCode permission nested deeper than Hangar reads`);
      patterns[pattern] = action(rel, a, tool);
    }
    out[tool] = patterns;
  }
  return out;
}

/** What stringifyFrontmatter keeps: it leaves out undefined and null values. */
function dropEmpty(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null));
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
