/**
 * The packs Hangar has (docs/architecture.md, section 9), from one source (sources.ts): the pinned first-party
 * packs, or, for development, the pack folders in `developmentPacks`. Each is checked by the pack policy with the
 * trust its source vouches for, written to a private folder of its own under the state directory, and read with
 * agentic-bundle from there. `GET /api/packs` shows them; a launch applies the chosen ones to its session folder
 * only, never to the project or the agent's own configuration.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NAMESPACED_TARGETS, PACK_LIMITS, namespacedName, packOrder, packPathError, packText, type PackChoice, type PackItem, type PackLayout, type PackSourceRef, type PackView } from '../protocol/packs.ts';
import { packInstructions, readBundle, renderPack, type Bundle, type Entry } from './bundle-adapter.ts';
import { PACK_PINS, type PackPin } from './pins.ts';
import { inspectPack, packContentHash, refuseBundleGrants, renderedEntryError, renderedTextError, withoutGrants } from './policy.ts';
import { readPackFolder } from './folder.ts';
import { DevelopmentFolderSource, NpmPinnedSource, type PackCandidate, type PackSource, type PackTrust, type TarballFetcher } from './sources.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

export { integrityOf, type TarballFetcher } from './sources.ts';

export interface PackStoreOptions {
  /** `<state>`: packs are kept in `<state>/packs/`. */
  stateDir: string;
  /** The settings' `developmentPacks`: a folder of pack folders, loaded instead of the pins. */
  developmentPacks: string | null;
  /** The settings' `runUnverifiedDevelopmentScripts`: may development packs have skill scripts (default no). */
  runUnverifiedDevelopmentScripts?: boolean;
  /** The absolute path of the user settings file, named where a setting is what's missing. */
  settingsFile?: string;
  /** The pins; tests give fixture packs with their own hashes. */
  pins?: Readonly<Record<string, PackPin>>;
  fetchTarball?: TarballFetcher;
  log?: (line: string) => void;
}

interface Loaded {
  view: PackView;
  bundle?: Bundle;
  /** The checked copy on disk (usage providers run from it). */
  dir?: string;
}

/** What a launch gets: the folders to name with the agent's flags, one file with every pack's instructions, and what was applied. */
export interface AppliedPacks {
  choices: PackChoice[];
  folders: string[];
  instructionsFile?: string;
  /** The names the session's skills, commands and agents go by in the agent (namespaced for OpenCode and pi). */
  names: PackNames;
}

export interface PackNames {
  skills: string[];
  commands: string[];
  agents: string[];
}

/**
 * `bundle` with every skill, command and agent named namespacedName(pack, name), and each agent's `skills` with it,
 * so render writes `skills/<pack>-<skill>/` (the folder must match the name for the Agent Skills spec, which pi
 * checks), `agents/<pack>-<agent>.md` and `commands/<pack>-<command>.md`.
 */
function namespaced(bundle: Bundle, pack: string): Bundle {
  const ns = (n: string): string => namespacedName(pack, n);
  for (const [kind, list] of [['skill', bundle.skills], ['command', bundle.commands], ['agent', bundle.agents]] as const) {
    const seen = new Map<string, string>();
    for (const { name } of list) {
      const other = seen.get(ns(name).toLowerCase());
      if (other !== undefined) throw new PackRefusedError(`${pack}'s ${kind}s ${JSON.stringify(other)} and ${JSON.stringify(name)} would both be named ${JSON.stringify(ns(name))} in OpenCode and pi`);
      seen.set(ns(name).toLowerCase(), name);
    }
  }
  const skillNames = new Set(bundle.skills.map((s) => s.name));
  const skillsOf = (value: unknown): unknown => {
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every((v) => typeof v === 'string'))) return value;
    return [value].flat().flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean).map((s) => (skillNames.has(s) ? ns(s) : s));
  };
  return {
    ...bundle,
    skills: bundle.skills.map((s) => ({ ...s, name: ns(s.name) })),
    commands: bundle.commands.map((c) => ({ ...c, name: ns(c.name) })),
    agents: bundle.agents.map((a) => ({ ...a, name: ns(a.name), meta: a.meta.skills === undefined ? a.meta : { ...a.meta, skills: skillsOf(a.meta.skills) } })),
  };
}

