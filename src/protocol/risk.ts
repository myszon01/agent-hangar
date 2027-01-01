/**
 * Risk classifier (docs/architecture.md, section 6.10). Pure, no I/O, shared with the dashboard.
 *
 * It fails closed: anything it does not recognise, or cannot parse, is `unknown`, and `unknown` ranks above
 * `destructive` wherever a tier gates an action. It only labels requests and makes approval harder; nothing
 * may auto-approve because of a low tier.
 */

export const RISK_TIERS = ['read-only', 'writes-local', 'touches-remote', 'destructive', 'unknown'] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

const RANK: Record<RiskTier, number> = {
  'read-only': 0,
  'writes-local': 1,
  'touches-remote': 2,
  destructive: 3,
  unknown: 4,
};

export function riskRank(tier: RiskTier): number {
  return RANK[tier];
}

export function maxRisk(...tiers: RiskTier[]): RiskTier {
  let worst: RiskTier = 'read-only';
  for (const tier of tiers) if (RANK[tier] > RANK[worst]) worst = tier;
  return worst;
}

export function isRiskTier(value: unknown): value is RiskTier {
  return typeof value === 'string' && (RISK_TIERS as readonly string[]).includes(value);
}

export interface RiskRequest {
  /** The agent's tool name as reported (Claude `Bash`, `Edit`, an `mcp__…` tool, …). */
  tool?: string;
  /** A shell command line, for shell tools. */
  command?: string;
  /** Paths the tool will write, when the agent reports them. */
  paths?: readonly string[];
  /** The session's canonical cwd, used to tell local writes from writes elsewhere. */
  cwd?: string;
  /** Request category from a structured source (the v0.2 gateway reports connector writes). */
  category?: 'connector-write';
}

/**
 * The "Why:" line of an item: the classifier's reason, in words, never text from the agent (section 6.10).
 * `structured` says whether the classifier saw the tool call (a `PreToolUse` preview) or only a notification.
 */
export function riskReason(tier: RiskTier, structured: boolean, shell = false): string {
  switch (tier) {
    case 'read-only':
      return 'it only reads.';
    case 'writes-local':
      return "it writes inside the session's folder.";
    case 'touches-remote':
      return 'it reaches the network or another machine.';
    case 'destructive':
      return 'it deletes files or rewrites history.';
    case 'unknown':
      if (shell) return "Runs a shell command; Hangar can't tell what it touches.";
      return structured
        ? "Hangar can't tell what it does, so it is ranked as the riskiest kind."
        : "only the agent's notification reached Hangar, with no command, so it can't tell what it does and ranks it as the riskiest kind.";
  }
}

export const RISK_LIMITS = { maxCommandChars: 4096, maxPaths: 64 } as const;

const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'list', 'view', 'search', 'todoread', 'todowrite']);
const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'patch', 'apply_patch', 'create']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'exec_command', 'run_shell_command', 'local_shell']);
const REMOTE_TOOLS = new Set(['webfetch', 'websearch', 'fetch']);

export function classifyRisk(request: RiskRequest): RiskTier {
  try {
    return classify(request);
  } catch {
    return 'unknown';
  }
}

function classify(request: RiskRequest): RiskTier {
  if (request.category === 'connector-write') return 'touches-remote';
  const tool = typeof request.tool === 'string' ? request.tool.trim().toLowerCase() : undefined;
  const command = typeof request.command === 'string' ? request.command : undefined;

  if (tool === undefined) return command === undefined ? 'unknown' : classifyCommand(command);
  if (READ_TOOLS.has(tool)) return 'read-only';
  if (REMOTE_TOOLS.has(tool)) return 'touches-remote';
  if (WRITE_TOOLS.has(tool)) return classifyWritePaths(request.paths, request.cwd);
  if (SHELL_TOOLS.has(tool)) return command === undefined ? 'unknown' : classifyCommand(command);
  return 'unknown'; // MCP tools, subagents and anything new
}

