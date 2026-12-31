#!/usr/bin/env node
// Puts stand-ins for the four agents in <folder>: `claude`, `codex`, `opencode` and `pi`, each the fake agent
// (test/coordinator/fixtures/fake-agent.mjs) acting as that agent. Put <folder> first on PATH before starting
// Hangar, and launch any kind without installing the real agent. On Windows each is an npm-style .cmd shim, which
// Hangar resolves to node and the script, as it does a real npm install.
//
//   node scripts/stand-ins.mjs <folder>
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = process.argv[2];
if (folder === undefined || !path.isAbsolute(folder)) {
  console.error('usage: node scripts/stand-ins.mjs <absolute folder>');
  process.exit(2);
}
const lib = path.join(folder, 'node_modules', 'hangar-stand-ins');
mkdirSync(lib, { recursive: true });
copyFileSync(fileURLToPath(new URL('../test/coordinator/fixtures/fake-agent.mjs', import.meta.url)), path.join(lib, 'fake-agent.mjs'));
for (const kind of ['claude', 'codex', 'opencode', 'pi']) {
  writeFileSync(path.join(lib, `${kind}.mjs`), `globalThis.FAKE_AGENT_KIND = ${JSON.stringify(kind)};\nawait import('./fake-agent.mjs');\n`);
  if (process.platform === 'win32') {
    // The shape npm's cmd-shim writes.
    writeFileSync(
      path.join(folder, `${kind}.cmd`),
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")',
        `endLocal & "%_prog%" "%dp0%\\node_modules\\hangar-stand-ins\\${kind}.mjs" %*`,
        '',
      ].join('\r\n'),
    );
  } else {
    const shim = path.join(folder, kind);
    writeFileSync(shim, `#!/bin/sh\nexec node "${path.join(lib, `${kind}.mjs`).replace(/(["\\$`])/g, '\\$1')}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
}
console.log(`Stand-ins for claude, codex, opencode and pi are in ${folder}. Put it first on PATH, e.g.:`);
console.log(process.platform === 'win32' ? `  $env:Path = "${folder};$env:Path"` : `  export PATH="${folder}:$PATH"`);
