/**
 * Where packs come from (docs/architecture.md, section 9). A source lists its packs (resolve), gets one's bytes
 * (fetch), says what they can be trusted with (verify), and gives the files (read). The store runs the pack
 * policy on what `read` returns and never decides trust itself: it is the source's answer, from the source and the
 * pin. v0.1 has two sources; later ones (git repositories, plugin marketplaces, Agent Skills, pi packages, the
 * person's own packs) are more implementations of this interface, not changes to the loader.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { PACK_INTEGRITY, PACK_NAME, type PackSourceRef } from '../protocol/packs.ts';
import { readPackFolder } from './folder.ts';
import type { PackPin } from './pins.ts';
import { PackRefusedError, readPackTarball, type PackFile } from './tarball.ts';

/** One pack a source offers, before anything of it is fetched. */
export interface PackCandidate {
  name: string;
  /** The exact version the source promises, when it pins one. */
  version?: string;
  source: PackSourceRef;
}

/** What a source vouches for, once it has checked what it fetched. */
export interface PackTrust {
  /** The bytes matched a pin shipped in Hangar's source. */
  verified: boolean;
  /** Skill scripts may be applied (still listed in the launcher); code outside a skill never may. */
  mayRunCode: boolean;
  /** When scripts may not be applied: why, and what would allow them, for the pack's card. */
  noCodeReason?: string;
}

export interface PackSource<Artifact = unknown> {
  readonly kind: PackSourceRef['kind'];
  resolve(): Promise<PackCandidate[]>;
  fetch(candidate: PackCandidate): Promise<Artifact>;
  /** Throws PackRefusedError when the artifact isn't what the source promised; reads nothing of it first. */
  verify(candidate: PackCandidate, artifact: Artifact): PackTrust;
  read(candidate: PackCandidate, artifact: Artifact): PackFile[];
}

/** npm's integrity string for these bytes. */
export function integrityOf(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

/** Gets a pinned pack's tarball bytes (`npm pack`, with no script run); the source checks the integrity. */
export type TarballFetcher = (pin: PackPin, into: string) => Promise<Buffer>;

/**
 * The first-party packs pinned in `src/packs/pins.ts`: each at an exact version, its tarball checked against the
 * sha512 there before it is read, and kept in `cacheDir` (checked again at each load).
 */
export class NpmPinnedSource implements PackSource<Buffer> {
  readonly kind = 'npm' as const;
  readonly #pins: Readonly<Record<string, PackPin>>;
  readonly #cacheDir: string;
  readonly #fetch: TarballFetcher | undefined;

  constructor(options: { pins: Readonly<Record<string, PackPin>>; cacheDir: string; fetchTarball?: TarballFetcher }) {
    this.#pins = options.pins;
    this.#cacheDir = options.cacheDir;
    this.#fetch = options.fetchTarball;
  }

  async resolve(): Promise<PackCandidate[]> {
    return Object.entries(this.#pins).map(([name, pin]) => ({ name, version: pin.version, source: { kind: 'npm', package: pin.package, version: pin.version, integrity: pin.integrity ?? '' } }));
  }

  #pin(candidate: PackCandidate): PackPin & { integrity: string } {
    const pin = this.#pins[candidate.name];
    if (pin === undefined) throw new PackRefusedError('it has no pin');
    if (pin.integrity === null) throw new PackRefusedError(`${pin.package}@${pin.version} isn't released yet (no integrity pinned in this version of Hangar)`);
    if (!PACK_INTEGRITY.test(pin.integrity)) throw new PackRefusedError('its pinned integrity is not a sha512');
    return { ...pin, integrity: pin.integrity };
  }

  async fetch(candidate: PackCandidate): Promise<Buffer> {
    const pin = this.#pin(candidate);
    mkdirSync(this.#cacheDir, { recursive: true, mode: 0o700 });
    const cached = path.join(this.#cacheDir, `${candidate.name}-${pin.version}.tgz`);
    if (existsSync(cached)) {
      const kept = readFileSync(cached);
      if (integrityOf(kept) === pin.integrity) return kept;
    }
    if (this.#fetch === undefined) throw new PackRefusedError('it is not downloaded, and this Hangar fetches no packs');
    const work = path.join(this.#cacheDir, `fetch-${process.pid}-${Date.now()}`);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    let tgz: Buffer;
    try {
      tgz = await this.#fetch(pin, work);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    // Kept only once it matches: a bad download is never cached.
    if (integrityOf(tgz) === pin.integrity) {
      writeFileSync(`${cached}.tmp`, tgz, { mode: 0o600 });
      renameSync(`${cached}.tmp`, cached);
    }
    return tgz;
  }

  verify(candidate: PackCandidate, tgz: Buffer): PackTrust {
    const pin = this.#pin(candidate);
    if (integrityOf(tgz) !== pin.integrity) throw new PackRefusedError('the downloaded tarball doesn\'t match the integrity pinned in Hangar\'s source');
    // Every pin is first-party (the table holds nothing else in v0.1), so a verified one may ship skill scripts.
    return pin.firstParty === true ? { verified: true, mayRunCode: true } : { verified: true, mayRunCode: false, noCodeReason: 'Hangar allows scripts only for pinned first-party packs' };
  }

  read(_candidate: PackCandidate, tgz: Buffer): PackFile[] {
    // npm's package.json is the package's, not the pack's: it is left out.
    return readPackTarball(tgz).filter((f) => f.rel !== 'package.json');
  }
}

/**
 * `developmentPacks`: a folder of pack folders the person named in their own config (their checkout of
 * hangar-crew's `packs/`). Not verified, and labelled so. Skill scripts in it are the person's own unverified code:
 * allowed only when they turned on `runUnverifiedDevelopmentScripts` in their own settings (off by default), and
 * then listed on the pack's card like any other.
 */
export class DevelopmentFolderSource implements PackSource<PackFile[]> {
  readonly kind = 'development' as const;
  readonly #root: string;
  readonly #runScripts: boolean;
  readonly #settingsFile: string;

  constructor(root: string, options: { runUnverifiedScripts: boolean; settingsFile?: string }) {
    this.#root = root;
    this.#runScripts = options.runUnverifiedScripts;
    this.#settingsFile = options.settingsFile ?? 'your Hangar settings.json';
  }

  async resolve(): Promise<PackCandidate[]> {
    let names: string[];
    try {
      names = readdirSync(this.#root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && PACK_NAME.test(d.name) && existsSync(path.join(this.#root, d.name, 'bundle.json')))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
    return names.map((name) => ({ name, source: { kind: 'development', folder: path.join(this.#root, name) } }));
  }

  async fetch(candidate: PackCandidate): Promise<PackFile[]> {
    if (candidate.source.kind !== 'development') throw new PackRefusedError('it is not a development pack');
    return readPackFolder(candidate.source.folder);
  }

  verify(): PackTrust {
    if (this.#runScripts) return { verified: false, mayRunCode: true };
    return { verified: false, mayRunCode: false, noCodeReason: `scripts from a development folder are your own unverified code; to let the agent run them, set "runUnverifiedDevelopmentScripts": true in ${this.#settingsFile} and restart Hangar` };
  }

  read(_candidate: PackCandidate, files: PackFile[]): PackFile[] {
    return files;
  }
}