function classifyWritePaths(paths: readonly string[] | undefined, cwd: string | undefined): RiskTier {
  if (paths === undefined || cwd === undefined || paths.length === 0 || paths.length > RISK_LIMITS.maxPaths) {
    return 'unknown';
  }
  const root = normalisePath(cwd);
  if (root === undefined) return 'unknown';
  for (const path of paths) {
    const target = normalisePath(path);
    if (target === undefined || !isInside(target, root)) return 'unknown';
  }
  return 'writes-local';
}

/** Absolute, `/`-separated, no `.`/`..` segments; undefined for anything we can't reason about. */
function normalisePath(path: string): string | undefined {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || path.includes('\0')) return undefined;
  const slashed = path.replace(/\\/g, '/');
  const absolute = slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed);
  if (!absolute) return undefined;
  const segments = slashed.split('/');
  if (segments.some((s) => s === '..' || s === '.')) return undefined;
  return segments.filter((s, i) => s !== '' || i === 0).join('/');
}

/**
 * Case-sensitive on purpose: on a case-insensitive file system a case-only difference is then reported as
 * outside the cwd (`unknown`), which errs towards the higher tier.
 */
function isInside(target: string, root: string): boolean {
  if (target === root) return true;
  return target.startsWith(root.endsWith('/') ? root : `${root}/`);
}

// ---------------------------------------------------------------------------------------------------------
// Shell commands