/** Caps on what rendering may write for one session, checked here whatever the renderer does. */
const RENDER_LIMITS = { maxEntries: PACK_LIMITS.maxFiles * 4, maxEntryBytes: PACK_LIMITS.maxFileBytes * 2, maxTotalBytes: PACK_LIMITS.maxTotalBytes * 4 } as const;

export class PackStore {
  readonly #o: PackStoreOptions;
  readonly #source: PackSource;
  #packs = new Map<string, Loaded>();
  readonly #refusals = new Map<string, string>();
  #loading: Promise<void> | undefined;
  readonly #loaded: (() => void)[] = [];

  constructor(options: PackStoreOptions) {
    this.#o = options;
    this.#source =
      options.developmentPacks !== null
        ? new DevelopmentFolderSource(options.developmentPacks, { runUnverifiedScripts: options.runUnverifiedDevelopmentScripts === true, ...(options.settingsFile !== undefined && { settingsFile: options.settingsFile }) })
        : new NpmPinnedSource({ pins: options.pins ?? PACK_PINS, cacheDir: path.join(options.stateDir, 'packs', 'tarballs'), ...(options.fetchTarball !== undefined && { fetchTarball: options.fetchTarball }) });
  }

  get #root(): string {
    return path.join(this.#o.stateDir, 'packs');
  }

