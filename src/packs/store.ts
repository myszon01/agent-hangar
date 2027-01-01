/**
 * The packs Hangar has (docs/architecture.md, section 9): the pinned first-party packs, or, for development, the
 * pack folders in `developmentPacks`. Each is checked by the pack policy, written to a private folder of its own
 * under the state directory, and read with agentic-bundle from there. `GET /api/packs` shows them; a launch applies
 * the chosen ones to its session folder only, never to the project or the agent's own configuration.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PACK_INTEGRITY, PACK_LIMITS, PACK_NAME, packOrder, packPathError, packText, type PackItem, type PackLayout, type PackSource, type PackView } from '../protocol/packs.ts';
import { packInstructions, readBundle, renderPack, type Bundle, type Entry } from './bundle-adapter.ts';
import { readPackFolder } from './folder.ts';
import { PACK_PINS, type PackPin } from './pins.ts';
import { inspectPack } from './policy.ts';
import { PackRefusedError, readPackTarball, type PackFile } from './tarball.ts';

/** Gets a pinned pack's tarball bytes (`npm pack`, with no script run); the store checks the integrity. */
export type TarballFetcher = (pin: PackPin, into: string) => Promise<Buffer>;

export interface PackStoreOptions {
  /** `<state>`: packs are kept in `<state>/packs/`. */
  stateDir: string;
  /** The settings' `developmentPacks`: a folder of pack folders, loaded instead of the pins. */
  developmentPacks: string | null;
  /** The pins; tests give fixture packs with their own hashes. */
  pins?: Readonly<Record<string, PackPin>>;
  fetchTarball?: TarballFetcher;
  log?: (line: string) => void;
}

interface Loaded {
  view: PackView;
  bundle?: Bundle;
}

/** What a launch gets: the folders to name with the agent's flags, and one file with every pack's instructions. */
export interface AppliedPacks {
  names: string[];
  folders: string[];
  instructionsFile?: string;
}

export class PackStore {
  readonly #o: PackStoreOptions;
  #packs = new Map<string, Loaded>();
  #loading: Promise<void> | undefined;

  constructor(options: PackStoreOptions) {
    this.#o = options;
  }

  get #root(): string {
    return path.join(this.#o.stateDir, 'packs');
  }

  /** Loads every pack once (again after `reload`). Never throws: a pack that can't be used has an error. */
  load(): Promise<void> {
    this.#loading ??= this.#loadAll();
    return this.#loading;
  }

  /** Packs come from a development folder, read again each time the dashboard asks. */
  get development(): boolean {
    return this.#o.developmentPacks !== null;
  }

  reload(): Promise<void> {
    this.#loading = undefined;
    return this.load();
  }