/** Constructs whose effect we can't see statically: substitutions, process substitution, here-docs. */
const OPAQUE = /`|\$\(|\$\{|<\(|>\(|<<|\beval\b|\bexec\b|\bsource\b/;

/**
 * A shell command's tier. The shell can't be parsed well enough to prove where a command writes (symlinks,
 * characters the shell doesn't split on, option bundles), so a command is never `writes-local`: it is
 * `destructive` or `touches-remote` when it matches those rules, `read-only` only in the plain form below, and
 * otherwise `unknown`.
 */
export function classifyCommand(command: string): RiskTier {
  const tier = classifyCommandWords(command);
  if (tier === 'destructive' || tier === 'touches-remote') return tier;
  return tier === 'read-only' && isPlainRead(command) ? 'read-only' : 'unknown';
}

const PLAIN_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'pwd']);
const PLAIN_GIT = new Set(['status', 'diff', 'log', 'show']);
const PLAIN_OPTION = /^--?[A-Za-z0-9][A-Za-z0-9-]*$/;
/** A relative word: no quotes, expansions, globs, separators or `:` (drives, hosts); `~` and `^` only inside. */
const PLAIN_OPERAND = /^[A-Za-z0-9_.,+%@][A-Za-z0-9_.,+%@/~^-]*$/;

/**
 * The only form a shell command is `read-only` in: printable ASCII split on plain spaces, one allowlisted program
 * (or `git status|diff|log|show`), options with no values attached, and operands that are plain relative paths
 * with no `..` segment. No redirection, pipe, chain, quote or other shell syntax.
 */
function isPlainRead(command: string): boolean {
  if (!/^[ -~]+$/.test(command)) return false;
  const words = command.split(' ').filter((w) => w !== '');
  if (words.length === 0 || words.length > 64) return false;
  const [program, ...args] = words as [string, ...string[]];
  let rest = args;
  if (program === 'git') {
    if (!PLAIN_GIT.has(args[0] ?? '')) return false;
    rest = args.slice(1);
  } else if (!PLAIN_PROGRAMS.has(program)) return false;
  return rest.every((w) => (w.startsWith('-') ? PLAIN_OPTION.test(w) : PLAIN_OPERAND.test(w) && !w.split('/').includes('..')));
}

function classifyCommandWords(command: string): RiskTier {
  if (command.length === 0 || command.length > RISK_LIMITS.maxCommandChars) return 'unknown';
  if (command.includes('\0') || OPAQUE.test(command)) return 'unknown';
  const segments = splitSegments(command);
  if (segments === undefined || segments.length === 0) return 'unknown';
  let worst: RiskTier = 'read-only';
  for (const segment of segments) {
    worst = maxRisk(worst, classifySegment(segment));
    if (worst === 'unknown') break;
  }
  return worst;
}

interface Segment {
  words: string[];
  /** Files written by `>`/`>>` redirects (`/dev/null` excluded). */
  outputs: string[];
}

/**
 * Splits on `;`, `&&`, `||`, `|`, `&` and newlines outside quotes, and tokenises words with POSIX-like quoting.
 * Redirect targets are not words: `>file` marks the segment as writing a file (`>/dev/null` and `2>&1` don't),
 * `<file` is dropped. Returns undefined on unbalanced quotes or a trailing backslash.
 */
function splitSegments(command: string): Segment[] | undefined {
  const segments: Segment[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let outputs: string[] = [];
  let pending: 'out' | 'in' | undefined;
  const endWord = () => {
    if (!inWord) return;
    if (pending === 'out') {
      if (word !== '/dev/null') outputs.push(word);
    } else if (pending === undefined) words.push(word);
    pending = undefined;
    word = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (pending === 'out') return false; // `cmd >` with no target
    if (words.length > 0 || outputs.length > 0) segments.push({ words, outputs });
    words = [];
    outputs = [];
    pending = undefined;
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return undefined;
      word += command.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === '\\') j++;
      }
      if (j >= command.length) return undefined;
      word += command.slice(i + 1, j).replace(/\\(.)/g, '$1');
      inWord = true;
      i = j;
    } else if (ch === '\\') {
      if (i + 1 >= command.length) return undefined;
      word += command[i + 1];
      inWord = true;
      i++;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '>' || (ch === '&' && command[i + 1] === '>')) {
      if (inWord && /^[0-9]+$/.test(word)) {
        word = ''; // `2>`: the digits name a file descriptor, not an argument
        inWord = false;
      }
      endWord();
      if (ch === '&') i++;
      if (command[i + 1] === '>') i++; // `>>`
      const dup = /^&([0-9]+|-)/.exec(command.slice(i + 1));
      if (dup !== null) i += dup[0].length; // `>&2`, `>&-`: duplicates a descriptor, writes no file
      else pending = 'out';
    } else if (ch === '<') {
      endWord();
      pending = 'in';
    } else if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      if (!endSegment()) return undefined;
    } else if (ch === '#' && !inWord) {
      const nl = command.indexOf('\n', i);
      if (nl < 0) break;
      i = nl - 1;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (!endSegment()) return undefined;
  return segments;
}

const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
/**
 * Environment prefixes that can't change what a program runs. Anything else (`GIT_PAGER=…`, `LD_PRELOAD=…`,
 * `PATH=…`, `NODE_OPTIONS=…`) can, so it makes the command `unknown`.
 */
const SAFE_ENV = new Set(['CI', 'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL']);

/**
 * A write target we can call local: a relative path with no `..` segment, no home or variable expansion and no
 * glob, so it stays inside the session's cwd. Anything else is `unknown` (the Write tool rule, for shell writes).
 */
function isLocalTarget(path: string): boolean {
  if (path === '' || path.startsWith('-') || path.startsWith('/') || path.startsWith('~') || path.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(path) || /[$*?[\]{}~`]/.test(path)) return false;
  return !path.replace(/\\/g, '/').split('/').some((segment) => segment === '..');
}

function writesTo(targets: readonly string[]): RiskTier {
  if (targets.length === 0) return 'unknown';
  return targets.every(isLocalTarget) ? 'writes-local' : 'unknown';
}

