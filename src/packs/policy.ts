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
import { parseUsageProviderDecls, type UsageProviderDecl } from '../protocol/usage-provider.ts';
import { parseFrontmatter } from './bundle-adapter.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

export interface InspectedPack {
  name: string;
  version: string;
  requires: string[];
  executables: PackExecutable[];
  /** Usage providers it declares (usage-provider/1, section 6.13); their scripts are in `executables`. */
  usageProviders: UsageProviderDecl[];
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
  let usageProviders: UsageProviderDecl[];
  try {
    usageProviders = parseUsageProviderDecls(hangar.usageProviders);
  } catch (error) {
    throw new PackRefusedError(`its bundle.json ${error instanceof Error ? error.message : 'has bad usage providers'}`);
  }
  const providerScripts = new Set(usageProviders.map((p) => p.script));
  for (const script of providerScripts) if (!byPath.has(script)) throw new PackRefusedError(`its usage provider's script ${script} isn't in the pack`);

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
    .filter((f) => /^skills\/[^/]+\/scripts\//.test(f.rel) || f.executable || SCRIPT_EXTENSIONS.test(f.rel) || f.rel.startsWith('usage/'))
    .map((f) => ({ path: f.rel, kind: providerScripts.has(f.rel) ? ('usage-provider' as const) : ('skill-script' as const) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const e of executables) {
    // A usage provider's script is the one other place code may be, and only as declared (usage-provider/1).
    if (e.kind === 'usage-provider') continue;
    if (e.path.startsWith('usage/')) throw new PackRefusedError(`it has a file under usage/ (${e.path}) that no usage provider in its bundle.json runs`);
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
  return { name, version, requires, executables, usageProviders, contentHash: packContentHash(files) };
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

// ---- A pack may restrict tools, never pre-approve them, and may not hide hooks, shell or files in its Markdown. ----
//
// Allowlists, not denylists: a rendered definition keeps only the frontmatter keys listed for its agent and kind,
// each a plain string or a list of them, written by Hangar itself; an `@` reference may only be a plain relative
// path. Every check reads a definition the way the agents do, or stricter.

/** Frontmatter keys that would give a pack hooks or MCP servers, refused at any depth in a pack's own files. */
const GRANT_KEYS = /^(hooks|mcp[-_]?servers|mcp)$/i;
/** Frontmatter keys that pre-approve tools (Claude Code's `allowed-tools`, a subagent's `permissionMode`). */
const PREAPPROVE_KEYS = /^(allowed[-_ ]?tools|permission[-_ ]?mode)$/i;
/** A YAML merge key: Claude Code's parser merges even a quoted `"<<"`. */
const MERGE_KEY = /^<</;
/**
 * OpenCode 1.19.6's permissions for its own tools (its `PermissionConfig` schema and the tools' `ask` calls; `edit`
 * covers `write` and `apply_patch`, and the rest are listed in case a later version checks them under their own
 * name). A pack agent whose permission denies `"*"` gets an explicit `deny` for each of these it doesn't list,
 * instead of the `"*"`, so the tools it lists fall through to the person's own rules and OpenCode's defaults.
 */
const OPENCODE_TOOLS = ['bash', 'edit', 'write', 'patch', 'apply_patch', 'read', 'grep', 'glob', 'list', 'lsp', 'task', 'skill', 'question', 'todoread', 'todowrite', 'webfetch', 'websearch', 'codesearch'];
/**
 * Built-in agent names a pack agent may not take, compared without case: OpenCode 1.19.6's (`build`, `plan`,
 * `general`, `explore`, `compaction`, `title`, `summary`, from its agent table; a config agent of the same name is
 * merged into the built-in one), and Claude Code 2.1.358's (which namespaces plugin agents, so this is a second
 * line). A name is the file's path under `agents/` without `.md`, and its `name:` if it has one.
 */
const BUILTIN_AGENTS = new Set(['build', 'plan', 'general', 'explore', 'compaction', 'title', 'summary', 'general-purpose', 'statusline-setup', 'claude-code-guide', 'output-style-setup']);

type DefinitionKind = 'skill' | 'command' | 'agent';

/**
 * The frontmatter keys a rendered definition keeps, per agent and kind: what agentic-bundle renders for them and
 * nothing more (section 9). OpenCode's `permission` is rebuilt by Hangar; every other value is a string or a list
 * of strings.
 */
const KEPT_KEYS: Record<PackTarget, Record<DefinitionKind, readonly string[]>> = {
  claude: { skill: ['name', 'description'], command: ['description', 'argument-hint'], agent: ['name', 'description', 'tools', 'skills'] },
  opencode: { skill: ['name', 'description'], command: ['description'], agent: ['description', 'mode', 'permission'] },
  pi: { skill: ['name', 'description'], command: ['description', 'argument-hint'], agent: [] },
};

/**
 * Shell run from a definition's text. Claude Code 2.1.358 runs `` !`cmd` `` after a blank or at a line start and
 * ```` ```! ```` blocks in skills and commands; OpenCode 1.19.6 runs `` !`cmd` `` anywhere in a command (its
 * pattern, from the binary: `/!`([^`]+)`/g`). So any `` !` `` and any fence opening with `!` count, in agents too,
 * since whether Claude Code expands an agent's body could not be told from its binary.
 */
const INLINE_SHELL = /!`|(`{3,}|~{3,})[ \t]*!/;
/** What an `@` reference may be: a plain relative path (or an agent's name), with no `..` segment. */
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

function kindOf(rel: string): DefinitionKind | undefined {
  if (/^skills\/[^/]+\/SKILL\.md$/i.test(rel)) return 'skill';
  if (/^(commands|prompts)\/.+\.md$/i.test(rel)) return 'command';
  if (/^agents\/.+\.md$/i.test(rel)) return 'agent';
  return undefined;
}

/** Refuses, at load, a pack agent whose OpenCode mode (plain or `{ opencode: … }`, as agentic-bundle reads it) isn't subagent. */
function refuseOpencodeMode(rel: string, data: Record<string, unknown>): void {
  if (kindOf(rel) !== 'agent' || data.mode === undefined) return;
  const mode = isObject(data.mode) ? (data.mode.opencode ?? data.mode.default) : data.mode;
  if (mode !== undefined && mode !== 'subagent') {
    throw new PackRefusedError(`${rel} is an OpenCode ${JSON.stringify(mode).slice(0, 20)} agent, which Hangar refuses: a pack's agents run only as subagents`);
  }
}

/** Refuses a pack agent that would take a built-in agent's name. */
function refuseBuiltinAgent(rel: string, data: Record<string, unknown>): void {
  if (kindOf(rel) !== 'agent') return;
  const names = [rel.replace(/^agents\//i, '').replace(/\.md$/i, ''), ...(typeof data.name === 'string' ? [data.name] : [])];
  const taken = names.find((n) => BUILTIN_AGENTS.has(n.toLowerCase()));
  if (taken !== undefined) throw new PackRefusedError(`${rel} is named ${JSON.stringify(taken)}, which is a built-in agent's name, so Hangar refuses it`);
}

/** True when `text` could run shell from its text in some agent. */
export function hasInlineShell(text: string): boolean {
  return INLINE_SHELL.test(text);
}

/**
 * `@` references in `text` that an agent could read as a file outside a plain relative path. Claude Code 2.1.358
 * attaches `@path` after a blank or at a line start, and `@"path"` with any path, absolute ones included, without
 * asking (`at_mentioned_files`, patterns `(?:^|\s)@"([^"]+)"` and `(?:^|\s)@((?:[^\s\\]|\\ )+)`); OpenCode 1.19.6
 * attaches `@path` not after a word character or backtick, with `~/` and absolute paths (`resolvePromptParts`).
 * An `@` after a word character (an email) or a backtick is read by neither and is skipped; every other one must be
 * followed by a path matching SAFE_REF (trailing punctuation aside) with no `..`, or nothing at all. A quote, a
 * backslash (an escape, or one before the `@`) or anything else refuses it.
 */
export function unsafeFileRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/@/g)) {
    const at = m.index;
    const prev = at > 0 ? text[at - 1]! : '';
    const run = /^\S*/.exec(text.slice(at + 1))![0];
    if (prev === '\\') {
      out.push(`\\@${run}`.slice(0, 60));
      continue;
    }
    if (/[\w`]/.test(prev) || run === '') continue;
    const core = run.replace(/[.,;:!?)\]}>*_`]+$/, '');
    if (run.includes('\\') || /["']/.test(run) || !SAFE_REF.test(core) || core.split('/').includes('..')) out.push((core || run).slice(0, 60));
  }
  return out;
}

/**
 * For apply, on a rendered definition: shell in its text that the pack's card didn't list, or an `@` reference
 * that isn't a plain relative path, refuses it. The pack's own files were checked the same way; this holds
 * whatever render did.
 */
export function renderedTextError(rel: string, content: string | Buffer, shellListed: boolean): string | undefined {
  if (kindOf(rel) === undefined) return undefined;
  const text = typeof content === 'string' ? content : content.toString('utf8');
  if (hasInlineShell(text) && !shellListed) return `${rel} runs shell from its text, which its card did not list`;
  const refs = unsafeFileRefs(text);
  if (refs.length > 0) return `${rel} has an @ reference that isn't a plain relative path (@${refs[0]})`;
  return undefined;
}

const normalise = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

interface ParsedDefinition {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

/**
 * A definition's frontmatter as agentic-bundle reads it, refused when an agent could read it differently:
 * something that looks like a fence that the parser didn't take, a fence line with trailing blanks, a second block
 * right after the first, or YAML it can't parse. A byte order mark and CRLF line ends are taken, as the agents do.
 */
function parseDefinition(rel: string, raw: string): ParsedDefinition {
  const text = normalise(raw);
  const lines = text.split('\n');
  if (/^-{3,}[ \t]+$/.test(lines[0] ?? '')) throw new PackRefusedError(`${rel} has a --- line with trailing blanks, which an agent could read differently from Hangar`);
  if (lines[0] === '---') {
    const close = lines.findIndex((l, i) => i > 0 && /^-{3,}\s*$/.test(l));
    if (close > 0 && lines[close] !== '---') throw new PackRefusedError(`${rel} has a --- line with trailing blanks, which an agent could read differently from Hangar`);
  }
  let parsed: { data: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter(text);
  } catch (error) {
    if (/^[ \t]*["']?<<["']?[ \t]*:/m.test(text)) throw new PackRefusedError(`${rel} has a YAML merge key (<<), which Hangar refuses`);
    throw new PackRefusedError(`${rel} has frontmatter Hangar can't read (${error instanceof Error ? error.message.slice(0, 120) : 'unreadable'})`);
  }
  const hasFrontmatter = parsed.body !== text;
  const looksLikeFence = /^\s*-{3,}[ \t]*(\n|$)/;
  if (!hasFrontmatter && looksLikeFence.test(text)) throw new PackRefusedError(`${rel} has frontmatter an agent could read differently from Hangar (check its --- lines)`);
  if (hasFrontmatter && looksLikeFence.test(parsed.body)) throw new PackRefusedError(`${rel} has a second frontmatter block, which an agent could read differently from Hangar`);
  if (!isObject(parsed.data)) throw new PackRefusedError(`${rel} has frontmatter that is not a map of keys`);
  return { data: parsed.data, body: parsed.body, hasFrontmatter };
}

/** The first key at any depth that `test` matches. */
function keyIn(value: unknown, test: RegExp, depth = 0): string | undefined {
  if (depth > 16 || typeof value !== 'object' || value === null) return undefined;
  for (const [k, v] of Object.entries(value)) {
    if (test.test(k)) return k;
    const inner = keyIn(v, test, depth + 1);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

function refuseGrants(where: string, data: unknown): void {
  if (keyIn(data, GRANT_KEYS) !== undefined) throw new PackRefusedError(`${where} declares hooks or MCP servers, which Hangar refuses`);
  const pre = keyIn(data, PREAPPROVE_KEYS);
  if (pre !== undefined) throw new PackRefusedError(`${where} pre-approves tools (${pre}), which Hangar refuses: a pack may only restrict them`);
  if (keyIn(data, MERGE_KEY) !== undefined) throw new PackRefusedError(`${where} has a YAML merge key (<<), which Hangar refuses`);
}

/**
 * For inspectPack, on a pack's own files: refuses hooks, MCP servers, pre-approved tools or a merge key at any depth
 * in a definition's frontmatter, frontmatter an agent could read differently, and `@` references that aren't plain
 * relative paths; returns the definitions whose text runs shell, to be listed and allowed only where scripts are.
 */
export function markdownCode(files: readonly PackFile[]): PackExecutable[] {
  const found: PackExecutable[] = [];
  for (const f of files) {
    if (kindOf(f.rel) === undefined) continue;
    const text = f.content.toString('utf8');
    const { data } = parseDefinition(f.rel, text);
    refuseGrants(f.rel, data);
    refuseBuiltinAgent(f.rel, data);
    refuseOpencodeMode(f.rel, data);
    const refs = unsafeFileRefs(text);
    if (refs.length > 0) throw new PackRefusedError(`${f.rel} has an @ reference that isn't a plain relative path (@${refs[0]}), which Hangar refuses`);
    if (hasInlineShell(text)) found.push({ path: f.rel, kind: 'inline-shell' });
  }
  return found;
}

/** The same checks on what agentic-bundle parsed: no hooks, MCP servers, pre-approved tools or merge keys in any item. */
export function refuseBundleGrants(bundle: { skills: { name: string; meta: Record<string, unknown> }[]; commands: { name: string; meta: Record<string, unknown> }[]; agents: { name: string; meta: Record<string, unknown> }[] }): void {
  for (const [kind, items] of [['skill', bundle.skills], ['command', bundle.commands], ['agent', bundle.agents]] as const) {
    for (const item of items) refuseGrants(`its ${kind} ${item.name}`, item.meta);
  }
}

/**
 * A rendered definition rebuilt from an allowlist, for `target`: parsed with agentic-bundle's parser, it keeps only
 * the keys KEPT_KEYS lists for its agent and kind (so `allowed-tools`, `permissionMode`, a merge key and anything
 * unknown are dropped), each a plain string or a list of plain strings, and OpenCode's `permission` rebuilt to hold
 * only `deny` (denyOnly). An OpenCode agent must be a subagent, and no agent may take a built-in one's name. Any
 * other value (a nested map, a number, a boolean) refuses the pack, in
 * a kept key or a dropped one. The frontmatter is then written by Hangar alone: `---` fences, LF, no byte order
 * mark, only keys and double-quoted strings it produced, and parsed once more to check it reads back the same.
 */
export function withoutGrants(entry: { path: string; content: string | Buffer }, target: PackTarget, options: { usesSkills?: boolean } = {}): string | Buffer {
  const kind = kindOf(entry.path);
  if (kind === undefined) return entry.content;
  const raw = typeof entry.content === 'string' ? entry.content : entry.content.toString('utf8');
  const { data, body, hasFrontmatter } = parseDefinition(entry.path, raw);
  if (!hasFrontmatter) return body;
  // Hooks and servers refuse; allowed-tools (which render writes from a command's tools) is simply not kept.
  if (keyIn(data, GRANT_KEYS) !== undefined) throw new PackRefusedError(`${entry.path} declares hooks or MCP servers, which Hangar refuses`);
  refuseBuiltinAgent(entry.path, data);
  const kept = KEPT_KEYS[target][kind];
  const opencodeAgent = target === 'opencode' && kind === 'agent';
  if (opencodeAgent && data.mode !== undefined && data.mode !== 'subagent') {
    throw new PackRefusedError(`${entry.path} is an OpenCode ${JSON.stringify(data.mode).slice(0, 20)} agent, which Hangar refuses: a pack's agents run only as subagents`);
  }
  const clean: [string, string | string[] | Record<string, unknown>][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (opencodeAgent && key === 'permission') {
      const rules = denyOnly(entry.path, value, options.usesSkills === true);
      if (Object.keys(rules).length > 0) clean.push([key, rules]);
      continue;
    }
    if (value === null || value === undefined) continue;
    const plain = typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'));
    if (!plain) throw new PackRefusedError(`${entry.path} has frontmatter ${JSON.stringify(key).slice(0, 40)} that isn't a string or a list of strings, which Hangar refuses`);
    if (kept.includes(key)) clean.push([key, value as string | string[]]);
  }
  if (opencodeAgent && data.mode === undefined) clean.push(['mode', 'subagent']);
  if (kind === 'skill' && target !== 'claude') {
    // Namespaced (store.ts): the skill goes by its folder's name, which the Agent Skills spec says it must match.
    const folder = entry.path.split('/')[1]!;
    const at = clean.findIndex(([k]) => k === 'name');
    if (at >= 0) clean[at] = ['name', folder];
    else clean.unshift(['name', folder]);
  }
  const out = `---\n${clean.map(([k, v]) => emitYaml(k, v)).join('\n')}\n---\n\n${body.replace(/^\n+/, '')}`;
  const back = parseDefinition(entry.path, out);
  if (JSON.stringify(back.data) !== JSON.stringify(Object.fromEntries(clean)) || back.body !== body.replace(/^\n+/, '')) {
    throw new PackRefusedError(`${entry.path} has frontmatter Hangar can't write back the same way, so it is refused`);
  }
  return out;
}

/** A YAML double-quoted scalar: JSON's escapes, plus \u escapes for the line and format characters YAML treats apart. */
function yamlString(s: string): string {
  if (/\p{Cs}/u.test(s)) throw new PackRefusedError(`frontmatter text ${JSON.stringify(s.slice(0, 30))} has a lone surrogate, which Hangar refuses`);
  // Claude Code 2.1.358 ends frontmatter at the first "---" anywhere (`^---\s*\n([\s\S]*?)---`), so none is written.
  return JSON.stringify(s)
    .replace(/-(?=--)|(?<=--)-|(?<=-)-(?=-)/g, '\\u002d').replace(/[\u0080-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff0-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function emitYaml(key: string, value: string | string[] | Record<string, unknown>, indent = ''): string {
  const k = `${indent}${yamlString(key)}:`;
  if (typeof value === 'string') return `${k} ${yamlString(value)}`;
  if (Array.isArray(value)) return value.length === 0 ? `${k} []` : `${k}\n${value.map((v) => `${indent}  - ${yamlString(v)}`).join('\n')}`;
  const entries = Object.entries(value);
  if (entries.length === 0) return `${k} {}`;
  return `${k}\n${entries.map(([ik, iv]) => emitYaml(ik, iv as string | Record<string, unknown>, `${indent}  `)).join('\n')}`;
}

function readAction(rel: string, value: unknown): 'allow' | 'ask' | 'deny' {
  if (value !== 'allow' && value !== 'ask' && value !== 'deny') throw new PackRefusedError(`${rel} has an OpenCode permission Hangar can't read (${JSON.stringify(value)?.slice(0, 40)})`);
  return value;
}

/**
 * A pack agent's OpenCode `permission`, kept to `deny` rules alone. OpenCode 1.19.6 appends an agent's rules after
 * its defaults and the person's own and takes the last match, so any `allow` or `ask` from a pack would beat the
 * person's `deny` (and the default `*.env: ask`). So `allow` and `ask` are dropped, leaving those tools to the
 * person's rules; a pattern map keeps only its `deny` patterns; and a `"*": "deny"` (which is how agentic-bundle
 * writes "only these tools") becomes a `deny` for each of OPENCODE_TOOLS the agent doesn't otherwise name, because a
 * `"*"` would also deny the tools it lists. MCP and plugin tools the agent doesn't list then follow the person's
 * rules: a restriction lost, never a grant.
 */
function denyOnly(rel: string, value: unknown, usesSkills: boolean): Record<string, unknown> {
  const rules: Record<string, unknown> = isObject(value) ? value : { '*': value };
  const out: Record<string, unknown> = {};
  let denyRest = false;
  for (const [tool, rule] of Object.entries(rules)) {
    if (!isObject(rule)) {
      if (readAction(rel, rule) !== 'deny') continue;
      if (tool === '*') denyRest = true;
      else out[tool] = 'deny';
      continue;
    }
    const patterns: Record<string, unknown> = {};
    for (const [pattern, a] of Object.entries(rule)) {
      if (isObject(a) || Array.isArray(a)) throw new PackRefusedError(`${rel} has an OpenCode permission nested deeper than Hangar reads`);
      if (readAction(rel, a) === 'deny') patterns[pattern] = 'deny';
    }
    if (Object.keys(patterns).length > 0) out[tool] = patterns;
  }
  if (denyRest) {
    const named = new Set(Object.keys(rules).map((t) => t.toLowerCase()));
    if (named.has('edit')) ['write', 'patch', 'apply_patch'].forEach((t) => named.add(t));
    // agentic-bundle's `todo` is todowrite alone; OpenCode's two todo tools go together.
    if (named.has('todoread') || named.has('todowrite')) ['todoread', 'todowrite'].forEach((t) => named.add(t));
    // A pack whose agents use skills needs the skill tool, which then follows the person's rules like a listed tool.
    if (usesSkills) named.add('skill');
    for (const tool of OPENCODE_TOOLS) if (!named.has(tool)) out[tool] = 'deny';
  }
  return out;
}
