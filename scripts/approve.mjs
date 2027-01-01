#!/usr/bin/env node
// Approves this package's staged npm version, after the Release workflow has staged it (README, "Releasing").
// npm prompts for your 2FA code.
//
//   npm run approve                  approve the version in package.json
//   npm run approve -- 0.2.0         approve a specific version
//   npm run approve -- --dry-run     only show what would be approved
//
// Needs npm with staged publishing (npm 12: `npm install -g npm@12`) and `npm login`. Plain Node, no dependencies.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const isWindows = process.platform === 'win32';
// npm is a .cmd file on Windows, which Node only runs through a shell, so every argument is checked first: the
// package name comes from package.json, the version from the command line, the staged id from npm.
const safe = (value, what) => {
  if (!/^[@\w][\w./@+-]*$/.test(value)) {
    console.error(`Not a valid ${what}: ${JSON.stringify(value)}`);
    process.exit(2);
  }
  return value;
};

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const unknown = args.filter((a) => a.startsWith('-') && a !== '--dry-run');
if (unknown.length > 0) {
  console.error(`Unknown option: ${unknown.join(' ')}\nUsage: npm run approve [-- <version>] [-- --dry-run]`);
  process.exit(2);
}
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const name = safe(pkg.name, 'package name');
const version = safe(args.find((a) => !a.startsWith('-')) ?? pkg.version, 'version');
if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/.test(version)) {
  console.error(`Not a version: ${version}`);
  process.exit(2);
}

const npm = (...a) => execFileSync('npm', a, { encoding: 'utf8', shell: isWindows, stdio: ['inherit', 'pipe', 'pipe'] });
try {
  npm('stage', '--help');
} catch {
  console.error('This npm has no `npm stage` command; run `npm install -g npm@12` first.');
  process.exit(1);
}

let items;
try {
  items = JSON.parse(npm('stage', 'list', name, '--json'));
} catch (err) {
  // With --json, npm reports errors as JSON on stdout.
  let reason = String(err.stderr || err.message).trim().split('\n').pop();
  try {
    reason = JSON.parse(err.stdout).error.summary;
  } catch {
    // Not JSON: keep the last line of stderr.
  }
  if (/E401|Unauthorized/.test(reason)) reason += ' (run `npm login` first)';
  console.error(`✗ ${name}: could not list staged versions: ${reason}`);
  process.exit(1);
}

const item = items.find((i) => i.version === version && !['rejected', 'approved', 'published'].includes(i.status));
if (!item) {
  console.log(`- ${name}@${version}: nothing staged`);
} else if (dryRun) {
  console.log(`• ${name}@${version}: staged as ${item.id} (${item.status ?? 'pending'}); run without --dry-run to approve`);
} else {
  const id = safe(String(item.id), 'staged id');
  console.log(`→ approving ${name}@${version} (${id})`);
  const res = spawnSync('npm', ['stage', 'approve', id], { shell: isWindows, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`✗ ${name}@${version}: approval failed`);
    process.exit(1);
  }
  console.log(`✓ approved ${name}@${version}`);
}