const READ_ONLY_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'pwd', 'echo', 'printf', 'which', 'type', 'whoami',
  'stat', 'du', 'df', 'diff', 'cmp', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'readlink', 'true',
  'false', 'test', '[', 'printenv', 'uname', 'jq', 'sha256sum', 'shasum', 'md5sum', 'nl', 'column',
]);
/** Programs that write only to the operands they are given. Every operand must be a local target. */
const OPERAND_WRITERS = new Set(['mkdir', 'touch', 'cp', 'mv', 'ln', 'tee']);
const DESTRUCTIVE_PROGRAMS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'dd', 'mkfs', 'truncate', 'wipefs', 'del', 'rd']);
const REMOTE_PROGRAMS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'ftp', 'nc', 'gh', 'aws', 'gcloud', 'az', 'helm', 'kubectl',
  'heroku', 'vercel', 'netlify', 'fly', 'flyctl',
]);
/** A word that, anywhere in a remote CLI's arguments, makes it destructive (`gh repo delete`, `aws s3 rb`, …). */
const DESTRUCTIVE_REMOTE_WORD = /^(delete|destroy|rb|rm|remove|uninstall|terminate|drain|purge|replace|DELETE)$|^(delete|terminate|remove)-|^-X\s*DELETE$|^--request=DELETE$|^--method=DELETE$/i;
/**
 * Programs that run other programs or code, or load code from config (sudo, interpreters, build tools,
 * linters and formatters with JS configs, `fd -x`): their effect is not visible here.
 */
const WRAPPERS = new Set([
  'sudo', 'doas', 'su', 'env', 'command', 'builtin', 'xargs', 'nohup', 'time', 'timeout', 'nice', 'watch', 'sh', 'bash',
  'zsh', 'fish', 'pwsh', 'powershell', 'cmd', 'node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'npx', 'pnpx',
  'make', 'awk', 'docker', 'ssh-agent', 'eslint', 'prettier', 'fd', 'less', 'more', 'file', 'tree', 'ag',
]);

