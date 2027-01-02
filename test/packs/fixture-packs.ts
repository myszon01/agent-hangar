/**
 * Fixture packs for the pack tests: small packs in the shape of hangar-crew's (bundle.json, AGENTS.md, a skill,
 * a command, an agent), as files, as a folder, or as an npm tarball built here, so each has its own hash.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export type FixtureFiles = Record<string, string | { content: string; mode: number }>;

export function fixturePack(name: string, options: { requires?: string[]; scripts?: boolean; version?: string; extra?: FixtureFiles; manifest?: Record<string, unknown>; bare?: boolean } = {}): FixtureFiles {
  const files: FixtureFiles = {
    'bundle.json': JSON.stringify({
      name,
      version: options.version ?? '0.1.0',
      description: `${name}: a fixture pack`,
      keywords: ['hangar-pack'],
      targets: ['claude', 'opencode', 'pi'],
      hangar: { requires: options.requires ?? [] },
      ...options.manifest,
    }),
    'AGENTS.md': `# ${name}\n\nWork carefully.\n`,
    [`skills/${name}-skill/SKILL.md`]: `---\nname: ${name}-skill\ndescription: The ${name} skill.\n---\n\nDo the ${name} thing.\n`,
    [`agents/${name}-helper.md`]: `---\nname: ${name}-helper\ndescription: Helps with ${name}.\n---\n\nHelp.\n`,
    [`commands/${name}-go.md`]: `---\ndescription: Runs ${name}.\n---\n\nGo.\n`,
    'mcp.json': '{"servers":{}}\n',
  };
  // A pack with only its manifest and instructions (say, one that only adds a usage provider).
  if (options.bare === true) for (const key of Object.keys(files)) if (key.startsWith('skills/') || key.startsWith('agents/') || key.startsWith('commands/') || key === 'mcp.json') delete files[key];
  if (options.scripts === true) files[`skills/${name}-skill/scripts/run.mjs`] = { content: 'console.log("hi");\n', mode: 0o755 };
  return { ...files, ...options.extra };
}

export function writeFixture(dir: string, files: FixtureFiles): string {
  for (const [rel, value] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : value.content, { mode: typeof value === 'string' ? 0o644 : value.mode });
  }
  return dir;
}

export interface TarEntry {
  name: string;
  /** '0' file (default), '2' symlink, '1' hard link, '5' folder, 'x' pax header, or any other type byte. */
  type?: string;
  content?: string | Buffer;
  mode?: number;
  linkname?: string;
  /** Leave the checksum wrong. */
  badChecksum?: boolean;
}

function header(entry: TarEntry, size: number): Buffer {
  const h = Buffer.alloc(512);
  const name = Buffer.from(entry.name, 'utf8');
  if (name.length > 100) {
    // ustar prefix: split at a slash.
    const cut = entry.name.lastIndexOf('/', 154);
    h.write(entry.name.slice(cut + 1), 0, 100, 'utf8');
    h.write(entry.name.slice(0, cut), 345, 155, 'utf8');
  } else {
    h.write(entry.name, 0, 100, 'utf8');
  }
  h.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(entry.type ?? '0', 156, 1, 'ascii');
  if (entry.linkname !== undefined) h.write(entry.linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  if (entry.badChecksum === true) sum += 1;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

export function tarball(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    parts.push(header(entry, content.length), content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

/** A pax record set for one entry. */
export function pax(records: Record<string, string>): TarEntry {
  let body = '';
  for (const [key, value] of Object.entries(records)) {
    const rest = ` ${key}=${value}\n`;
    let length = rest.length + 1;
    while (`${length}${rest}`.length !== length) length = `${length}${rest}`.length;
    body += `${length}${rest}`;
  }
  return { name: 'PaxHeader', type: 'x', content: body };
}

/** The pack as npm packs it: everything under `package/`, with npm's package.json. */
export function packTarball(files: FixtureFiles, packageName = '@myszon01/fixture'): Buffer {
  const entries: TarEntry[] = [{ name: 'package/package.json', content: JSON.stringify({ name: packageName, version: '0.1.0' }) }];
  for (const [rel, value] of Object.entries(files)) {
    entries.push({ name: `package/${rel}`, content: typeof value === 'string' ? value : value.content, mode: typeof value === 'string' ? 0o644 : value.mode });
  }
  return tarball(entries);
}