  views(): PackView[] {
    return [...this.#packs.values()].map((p) => p.view).sort((a, b) => (a.name < b.name ? -1 : 1));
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

  /**
   * Renders `chosen` (with their requirements) for `layout` into `<sessionDir>/packs/`, replacing what a previous
   * run of the session left there. Throws PackRefusedError when a pack can't be used.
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
    for (const name of resolved.order) {
      const { bundle } = this.#packs.get(name)!;
      const dir = layout.oneFolder ? path.join(base, layout.target) : path.join(base, name);
      if (!folders.includes(dir)) folders.push(dir);
      const entries = renderPack(bundle!, layout.target, dir, (m) => this.#o.log?.(`pack ${name}: ${m}`));
      for (const entry of entries) {
        const key = `${dir}\0${entry.path.toLowerCase()}`;
        if (written.has(key)) throw new PackRefusedError(`${name} writes ${entry.path}, which another chosen pack writes too`);
        written.add(key);
        writeEntry(dir, entry);
      }
      const text = packInstructions(bundle!);
      if (text !== undefined) instructions.push(`<!-- ${name} ${bundle!.version} (Hangar Crew pack) -->\n\n${text}\n`);
    }
    let instructionsFile: string | undefined;
    if (instructions.length > 0) {
      instructionsFile = path.join(base, 'instructions.md');
      writeFileSync(instructionsFile, instructions.join('\n'), { mode: 0o600 });
    }
    return { names: resolved.order, folders, ...(instructionsFile !== undefined && { instructionsFile }) };
  }

  async #loadAll(): Promise<void> {
    const next = new Map<string, Loaded>();
    const dev = this.#o.developmentPacks;
    if (dev !== null) {
      for (const name of listFolders(dev)) next.set(name, await this.#loadDevelopment(name, path.join(dev, name)));
    } else {
      for (const [name, pin] of Object.entries(this.#o.pins ?? PACK_PINS)) next.set(name, await this.#loadPinned(name, pin));
    }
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

  async #loadDevelopment(name: string, folder: string): Promise<Loaded> {
    const source: PackSource = { kind: 'development', folder };
    try {
      const files = readPackFolder(folder);
      return await this.#fromFiles(name, files, source, { name }, false, true);
    } catch (error) {
      return { view: failed(name, source, error) };
    }
  }

  async #loadPinned(name: string, pin: PackPin): Promise<Loaded> {
    const source: PackSource = { kind: 'npm', package: pin.package, version: pin.version, integrity: pin.integrity ?? '' };
    try {
      if (pin.integrity === null) throw new PackRefusedError(`${pin.package}@${pin.version} isn't released yet (no integrity pinned in this version of Hangar)`);
      if (!PACK_INTEGRITY.test(pin.integrity)) throw new PackRefusedError('its pinned integrity is not a sha512');
      const cache = path.join(this.#root, 'tarballs');
      mkdirSync(cache, { recursive: true, mode: 0o700 });
      const cached = path.join(cache, `${name}-${pin.version}.tgz`);
      let tgz: Buffer | undefined = existsSync(cached) ? readFileSync(cached) : undefined;
      if (tgz === undefined || integrityOf(tgz) !== pin.integrity) {
        if (this.#o.fetchTarball === undefined) throw new PackRefusedError('it is not downloaded, and this Hangar fetches no packs');
        const work = path.join(cache, `fetch-${process.pid}-${Date.now()}`);
        mkdirSync(work, { recursive: true, mode: 0o700 });
        try {
          tgz = await this.#o.fetchTarball(pin, work);
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
        // Before anything in it is read.
        if (integrityOf(tgz) !== pin.integrity) throw new PackRefusedError(`the downloaded tarball doesn't match the integrity pinned in Hangar's source`);
        writeFileSync(`${cached}.tmp`, tgz, { mode: 0o600 });
        renameSync(`${cached}.tmp`, cached);
      }
      // npm's package.json is the package's, not the pack's: it is left out.
      const files = readPackTarball(tgz).filter((f) => f.rel !== 'package.json');
      return await this.#fromFiles(name, files, source, { name, version: pin.version }, true, true);
    } catch (error) {
      return { view: failed(name, source, error) };
    }
  }

  async #fromFiles(name: string, files: PackFile[], source: PackSource, expected: { name: string; version?: string }, verified: boolean, firstParty: boolean): Promise<Loaded> {
    const inspected = inspectPack(files, expected, firstParty);
    // Written, checked files only, to a folder named by their hash: agentic-bundle reads from there.
    const dir = path.join(this.#root, 'source', `${name}-${inspected.contentHash.slice(0, 16)}`);
    if (!existsSync(path.join(dir, '.complete'))) {
      rmSync(dir, { recursive: true, force: true });
      const tmp = `${dir}.tmp-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      for (const f of files) writeEntry(tmp, { type: 'file', path: f.rel, content: f.content, executable: f.executable });
      writeFileSync(path.join(tmp, '.complete'), `${inspected.contentHash}\n`, { mode: 0o600 });
      renameSync(tmp, dir);
    }
    const { bundle, errors } = await readBundle(dir);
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
      agents: bundle.agents.map(item),
      executables: inspected.executables,
      contentHash: inspected.contentHash,
      source,
      verified,
    };
    return { view, bundle };
  }
}

/** npm's integrity string for these bytes. */
export function integrityOf(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function failed(name: string, source: PackSource, error: unknown): PackView {
  const message = error instanceof PackRefusedError ? error.message : `it could not be read (${error instanceof Error ? error.message : String(error)})`;
  return { name, version: source.kind === 'npm' ? source.version : '', description: '', requires: [], skills: [], commands: [], agents: [], executables: [], contentHash: '', source, verified: false, error: packText(message, 500) };
}

/** Pack folders in a development folder: those with a bundle.json, by a valid pack name. */
function listFolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && PACK_NAME.test(d.name) && existsSync(path.join(dir, d.name, 'bundle.json')))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** Writes one entry under `dir`, after checking its path again: nothing lands outside `dir`. */
function writeEntry(dir: string, entry: Entry): void {
  const bad = packPathError(entry.path);
  if (bad !== undefined) throw new PackRefusedError(`a rendered file has ${bad}`);
  const abs = path.join(dir, ...entry.path.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  let content: string | Buffer;
  if (entry.type === 'json') content = `${JSON.stringify(entry.value, null, 2)}\n`;
  else if (entry.type === 'block') content = `${entry.content.trimEnd()}\n`;
  else content = entry.content;
  const executable = entry.type === 'file' && entry.executable === true;
  writeFileSync(abs, content, { mode: executable ? 0o700 : 0o600 });
  if (executable) chmodSync(abs, 0o700);
}