function classifySegment(segment: Segment): RiskTier {
  const words = [...segment.words];
  while (words.length > 0) {
    const assignment = ENV_ASSIGNMENT.exec(words[0]!);
    if (assignment === null) break;
    if (!SAFE_ENV.has(assignment[1]!) || /[$`]/.test(assignment[2]!)) return 'unknown';
    words.shift();
  }
  const redirect: RiskTier = segment.outputs.length === 0 ? 'read-only' : writesTo(segment.outputs);
  if (words.length === 0) return redirect;
  const program = basename(words[0]!);
  const args = words.slice(1);
  return maxRisk(classifyProgram(program, args), redirect);
}

function basename(word: string): string {
  const parts = word.replace(/\\/g, '/').split('/');
  return (parts[parts.length - 1] ?? '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

const operands = (args: readonly string[]) => args.filter((a) => !a.startsWith('-'));

/**
 * Every path a writer may write: its operands, plus the values of options that carry one. `-t <dir>`,
 * `-t<dir>` and `--target-directory=<dir>` name the destination, and any `--opt=value` value is treated as a
 * possible path (`--backup=…`, `--suffix=…` are relative words, so they still pass isLocalTarget).
 */
function writeTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (a === '-t' || a === '--target-directory') {
      targets.push(args[i + 1] ?? '');
      i++;
    } else if (/^-[A-Za-z]*t./.test(a) && !a.startsWith('--')) {
      // `-t/etc` or `-vt/etc`: the rest of the word after `t` is the directory.
      targets.push(a.slice(a.indexOf('t') + 1));
    } else if (a.startsWith('--') && a.includes('=')) {
      targets.push(a.slice(a.indexOf('=') + 1));
    } else if (!a.startsWith('-')) {
      targets.push(a);
    }
  }
  return targets;
}

function classifyProgram(program: string, args: string[]): RiskTier {
  switch (program) {
    case 'git':
      return classifyGit(args);
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return classifyPackageManager(args);
    case 'find':
      return classifyFind(args);
    case 'terraform':
    case 'tofu':
      return classifyTerraform(args);
    case 'sed':
      return classifySed(args);
    case 'rg':
      // --pre runs a program on every file; --pre-glob only narrows it.
      return args.some((a) => a === '--pre' || a.startsWith('--pre=') || a.startsWith('--pre-glob')) ? 'unknown' : 'read-only';
    case 'sort':
      return args.some((a) => a === '-o' || /^-[A-Za-z]*o/.test(a) || a.startsWith('--output') || a.startsWith('--compress-program')) ? 'unknown' : 'read-only';
    case 'uniq': {
      // `uniq input output` writes its second operand.
      const files = operands(args);
      return files.length >= 2 ? writesTo(files.slice(1)) : 'read-only';
    }
    case 'rsync': {
      // `host:path`, `user@host:path` and `rsync://` are remote. Otherwise the destination (last operand) is a
      // local write like cp's. --delete* removes files at the destination.
      const files = operands(args);
      const remote = files.some((f) => /^rsync:\/\//.test(f) || /^[^/]*:/.test(f));
      const deletes = args.some((a) => a.startsWith('--delete') || a === '--remove-source-files');
      if (deletes) return 'destructive';
      if (remote) return 'touches-remote';
      return writesTo(writeTargets(args).slice(-1));
    }
    case 'date':
      // `date -s …`, `date --set=…` and BSD `date 0101…` set the clock; only `+FORMAT` and display flags read.
      return args.every((a) => a.startsWith('+') || ['-u', '--utc', '--universal', '-R', '--rfc-email', '-I', '-Iseconds', '--iso-8601'].includes(a) || /^--iso-8601=/.test(a)) ? 'read-only' : 'unknown';
    case 'chmod':
      // The first operand is the mode.
      return writesTo(writeTargets(args).slice(1));
    case 'tsc':
      return args.some((a) => a.startsWith('--outDir') || a.startsWith('--outFile') || a === '-p' || a.startsWith('--project')) ? 'unknown' : 'writes-local';
  }
  if (DESTRUCTIVE_PROGRAMS.has(program)) return 'destructive';
  if (READ_ONLY_PROGRAMS.has(program)) return 'read-only';
  if (OPERAND_WRITERS.has(program)) return writesTo(writeTargets(args));
  if (REMOTE_PROGRAMS.has(program)) return args.some((a) => DESTRUCTIVE_REMOTE_WORD.test(a)) ? 'destructive' : 'touches-remote';
  if (WRAPPERS.has(program)) return 'unknown';
  return 'unknown';
}

function hasFlag(args: readonly string[], ...flags: string[]): boolean {
  return args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(`${f}=`)));
}

function hasShortFlag(args: readonly string[], letter: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
}

/**
 * Git's global options. `-c`, `--config-env` and `--exec-path` can point git at any program (a pager, an
 * alias, an editor), so they make the command `unknown`. `-C <dir>` moves git out of the cwd: only read-only
 * commands keep their tier with it. Note: hooks and config already in the repository can also run programs; the
 * classifier can't see them, which is one more reason it only labels and never approves.
 */
function gitSubcommand(args: string[]): { sub: string; rest: string[]; elsewhere: boolean } | undefined {
  let i = 0;
  let elsewhere = false;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '-c' || a.startsWith('--config-env') || a.startsWith('--exec-path') || a.startsWith('-c')) return undefined;
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') {
      // Another repository's config (core.fsmonitor, textconv, a pager) can run programs, so a directory outside
      // the cwd makes any git command unknown. A subdirectory of the cwd only moves within this repository.
      if (a !== '--namespace' && !isLocalTarget(args[i + 1] ?? '')) return undefined;
      elsewhere = true;
      i += 2;
    } else if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
      if (!isLocalTarget(a.slice(a.indexOf('=') + 1))) return undefined;
      elsewhere = true;
      i += 1;
    } else if (a === '--no-pager' || a === '-P' || a === '--bare') i += 1;
    else if (a.startsWith('-')) return undefined;
    else return { sub: a, rest: args.slice(i + 1), elsewhere };
  }
  return undefined;
}

