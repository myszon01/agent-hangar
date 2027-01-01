import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyCommand, classifyRisk, maxRisk, riskRank, type RiskTier } from '../../src/protocol/risk.ts';

const cases: [string, RiskTier][] = [
  ['ls -la', 'read-only'],
  ['git status', 'unknown'], // runs core.fsmonitor and other repository-configured programs
  ['git -C /tmp/x log --oneline', 'unknown'],
  ['git --no-pager diff HEAD~1', 'unknown'],
  ['rg TODO src | head -20', 'unknown'],
  ['cat a.txt 2>&1', 'unknown'],
  ['cat a.txt 2>/dev/null', 'unknown'],
  ['grep -r "a > b" .', 'unknown'],
  ["echo 'rm -rf /'", 'unknown'],
  ['find . -name "*.ts"', 'unknown'],
  ['sed -n 1,20p file', 'unknown'],
  ['sed s/a/b/g file', 'unknown'],
  ['git branch', 'unknown'],
  ['git branch -a', 'unknown'],
  ['ls # rm -rf /', 'unknown'],
  ['npm ls', 'unknown'],
  ['echo hi > out.txt', 'unknown'],
  ['echo hi >> out.txt', 'unknown'],
  ['npm uninstall left-pad', 'unknown'],
  ['git add -A && git commit -m "x; rm -rf /"', 'unknown'],
  ['git checkout -b feature', 'unknown'],
  ['git reset HEAD~1', 'unknown'],
  ['CI=1 mkdir dist', 'unknown'],
  ['cp a.txt b.txt', 'unknown'],
  ['mv src/a.ts src/b.ts', 'unknown'],
  ['chmod +x scripts/run.sh', 'unknown'],
  ['echo hi | tee out.log', 'unknown'],
  ['uniq in.txt out.txt', 'unknown'],
  ['find . -name x -fprint0 list.txt', 'unknown'],
  ['sed -i s/a/b/ file', 'unknown'],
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
  // Review of PR #2: each of these must not come back read-only or local.
  ["GIT_PAGER='rm -rf ~' git log", 'unknown'],
  ['LD_PRELOAD=/tmp/x.so ls', 'unknown'],
  ['PATH=/tmp/evil:$PATH; ls', 'unknown'],
  ['FOO=1 mkdir dist', 'unknown'],
  ['CI=$X ls', 'unknown'],
  ["git -c core.pager='rm -rf ~' log", 'unknown'],
  ["git -c alias.st='!rm -rf ~' status", 'unknown'],
  ['git --config-env=core.pager=X log', 'unknown'],
  ['git --exec-path=/tmp/x status', 'unknown'],
  ["git rebase -x 'rm -rf ~' main", 'unknown'],
  ["git rebase --exec 'make' main", 'unknown'],
  ['git bisect run rm -rf ~', 'unknown'],
  ['git grep --open-files-in-pager=vim TODO', 'unknown'],
  ['git grep -Ovim TODO', 'unknown'],
  ['git log --output=/etc/x', 'unknown'],
  ['git diff --ext-diff', 'unknown'],
  ['git config core.pager less', 'unknown'],
  ['git -C /elsewhere commit -m x', 'unknown'],
  ['git reflog expire --expire=now --all', 'destructive'],
  ['git reflog delete HEAD@{1}', 'destructive'],
  ['fd -x rm', 'unknown'],
  ['fd -X rm', 'unknown'],
  ['rg --pre=./evil.sh x', 'unknown'],
  ['rg --pre ./evil.sh x', 'unknown'],
  ['sort -o /etc/passwd a', 'unknown'],
  ['sort -uo out a', 'unknown'],
  ['uniq a ~/.bashrc', 'unknown'],
  ['tree -o ~/.bashrc', 'unknown'],
  ['sed -ni s/a/b/p ~/.bashrc', 'unknown'],
  ['sed -Ei s/a/b/ /etc/hosts', 'unknown'],
  ['sed -ni s/a/b/p notes.txt', 'unknown'],
  ['sed --in-place s/a/b/ notes.txt', 'unknown'],
  ['find . -fprint0 /etc/x', 'unknown'],
  ['find . -fprintf ~/x %p', 'unknown'],
  ['cp a /etc/x', 'unknown'],
  ['mv a ../outside', 'unknown'],
  ['tee ~/.bashrc', 'unknown'],
  ['ln -s /etc/passwd link', 'unknown'],
  ['chmod 777 /etc/shadow', 'unknown'],
  ['mkdir /tmp/x', 'unknown'],
  ['cp a "$HOME/x"', 'unknown'],
  ['cp a *.txt dir', 'unknown'],
  ['echo x > /etc/hosts', 'unknown'],
  ['echo x > ~/.bashrc', 'unknown'],
  ['echo x > ../y', 'unknown'],
  ['npm install', 'unknown'],
  ['npm ci && npm test', 'unknown'],
  ['npm run build', 'unknown'],
  ['npm test', 'unknown'],
  ['pnpm add left-pad', 'unknown'],
  ['eslint --fix .', 'unknown'],
  ['kubectl -n prod delete pod x', 'destructive'],
  ['kubectl --context prod drain node-1', 'destructive'],
  ['helm uninstall my-release', 'destructive'],
  ['aws s3 rb s3://bucket --force', 'destructive'],
  ['aws ec2 terminate-instances --instance-ids i-1', 'destructive'],
  ['gh repo delete me/repo --yes', 'destructive'],
  ['gh api -X DELETE repos/me/repo', 'destructive'],
  ['curl -X DELETE https://api.example.com/x', 'destructive'],
  ['gcloud compute instances delete vm', 'destructive'],
  // Re-check of PR #2: target-directory options, git -C, and label fixes.
  ['cp --target-directory=/etc/cron.d payload', 'unknown'],
  ['cp -t/etc x', 'unknown'],
  ['cp -vt/etc x', 'unknown'],
  ['cp -t /etc x', 'unknown'],
  ['mv --target-directory=/tmp x', 'unknown'],
  ['mv --target-directory /tmp x', 'unknown'],
  ['ln --target-directory=/usr/local/bin x', 'unknown'],
  ['cp -t dist a.txt', 'unknown'],
  ['cp --backup=numbered a b', 'unknown'],
  ['cp -- -odd-name b', 'unknown'], // a leading dash is refused even after --,
  ['git -C /etc status', 'unknown'],
  ['git -C /tmp/agent-made-repo log -p --textconv', 'unknown'],
  ['git -C ../other status', 'unknown'],
  ['git --git-dir=/tmp/x/.git log', 'unknown'],
  ['git -C packages/app status', 'unknown'],
  ['git checkout main -- src/a.ts', 'destructive'],
  ['git checkout HEAD~1 src/', 'destructive'],
  ['git checkout main', 'unknown'],
  ['git checkout -b feature', 'unknown'],
  ['git checkout -b feature origin/feature', 'unknown'],
  ['git worktree add ../x', 'unknown'],
  ['git worktree add /tmp/x main', 'unknown'],
  ['git worktree add .worktrees/x main', 'unknown'],
  ['date', 'unknown'],
  ['date +%Y-%m-%d', 'unknown'],
  ['date -u', 'unknown'],
  ["date -s '2020-01-01'", 'unknown'],
  ['date --set=2020-01-01', 'unknown'],
  ['date 010100002020', 'unknown'],
  ['curl -XDELETE https://api.example.com/x', 'destructive'],
  ['curl --request=DELETE https://api.example.com/x', 'destructive'],
  ['curl -X delete https://api.example.com/x', 'destructive'],
  ['rsync -a src/ /etc/', 'unknown'],
  ['rsync -a src/ ~/backup', 'unknown'],
  ['rsync -a src/ build/', 'unknown'],
  ['rsync -a src/ host:/srv/app', 'touches-remote'],
  ['rsync -a src/ rsync://host/mod', 'touches-remote'],
  ['rsync -a --delete src/ build/', 'destructive'],
  ['ls\u0000', 'unknown'],

  // Security re-check of PR #20: a shell command is never writes-local; only a plain read is read-only.
  ['cp -vtlink a', 'unknown'],
  ['mv -ftlink a', 'unknown'],
  ['ln -sftlink a', 'unknown'],
  ['cp -atlink a', 'unknown'],
  ['touch x\u00a0y/new', 'unknown'],
  ['echo hi > dang', 'unknown'],
  ['touch dang', 'unknown'],
  ['tee dang', 'unknown'],
  ['npm rm -g left-pad', 'unknown'],
  ['npm i -g left-pad', 'unknown'],
  ['pip install --user requests', 'unknown'],
  ['cat src/a.ts', 'read-only'],
  ['head -n 20 README.md', 'read-only'],
  ['grep -rn TODO src', 'read-only'],
  ['rg -n TODO src', 'read-only'],
  ['git log --oneline -5', 'unknown'],
  ['git diff HEAD~1', 'unknown'],
  ['ls -la src', 'read-only'],
  ['wc -l src/a.ts', 'read-only'],
  ['cat ../outside/x', 'unknown'],
  ['cat /etc/passwd', 'unknown'],
  ['cat ~/x', 'unknown'],
  ['ls\tsrc', 'unknown'],
  ['cat a\u00a0b', 'unknown'],
  ['grep --include=x foo', 'unknown'],
  ['git -C packages/app status', 'unknown'],
  ['git status --porcelain=v2', 'unknown'],
  ['/bin/ls', 'unknown'],
  ['cat "a"', 'unknown'],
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
