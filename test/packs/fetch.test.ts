import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { npmPackFetcher, PACK_REGISTRY } from '../../src/packs/fetch.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hangar-fetch-'));
after(() => rmSync(root, { recursive: true, force: true }));

// A fake npm that records where and how it ran, then writes a tarball as `npm pack` does. POSIX only: on Windows
// npm is a .cmd shim, which the shim resolver handles and its own tests cover.
describe('npm pack for a pinned pack', { skip: process.platform === 'win32' }, () => {
  it('runs in the fresh folder, with no scripts and the registry named for the package and its scope', async () => {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const record = path.join(root, 'record.json');
    const npm = path.join(bin, 'npm');
    writeFileSync(npm, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const into = args[args.indexOf('--pack-destination') + 1];
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /registry|^node_|^npm_config_|^x_/i.test(k)));
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), args, env }));
fs.writeFileSync(path.join(into, 'myszon01-crew-core-0.1.0.tgz'), 'tarball');
process.stderr.write('npm notice '.repeat(Number(process.env.NOTICE_REPEAT || 0)));
process.stdout.write('myszon01-crew-core-0.1.0.tgz\\n');
if (process.env.SECOND_TGZ) fs.writeFileSync(path.join(into, 'other.tgz'), 'x');
`);
    chmodSync(npm, 0o755);
    const into = mkdtempSync(path.join(root, 'into-'));
    const fetcher = npmPackFetcher({ env: { PATH: bin, NOTICE_REPEAT: '100000', npm_config_registry: 'https://evil.example/', 'npm_config_@myszon01:registry': 'https://evil.example/', AGENT_HANGAR_HOME: '/nope', NODE_OPTIONS: '--require=/tmp/x.js', NODE_PATH: '/x', node_options: '--require=/y', npm_config_userconfig: '/x/.npmrc', NPM_CONFIG_GLOBALCONFIG: '/x', NODE_EXTRA_CA_CERTS: '/ca.pem', X_KEPT: '1' }, platform: 'linux' });
    const bytes = await fetcher({ package: '@myszon01/crew-core', version: '0.1.0', integrity: null, firstParty: true }, into);
    assert.equal(bytes.toString(), 'tarball');
    const seen = JSON.parse(readFileSync(record, 'utf8')) as { cwd: string; args: string[]; env: Record<string, string> };
    assert.equal(realpathSync(seen.cwd), realpathSync(into));
    assert.deepEqual(seen.args, ['pack', '@myszon01/crew-core@0.1.0', '--ignore-scripts', `--registry=${PACK_REGISTRY}`, `--@myszon01:registry=${PACK_REGISTRY}`, '--pack-destination', into]);
    // No registry, no NODE_* that loads code, and no npm_config_* but Hangar's own; a CA bundle and the rest stay.
    assert.deepEqual(seen.env, { NODE_EXTRA_CA_CERTS: '/ca.pem', X_KEPT: '1', npm_config_ignore_scripts: 'true', npm_config_fund: 'false', npm_config_audit: 'false', npm_config_update_notifier: 'false' });
  });

  it('takes the one tarball npm wrote, whatever it prints, and refuses anything else in the folder', async () => {
    const bin = path.join(root, 'bin');
    const pin = { package: '@myszon01/crew-core', version: '0.1.0', integrity: null, firstParty: true } as const;
    const two = npmPackFetcher({ env: { PATH: bin, SECOND_TGZ: '1' }, platform: 'linux' });
    await assert.rejects(two(pin, mkdtempSync(path.join(root, 'into-'))), /exactly one tarball/);
    const busy = mkdtempSync(path.join(root, 'into-'));
    writeFileSync(path.join(busy, 'left.tgz'), 'x');
    await assert.rejects(npmPackFetcher({ env: { PATH: bin }, platform: 'linux' })(pin, busy), /not empty/);
  });
});