const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'shortlog', 'grep', 'cat-file', 'merge-base', 'rev-list', 'whatchanged']);
const GIT_LOCAL = new Set(['add', 'commit', 'merge', 'cherry-pick', 'revert', 'fetch', 'pull', 'init', 'mv', 'am', 'apply', 'notes']);
/** Options that make otherwise read-only git commands run a program or write a file. */
const GIT_RUNS_OR_WRITES = ['--output', '-o', '-O', '--open-files-in-pager', '--ext-diff', '--exec', '-x', '--upload-pack', '--receive-pack', '--exec-path'];

function classifyGit(args: string[]): RiskTier {
  const parsed = gitSubcommand(args);
  if (parsed === undefined) return 'unknown';
  const tier = classifyGitSubcommand(parsed.sub, parsed.rest);
  return parsed.elsewhere && tier !== 'read-only' ? 'unknown' : tier;
}

function classifyGitSubcommand(sub: string, rest: string[]): RiskTier {
  if (rest.some((a) => GIT_RUNS_OR_WRITES.some((flag) => a === flag || a.startsWith(`${flag}=`) || (flag.length === 2 && a.startsWith(flag) && !a.startsWith('--'))))) {
    return 'unknown';
  }
  if (GIT_READ.has(sub)) return 'read-only';
  switch (sub) {
    case 'push':
      if (hasFlag(rest, '--force', '--force-with-lease', '--force-if-includes', '--delete', '--mirror', '--prune') || hasShortFlag(rest, 'f') || hasShortFlag(rest, 'd')) return 'destructive';
      if (rest.some((a) => a.startsWith('+') || a.startsWith(':'))) return 'destructive';
      return 'touches-remote';
    case 'reset':
      return hasFlag(rest, '--hard', '--merge', '--keep') ? 'destructive' : 'writes-local';
    case 'clean':
      return hasFlag(rest, '--force') || hasShortFlag(rest, 'f') ? 'destructive' : 'read-only';
    case 'restore':
      return 'destructive'; // discards uncommitted changes
    case 'switch':
      return hasFlag(rest, '--discard-changes', '--force') || hasShortFlag(rest, 'f') ? 'destructive' : 'writes-local';
    case 'checkout': {
      if (rest.includes('--') || rest.includes('.') || hasFlag(rest, '--force') || hasShortFlag(rest, 'f')) return 'destructive';
      // `git checkout <rev> <path>…` overwrites those paths with the revision's content, discarding changes.
      const words = rest.filter((a, i) => !a.startsWith('-') && !['-b', '-B', '--orphan'].includes(rest[i - 1] ?? ''));
      return words.length > 1 ? 'destructive' : 'writes-local';
    }
    case 'branch':
      if (hasFlag(rest, '--delete') || hasShortFlag(rest, 'd') || hasShortFlag(rest, 'D') || hasFlag(rest, '--force') || hasShortFlag(rest, 'f')) return 'destructive';
      return rest.every((a) => a === '-a' || a === '-r' || a === '-v' || a === '-vv' || a === '--list' || a === '--all' || a === '--show-current') ? 'read-only' : 'writes-local';
    case 'tag':
      if (hasFlag(rest, '--delete') || hasShortFlag(rest, 'd')) return 'destructive';
      return rest.length === 0 || rest.every((a) => a === '-l' || a === '--list') ? 'read-only' : 'writes-local';
    case 'stash':
      if (rest[0] === 'drop' || rest[0] === 'clear') return 'destructive';
      return rest[0] === 'list' || rest[0] === 'show' ? 'read-only' : 'writes-local';
    case 'reflog':
      if (rest[0] === 'expire' || rest[0] === 'delete') return 'destructive';
      return rest.length === 0 || rest[0] === 'show' || rest[0] === 'exists' ? 'read-only' : 'unknown';
    case 'worktree':
      if (rest[0] === 'remove' || rest[0] === 'prune') return 'destructive';
      if (rest[0] === 'list') return 'read-only';
      // `worktree add <path>`: the new tree must stay inside the cwd.
      if (rest[0] === 'add') return writesTo(operands(rest.slice(1)).slice(0, 1));
      return 'unknown';
    case 'remote':
      return rest.length === 0 || (rest.length === 1 && rest[0] === '-v') ? 'read-only' : 'writes-local';
    case 'config':
      // Writing config can install a pager, alias or hook path that runs later.
      return hasFlag(rest, '--get', '--list', '--get-all') || hasShortFlag(rest, 'l') ? 'read-only' : 'unknown';
    case 'rebase':
      return 'writes-local'; // `-x/--exec` is caught above
    case 'bisect':
      return rest[0] === 'run' ? 'unknown' : 'writes-local';
    default:
      return GIT_LOCAL.has(sub) ? 'writes-local' : 'unknown';
  }
}