  /** Loads every pack once (again after `reload`). Never throws: a pack that can't be used has an error. */
  load(): Promise<void> {
    this.#loading ??= this.#loadAll().then(() => {
      for (const fn of this.#loaded) {
        try {
          fn();
        } catch {
          // A listener's failure is its own.
        }
      }
    });
    return this.#loading;
  }

  /** Called after every load, the first and each reload (the usage providers re-check consent then). */
  onLoaded(fn: () => void): void {
    this.#loaded.push(fn);
  }

  /** Packs come from a development folder, read again each time the dashboard asks. */
  get development(): boolean {
    return this.#source.kind === 'development';
  }

  reload(): Promise<void> {
    this.#loading = undefined;
    return this.load();
  }

  views(): PackView[] {
    return [...this.#packs.values()]
      .map((p) => (this.#refusals.has(p.view.name) ? { ...p.view, lastRefusal: this.#refusals.get(p.view.name)! } : p.view))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  /**
   * What to run for a pack's usage provider (usage-provider/1, section 6.13): its checked copy and the script in
   * it. The copy is hashed again first and must be what was checked, so nothing another process changed there
   * since the load runs. An error says why it can't run.
   */
  providerRun(pack: string, id: string): { ok: true; dir: string; script: string; args: string[]; env: string[] } | { ok: false; error: string } {
    const loaded = this.#packs.get(pack);
    if (loaded === undefined) return { ok: false, error: `the pack ${pack} isn't loaded` };
    if (loaded.view.error !== undefined || loaded.dir === undefined) return { ok: false, error: `the pack ${pack} can't be used: ${loaded.view.error ?? 'it has no checked copy'}` };
    const decl = loaded.view.usageProviders.find((p) => p.id === id);
    if (decl === undefined) return { ok: false, error: `the pack ${pack} no longer declares it` };
    let hash: string;
    try {
      hash = packContentHash(readPackFolder(loaded.dir));
    } catch {
      hash = '';
    }
    if (hash !== loaded.view.contentHash) return { ok: false, error: `the checked copy of ${pack} changed on disk; reload packs to check it again` };
    return { ok: true, dir: loaded.dir, script: path.join(loaded.dir, ...decl.script.split('/')), args: [...decl.args], env: [...decl.env] };
  }

  /** Why a launch with `names` was refused, for their cards (section 9); `undefined` after one that worked. */
  noteLaunch(names: readonly string[], refusal: string | undefined): void {
    for (const name of names) {
      if (refusal === undefined) this.#refusals.delete(name);
      else this.#refusals.set(name, packText(refusal, PACK_LIMITS.maxDescriptionChars * 2));
    }
  }

  /** The packs `chosen` brings in, requirements first; an error names what's wrong. */
  resolve(chosen: readonly string[]): { ok: true; order: string[] } | { ok: false; error: string } {
    const result = packOrder(chosen, (name) => {
      const p = this.#packs.get(name);
      return p === undefined ? undefined : p.view.requires;
    });
    if (!result.ok) return result;
    for (const name of result.order) {
      const p = this.#packs.get(name)!;
      if (p.view.error !== undefined || p.bundle === undefined) return { ok: false, error: `${name} can't be used: ${p.view.error ?? 'not loaded'}` };
    }
    return result;
  }

  /** The packs `chosen` brings in, as the session records them (name, version, source, content hash). */
  choices(chosen: readonly string[]): { ok: true; choices: PackChoice[] } | { ok: false; error: string } {
    const resolved = this.resolve(chosen);
    if (!resolved.ok) return resolved;
    return { ok: true, choices: resolved.order.map((name) => choiceOf(this.#packs.get(name)!.view)) };
  }

  /**
   * Renders `chosen` (with their requirements) for `layout` into `<sessionDir>/packs/`, replacing what a previous
   * run of the session left there. Every entry is checked here before it is written (a relative path inside the
   * folder, no link on the way, within the caps), whatever the renderer promises. Throws PackRefusedError when a
   * pack can't be used.
   */
  apply(chosen: readonly string[], layout: PackLayout, sessionDir: string): AppliedPacks {
    const resolved = this.resolve(chosen);
    if (!resolved.ok) throw new PackRefusedError(resolved.error);
    const base = path.join(sessionDir, 'packs');
    rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const folders: string[] = [];
    const written = new Set<string>();
    const instructions: string[] = [];
    const names: PackNames = { skills: [], commands: [], agents: [] };
    // Packs' prose names their items as written (`tester`, `/plan`); where they are renamed, the agent is told how.
    const renamed: string[] = [];
    // Across the session's packs too: pi keeps the first of a name and OpenCode the last, so a shared name refuses.
    const owners = new Map<string, string>();
    let total = 0;
    for (const name of resolved.order) {
      const { bundle, view } = this.#packs.get(name)!;
      const shellListed = view.executables.some((e) => e.kind === 'inline-shell');
      const dir = layout.oneFolder ? path.join(base, layout.target) : path.join(base, name);
      if (!folders.includes(dir)) folders.push(dir);
      const source = NAMESPACED_TARGETS.includes(layout.target) ? namespaced(bundle!, name) : bundle!;
      if (source !== bundle) {
        const pairs = (kind: string, from: readonly { name: string }[], to: readonly { name: string }[], mark = ''): string[] =>
          from.map((item, i) => `${kind} ${mark}${item.name} → ${mark}${to[i]!.name}`);
        const items = [
          ...pairs('skill', bundle!.skills, source.skills),
          ...pairs('command', bundle!.commands, source.commands, '/'),
          ...(layout.target === 'pi' ? [] : pairs('agent', bundle!.agents, source.agents)),
        ];
        if (items.length > 0) renamed.push(`The ${name} pack's items are named differently in this session; where its text names one, use the new name:\n\n${items.map((i) => `- ${i}`).join('\n')}\n`);
      }
      if (source !== bundle) {
        const kinds = [['skill', source.skills], ['command', source.commands], ...(layout.target === 'pi' ? [] : [['agent', source.agents] as const])] as const;
        for (const [kind, list] of kinds) {
          for (const item of list) {
            const key = `${kind}:${item.name.toLowerCase()}`;
            const other = owners.get(key);
            if (other !== undefined && other !== name) throw new PackRefusedError(`${other} and ${name} both add a ${kind} named ${JSON.stringify(item.name)} in ${layout.target === 'pi' ? 'pi' : 'OpenCode'}, so they can't be used together`);
            owners.set(key, name);
          }
        }
      }
      names.skills.push(...source.skills.map((s) => s.name));
      names.commands.push(...source.commands.map((c) => c.name));
      if (layout.target !== 'pi') names.agents.push(...source.agents.map((a) => a.name));
      const entries = renderPack(source, layout.target, dir, (m) => this.#o.log?.(`pack ${name}: ${m}`));
      // OpenCode's skill tool follows the person's rules for a pack that ships skills or an agent that names some.
      const usesSkills = source.skills.length > 0 || source.agents.some((a) => a.meta['skills'] !== undefined);
      for (const rendered of entries) {
        // A pack may restrict tools, never pre-approve them (withoutGrants, section 9).
        const entry: Entry = { ...rendered, content: withoutGrants(rendered, layout.target, { usesSkills }) };
        const key = `${dir}\0${entry.path.toLowerCase()}`;
        if (written.has(key)) throw new PackRefusedError(`${name} writes ${entry.path}, which another chosen pack writes too`);
        written.add(key);
        const refused = renderedEntryError(layout.target, entry.path, entryJson(entry)) ?? renderedTextError(entry.path, entry.content, shellListed);
        if (refused !== undefined) throw new PackRefusedError(`${name}: ${refused}`);
        if (written.size > RENDER_LIMITS.maxEntries) throw new PackRefusedError(`the chosen packs render more than ${RENDER_LIMITS.maxEntries} files`);
        total += writeEntry(dir, entry, base);
        if (total > RENDER_LIMITS.maxTotalBytes) throw new PackRefusedError('the chosen packs render more than the size limit');
      }
      const text = packInstructions(bundle!);
      if (text !== undefined) instructions.push(`<!-- ${name} ${bundle!.version} (Hangar Crew pack) -->\n\n${text}\n`);
    }
    if (renamed.length > 0) instructions.unshift(`<!-- Names in this session (Agent Hangar) -->\n\n${renamed.join('\n')}`);
    let instructionsFile: string | undefined;
    if (instructions.length > 0) {
      instructionsFile = path.join(base, 'instructions.md');
      writeFileSync(instructionsFile, instructions.join('\n'), { mode: 0o600 });
    }
    const choices = resolved.order.map((name) => choiceOf(this.#packs.get(name)!.view));
    return { choices, folders, names, ...(instructionsFile !== undefined && { instructionsFile }) };
  }

  async #loadAll(): Promise<void> {
    const next = new Map<string, Loaded>();
    for (const candidate of await this.#source.resolve()) next.set(candidate.name, await this.#loadOne(candidate));
    // A requirement that is missing, in a cycle, or can't be used itself is an error on the pack's card.
    for (const [name, pack] of next) {
      if (pack.view.error !== undefined) continue;
      const order = packOrder([name], (n) => next.get(n)?.view.requires);
      const broken = order.ok ? order.order.find((n) => next.get(n)!.view.error !== undefined) : undefined;
      const error = !order.ok ? order.error : broken !== undefined ? `it requires ${broken}, which can't be used` : undefined;
      if (error !== undefined) {
        pack.view = { ...pack.view, error: packText(error, 500) };
        delete pack.bundle;
      }
    }
    this.#packs = next;
    this.#prune(next);
  }

  /** Removes the checked copies no pack uses any more (a development folder leaves one per edit). */
  #prune(keep: Map<string, Loaded>): void {
    const dir = path.join(this.#root, 'source');
    const inUse = new Set([...keep.values()].map((p) => (p.view.contentHash === '' ? '' : `${p.view.name}-${p.view.contentHash.slice(0, 16)}`)));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) if (!inUse.has(name)) rmSync(path.join(dir, name), { recursive: true, force: true });
  }

  /** resolve → fetch → verify → read, then the policy with the source's trust. */
  async #loadOne(candidate: PackCandidate): Promise<Loaded> {
    try {
      const artifact = await this.#source.fetch(candidate);
      const trust = this.#source.verify(candidate, artifact);
      const files = this.#source.read(candidate, artifact);
      return await this.#fromFiles(candidate, files, trust);
    } catch (error) {
      return { view: failed(candidate, error) };
    }
  }

  async #fromFiles(candidate: PackCandidate, files: PackFile[], trust: PackTrust): Promise<Loaded> {
    const { name, source } = candidate;
    const inspected = inspectPack(files, { name, ...(candidate.version !== undefined && { version: candidate.version }) }, trust.mayRunCode, trust.noCodeReason);
    // Written fresh, checked files only, at every load (never reused: another process of the person's could have
    // added to an old copy), to a folder named by their hash: agentic-bundle reads from there. What it read is
    // hashed again and must be what was checked. apply() renders from the bundle in memory, so nothing on disk
    // reaches a session after this.
    const dir = path.join(this.#root, 'source', `${name}-${inspected.contentHash.slice(0, 16)}`);
    rmSync(dir, { recursive: true, force: true });
    const tmp = `${dir}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    for (const f of files) writeEntry(tmp, { type: 'file', path: f.rel, content: f.content, executable: f.executable }, tmp);
    renameSync(tmp, dir);
    const { bundle, errors } = await readBundle(dir);
    if (packContentHash(readPackFolder(dir)) !== inspected.contentHash) throw new PackRefusedError('its checked copy changed while it was read');
    refuseBundleGrants(bundle);
    if (errors.length > 0) throw new PackRefusedError(`agentic-bundle refuses it: ${errors[0]}`);
    const item = (i: { name: string; meta: Record<string, unknown> }): PackItem => ({
      name: packText(i.name, PACK_LIMITS.maxNameChars),
      description: packText(i.meta['description'], PACK_LIMITS.maxDescriptionChars),
    });
    const view: PackView = {
      name,
      version: inspected.version,
      description: packText(bundle.manifest['description'], PACK_LIMITS.maxDescriptionChars),
      requires: inspected.requires,
      skills: bundle.skills.map(item),
      commands: bundle.commands.map(item),
      agents: bundle.agents.map((a) => ({ ...item(a), ...(a.meta['mode'] !== undefined && { note: 'Its mode applies in OpenCode only (always subagent); Claude Code and pi ignore it.' }) })),
      executables: inspected.executables,
      usageProviders: inspected.usageProviders.map((p) => ({ id: p.id, label: p.label, script: p.script, args: [...p.args], intervalSeconds: p.intervalSeconds, env: [...p.env] })),
      contentHash: inspected.contentHash,
      source,
      verified: trust.verified,
    };
    return { view, bundle, dir };
  }
}

function choiceOf(view: PackView): PackChoice {
  return { name: view.name, version: view.version, source: view.source, contentHash: view.contentHash };
}

function failed(candidate: PackCandidate, error: unknown): PackView {
  const source: PackSourceRef = candidate.source;
  const message = error instanceof PackRefusedError ? error.message : `it could not be read (${error instanceof Error ? error.message : String(error)})`;
  return { name: candidate.name, version: candidate.version ?? '', description: '', requires: [], skills: [], commands: [], agents: [], executables: [], usageProviders: [], contentHash: '', source, verified: false, error: packText(message, 500) };
}

/**
 * Writes one entry under `dir` (itself inside `root`) and returns its size, after checking it again: a relative
 * path by the pack path rules, that stays inside `dir`, with no link anywhere between `root` and it, within the
 * size cap, and nothing already at that path. Nothing lands outside `dir`. Exported for its tests.
 */
export function writeEntry(dir: string, entry: Entry, root: string): number {
  const bad = packPathError(entry.path);
  if (bad !== undefined) throw new PackRefusedError(`a rendered file has ${bad}`);
  const abs = path.join(dir, ...entry.path.split('/'));
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new PackRefusedError(`a rendered file would land outside the session folder (${entry.path})`);
  if (entry.type !== 'file') throw new PackRefusedError(`a rendered entry is not a file (${entry.path})`);
  const content = entry.content;
  const size = Buffer.byteLength(content);
  if (size > RENDER_LIMITS.maxEntryBytes) throw new PackRefusedError(`a rendered file is too large (${entry.path})`);
  // No link between the root and the file: each folder on the way is created here or was, as a plain folder.
  let at = root;
  for (const part of path.relative(root, path.dirname(abs)).split(path.sep).filter((p) => p !== '')) {
    at = path.join(at, part);
    const st = lstatOrUndefined(at);
    if (st === undefined) mkdirSync(at, { mode: 0o700 });
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new PackRefusedError(`a rendered file's folder is not a plain folder (${entry.path})`);
  }
  // The folder was emptied and no path is written twice, so anything there is unexpected (lstat, not exists: a
  // dangling link counts). `wx` creates the file or fails, so nothing is written through a link or a hard link.
  if (lstatOrUndefined(abs) !== undefined) throw new PackRefusedError(`a rendered file would replace something already there (${entry.path})`);
  const executable = entry.executable === true;
  writeFileSync(abs, content, { mode: executable ? 0o700 : 0o600, flag: 'wx' });
  if (executable) chmodSync(abs, 0o700);
  return size;
}

function lstatOrUndefined(p: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/** A rendered JSON entry's value (a `file` entry parsed), for the manifest checks; undefined when it isn't JSON. */
function entryJson(entry: Entry): unknown {
  if (!entry.path.endsWith('.json')) return undefined;
  try {
    return JSON.parse(typeof entry.content === 'string' ? entry.content : entry.content.toString('utf8'));
  } catch {
    return undefined;
  }
}
