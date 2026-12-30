import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { leadsOwnGroup, parseProcStat, parsePsGroup, readProcessGroup } from '../../src/platform/process.ts';

describe('process group parsing', () => {
  it('counts /proc stat fields from the last parenthesis', () => {
    assert.deepEqual(parseProcStat('1234 (node) S 1 1234 1234 34816 1234 4194560'), { state: 'S', pgid: 1234, sid: 1234 });
    assert.deepEqual(parseProcStat('99 (a) b (c)) R 1 7 8 0'), { state: 'R', pgid: 7, sid: 8 });
    assert.equal(parseProcStat('garbage'), undefined);
  });

  it('parses ps output', () => {
    assert.deepEqual(parsePsGroup(' 4321 Ss\n'), { pgid: 4321, state: 'Ss' });
    assert.equal(parsePsGroup(''), undefined);
  });

  it('refuses PIDs 0 and 1 and negative ones without looking', async () => {
    for (const pid of [0, 1, -5, 1.5]) assert.equal(await readProcessGroup(pid), undefined);
    assert.equal(await leadsOwnGroup(1), false);
  });
});

describe('process groups on this machine', { skip: process.platform === 'win32' }, () => {
  it('reads our own group', async () => {
    const info = await readProcessGroup(process.pid);
    assert.ok(info !== undefined && info.pgid > 0);
  });

  it('sees a detached child as a group (and session) leader, and a gone one as nothing', async () => {
    // detached: true makes the child call setsid() on Unix, like node-pty's session leaders.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      assert.equal(await leadsOwnGroup(child.pid!), true);
      const notLeader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      assert.equal(await leadsOwnGroup(notLeader.pid!), false, 'a child in our group does not lead one');
      notLeader.kill('SIGKILL');
    } finally {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(await leadsOwnGroup(child.pid!), false);
  });
});