/**
 * Package managers. Anything that can run lifecycle or package scripts (install, ci, add, update, run, test,
 * start, exec, pack, rebuild, link) runs arbitrary code, so it is `unknown`.
 */
function classifyPackageManager(args: string[]): RiskTier {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === undefined) return 'unknown';
  if (sub === 'publish' || sub === 'deprecate' || sub === 'dist-tag' || sub === 'owner' || sub === 'login' || sub === 'adduser') return 'touches-remote';
  if (sub === 'unpublish') return 'destructive';
  if (sub === 'config') return args.includes('set') || args.includes('delete') ? 'unknown' : 'read-only';
  if (['ls', 'list', 'view', 'info', 'outdated', 'why', 'explain', 'help'].includes(sub)) return 'read-only';
  if (sub === 'audit') return args.includes('fix') ? 'unknown' : 'read-only';
  if (['remove', 'uninstall', 'rm', 'un', 'prune', 'dedupe'].includes(sub)) return 'writes-local';
  return 'unknown';
}

/** `sed` is read-only only for a plain substitution or print script; in-place edits write their operands. */
function classifySed(args: string[]): RiskTier {
  const inPlace = args.some((a) => a.startsWith('--in-place') || (/^-[A-Za-z]/.test(a) && !a.startsWith('--') && a.slice(1).includes('i')));
  if (args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'))) return 'unknown';
  const [script, ...files] = operands(args);
  if (script === undefined) return 'unknown';
  const substitution = /^s(.)(?:(?!\1).)*\1(?:(?!\1).)*\1[gip0-9]*$/.test(script);
  const print = /^[0-9,$]*[pd]$/.test(script) || /^\/[^/]*\/[pd]$/.test(script);
  if (!substitution && !print) return 'unknown';
  return inPlace ? writesTo(files) : 'read-only';
}

function classifyFind(args: string[]): RiskTier {
  if (args.includes('-delete')) return 'destructive';
  if (args.some((a) => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir')) return 'unknown';
  const outputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-fprint' || args[i] === '-fprint0' || args[i] === '-fls') outputs.push(args[i + 1] ?? '');
    if (args[i] === '-fprintf') outputs.push(args[i + 1] ?? '');
  }
  return outputs.length > 0 ? writesTo(outputs) : 'read-only';
}

function classifyTerraform(args: string[]): RiskTier {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'destroy' || (sub === 'apply' && args.includes('-destroy'))) return 'destructive';
  if (sub === 'state' && (args.includes('rm') || args.includes('push'))) return 'destructive';
  if (sub === 'validate' || sub === 'version') return 'read-only';
  if (sub === 'fmt') return 'writes-local';
  return 'touches-remote';
}
