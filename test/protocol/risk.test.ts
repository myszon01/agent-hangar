import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyCommand, classifyRisk, maxRisk, riskRank, type RiskTier } from '../../src/protocol/risk.ts';

const cases: [string, RiskTier][] = [
  ['ls -la', 'read-only'],
  ['git status', 'read-only'],
  ['git -C /tmp/x log --oneline', 'read-only'],
  ['git --no-pager diff HEAD~1', 'read-only'],
  ['rg TODO src | head -20', 'read-only'],
  ['cat a.txt 2>&1', 'read-only'],
  ['cat a.txt 2>/dev/null', 'read-only'],
  ['grep -r "a > b" .', 'read-only'],
  ["echo 'rm -rf /'", 'read-only'],
  ['find . -name "*.ts"', 'read-only'],
  ['sed -n 1,20p file', 'read-only'],
  ['sed s/a/b/g file', 'read-only'],
  ['git branch', 'read-only'],
  ['git branch -a', 'read-only'],
  ['ls # rm -rf /', 'read-only'],
  ['npm ls', 'read-only'],
  ['echo hi > out.txt', 'writes-local'],
  ['echo hi >> out.txt', 'writes-local'],
  ['npm install', 'writes-local'],
  ['npm ci && npm test', 'writes-local'],
  ['git add -A && git commit -m "x; rm -rf /"', 'writes-local'],
  ['git checkout -b feature', 'writes-local'],
  ['git reset HEAD~1', 'writes-local'],
  ['FOO=1 mkdir dist', 'writes-local'],
  ['sed -i s/a/b/ file', 'writes-local'],
  ['git push', 'touches-remote'],
  ['git push origin main', 'touches-remote'],
  ['curl https://example.com', 'touches-remote'],
  ['kubectl get pods', 'touches-remote'],
  ['terraform apply', 'touches-remote'],
  ['npm publish', 'touches-remote'],
  ['ls && git push', 'touches-remote'],
  ['rm -rf node_modules', 'destructive'],
  ['rm file.txt', 'destructive'],
  ['/bin/rm -r x', 'destructive'],
  ['git reset --hard', 'destructive'],
  ['git push --force', 'destructive'],
  ['git push -f origin main', 'destructive'],
  ['git push --force-with-lease', 'destructive'],
  ['git push origin +main', 'destructive'],
  ['git push origin :old', 'destructive'],
  ['git push --delete origin old', 'destructive'],
  ['git branch -D old', 'destructive'],
  ['git clean -fdx', 'destructive'],
  ['git checkout -- .', 'destructive'],
  ['git restore src', 'destructive'],
  ['git switch --discard-changes main', 'destructive'],
  ['git stash drop', 'destructive'],
  ['git worktree remove ../wt', 'destructive'],
  ['find . -name x -delete', 'destructive'],
  ['kubectl delete ns prod', 'destructive'],
  ['terraform destroy', 'destructive'],
  ['ls; rm -rf /', 'destructive'],
  ['ls\nrm -rf /', 'destructive'],
  ['ls & rm x', 'destructive'],
  ['git status || git push -f', 'destructive'],
  ['', 'unknown'],
  ['sudo ls', 'unknown'],
  ['env rm -rf /', 'unknown'],
  ['xargs rm', 'unknown'],
  ['bash -c "ls"', 'unknown'],
  ['node script.js', 'unknown'],
  ['npx something', 'unknown'],
  ['echo $(rm -rf /)', 'unknown'],
  ['echo `rm -rf /`', 'unknown'],
  ['cat <(ls)', 'unknown'],
  ['cat <<EOF', 'unknown'],
  ['echo ${HOME}', 'unknown'],
  ['eval ls', 'unknown'],
  ["echo 'unterminated", 'unknown'],
  ['echo "unterminated', 'unknown'],
  ['echo trailing\\', 'unknown'],
  ['ls >', 'unknown'],
  ['find . -exec rm {} ;', 'unknown'],
  ['git frobnicate', 'unknown'],
  ['git -x status', 'unknown'],
  ['sed -e s/a/b/ f', 'unknown'],
  ['sed "s/a/b/w out" f', 'unknown'],
  ['$CMD', 'unknown'],
  ['some-new-tool --flag', 'unknown'],
  ['ls\u0000', 'unknown'],
];

describe('classifyCommand', () => {
  for (const [command, tier] of cases) {
    it(`${JSON.stringify(command)} → ${tier}`, () => assert.equal(classifyCommand(command), tier));
  }

  it('refuses over-long commands', () => {
    assert.equal(classifyCommand(`ls ${'a'.repeat(5000)}`), 'unknown');
  });
});

describe('classifyRisk', () => {
  it('fails closed without a structured request', () => {
    assert.equal(classifyRisk({}), 'unknown');
    assert.equal(classifyRisk({ tool: 'mcp__github__create_issue' }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Task' }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Bash' }), 'unknown');
  });

  it('classifies tools', () => {
    assert.equal(classifyRisk({ tool: 'Read' }), 'read-only');
    assert.equal(classifyRisk({ tool: 'Grep' }), 'read-only');
    assert.equal(classifyRisk({ tool: 'WebFetch' }), 'touches-remote');
    assert.equal(classifyRisk({ tool: 'Bash', command: 'git push -f' }), 'destructive');
    assert.equal(classifyRisk({ command: 'ls' }), 'read-only');
    assert.equal(classifyRisk({ category: 'connector-write', tool: 'Read' }), 'touches-remote');
  });

  it('labels writes inside the cwd as local and anything else as unknown', () => {
    const cwd = '/home/u/app';
    assert.equal(classifyRisk({ tool: 'Edit', cwd, paths: ['/home/u/app/src/a.ts'] }), 'writes-local');
    assert.equal(classifyRisk({ tool: 'Edit', cwd: '/home/u/app/', paths: ['/home/u/app/a.ts'] }), 'writes-local');
    assert.equal(classifyRisk({ tool: 'Write', cwd, paths: ['/home/u/app-other/a.ts'] }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Write', cwd, paths: ['/home/u/app/../.bashrc'] }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Write', cwd, paths: ['src/a.ts'] }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Write', cwd, paths: [] }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Write', paths: ['/home/u/app/a'] }), 'unknown');
    assert.equal(classifyRisk({ tool: 'Edit', cwd: 'C:\\Users\\u\\app', paths: ['C:\\Users\\u\\app\\a.ts'] }), 'writes-local');
    assert.equal(classifyRisk({ tool: 'Edit', cwd: 'C:\\Users\\u\\app', paths: ['C:\\Users\\U\\app\\a.ts'] }), 'unknown');
  });

  it('never throws on hostile input', () => {
    const hostile = { tool: 42, command: { toString: () => 'ls' }, paths: 'nope' } as unknown as Parameters<typeof classifyRisk>[0];
    assert.equal(classifyRisk(hostile), 'unknown');
  });

  it('ranks unknown above destructive', () => {
    assert.ok(riskRank('unknown') > riskRank('destructive'));
    assert.equal(maxRisk('read-only', 'unknown', 'destructive'), 'unknown');
    assert.equal(maxRisk(), 'read-only');
  });
});
