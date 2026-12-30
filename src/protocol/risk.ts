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

export function classifyCommand(command: string): RiskTier {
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
  redirectsOutput: boolean;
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
  let redirectsOutput = false;
  let pending: 'out' | 'in' | undefined;
  const endWord = () => {
    if (!inWord) return;
    if (pending === 'out') {
      if (word !== '/dev/null') redirectsOutput = true;
    } else if (pending === undefined) words.push(word);
    pending = undefined;
    word = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (pending === 'out') return false; // `cmd >` with no target
    if (words.length > 0 || redirectsOutput) segments.push({ words, redirectsOutput });
    words = [];
    redirectsOutput = false;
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

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const READ_ONLY_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'pwd', 'echo', 'printf', 'which', 'type',
  'whoami', 'date', 'file', 'stat', 'du', 'df', 'tree', 'less', 'more', 'diff', 'cmp', 'sort', 'uniq', 'cut', 'tr',
  'basename', 'dirname', 'realpath', 'readlink', 'true', 'false', 'test', '[', 'printenv', 'uname', 'jq',
  'sha256sum', 'shasum', 'md5sum', 'nl', 'column', 'fd',
]);
const LOCAL_WRITE_PROGRAMS = new Set(['mkdir', 'touch', 'cp', 'mv', 'ln', 'chmod', 'tee', 'tsc', 'eslint', 'prettier']);
const DESTRUCTIVE_PROGRAMS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'dd', 'mkfs', 'truncate', 'wipefs', 'del', 'rd']);
const REMOTE_PROGRAMS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'sftp', 'ftp', 'nc', 'gh', 'aws', 'gcloud', 'az', 'helm',
  'heroku', 'vercel', 'netlify', 'fly', 'flyctl',
]);
/** Programs that run arbitrary other programs or code: their effect is unknowable here. */
const WRAPPERS = new Set(['sudo', 'doas', 'su', 'env', 'command', 'builtin', 'xargs', 'nohup', 'time', 'timeout', 'nice', 'watch', 'sh', 'bash', 'zsh', 'fish', 'pwsh', 'powershell', 'cmd', 'node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'npx', 'pnpx', 'make', 'awk', 'docker', 'ssh-agent']);

function classifySegment(segment: Segment): RiskTier {
  const words = [...segment.words];
  while (words.length > 0 && ENV_ASSIGNMENT.test(words[0]!)) words.shift();
  if (words.length === 0) return segment.redirectsOutput ? 'writes-local' : 'read-only';
  const program = basename(words[0]!);
  const args = words.slice(1);
  const base = classifyProgram(program, args);
  return segment.redirectsOutput ? maxRisk(base, 'writes-local') : base;
}

function basename(word: string): string {
  const parts = word.replace(/\\/g, '/').split('/');
  return (parts[parts.length - 1] ?? '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

function classifyProgram(program: string, args: string[]): RiskTier {
  if (program === 'git') return classifyGit(args);
  if (program === 'npm' || program === 'pnpm' || program === 'yarn') return classifyPackageManager(args);
  if (program === 'find') return classifyFind(args);
  if (program === 'sed') return classifySed(args);
  if (program === 'kubectl') return classifyKubectl(args);
  if (program === 'terraform' || program === 'tofu') return classifyTerraform(args);
  if (DESTRUCTIVE_PROGRAMS.has(program)) return 'destructive';
  if (READ_ONLY_PROGRAMS.has(program)) return 'read-only';
  if (LOCAL_WRITE_PROGRAMS.has(program)) return 'writes-local';
  if (REMOTE_PROGRAMS.has(program)) return 'touches-remote';
  if (WRAPPERS.has(program)) return 'unknown'; // runs other code: its effect is not visible here
  return 'unknown';
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(`${f}=`)));
}

function hasShortFlag(args: string[], letter: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
}

/** Drops git's global options (`-C <dir>`, `-c k=v`, `--no-pager`, …) and returns the subcommand and its args. */
function gitSubcommand(args: string[]): { sub: string; rest: string[] } | undefined {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') i += 2;
    else if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || a === '--no-pager' || a === '-P' || a === '--bare') i += 1;
    else if (a.startsWith('-')) return undefined;
    else return { sub: a, rest: args.slice(i + 1) };
  }
  return undefined;
}

const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'shortlog', 'grep', 'reflog', 'cat-file', 'merge-base', 'rev-list', 'whatchanged']);
const GIT_LOCAL = new Set(['add', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'fetch', 'pull', 'init', 'mv', 'am', 'apply', 'notes', 'bisect']);

function classifyGit(args: string[]): RiskTier {
  const parsed = gitSubcommand(args);
  if (parsed === undefined) return 'unknown';
  const { sub, rest } = parsed;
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
    case 'checkout':
      return rest.includes('--') || rest.includes('.') || hasFlag(rest, '--force') || hasShortFlag(rest, 'f') ? 'destructive' : 'writes-local';
    case 'branch':
      if (hasFlag(rest, '--delete') || hasShortFlag(rest, 'd') || hasShortFlag(rest, 'D') || hasFlag(rest, '--force') || hasShortFlag(rest, 'f')) return 'destructive';
      return rest.every((a) => a === '-a' || a === '-r' || a === '-v' || a === '-vv' || a === '--list' || a === '--all' || a === '--show-current') ? 'read-only' : 'writes-local';
    case 'tag':
      if (hasFlag(rest, '--delete') || hasShortFlag(rest, 'd')) return 'destructive';
      return rest.length === 0 || rest.every((a) => a === '-l' || a === '--list') ? 'read-only' : 'writes-local';
    case 'stash':
      if (rest[0] === 'drop' || rest[0] === 'clear') return 'destructive';
      return rest[0] === 'list' || rest[0] === 'show' ? 'read-only' : 'writes-local';
    case 'worktree':
      if (rest[0] === 'remove' || rest[0] === 'prune') return 'destructive';
      return rest[0] === 'list' ? 'read-only' : 'writes-local';
    case 'remote':
      return rest.length === 0 || (rest.length === 1 && rest[0] === '-v') ? 'read-only' : 'writes-local';
    case 'config':
      return hasFlag(rest, '--get', '--list', '--get-all') || hasShortFlag(rest, 'l') ? 'read-only' : 'writes-local';
    default:
      return GIT_LOCAL.has(sub) ? 'writes-local' : 'unknown';
  }
}

function classifyPackageManager(args: string[]): RiskTier {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === undefined) return 'unknown';
  if (sub === 'publish' || sub === 'deprecate' || sub === 'dist-tag' || sub === 'owner' || sub === 'login' || sub === 'adduser') return 'touches-remote';
  if (sub === 'unpublish') return 'destructive';
  if (sub === 'config') return args.includes('set') || args.includes('delete') ? 'writes-local' : 'read-only';
  if (['ls', 'list', 'view', 'info', 'outdated', 'why', 'explain', 'audit', 'help'].includes(sub)) return args.includes('fix') ? 'writes-local' : 'read-only';
  if (['install', 'i', 'ci', 'add', 'remove', 'uninstall', 'rm', 'update', 'up', 'upgrade', 'test', 't', 'run', 'run-script', 'build', 'exec', 'dedupe', 'prune', 'pack', 'link', 'start'].includes(sub)) return 'writes-local';
  return 'unknown';
}

/** `sed` is read-only only for a plain substitution or print script; `-i` edits files; `w`/`e` can't be told apart. */
function classifySed(args: string[]): RiskTier {
  if (args.some((a) => a.startsWith('-i') || a.startsWith('--in-place'))) return 'writes-local';
  if (args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'))) return 'unknown';
  const script = args.find((a) => !a.startsWith('-'));
  if (script === undefined) return 'unknown';
  const substitution = /^s(.)(?:(?!\1).)*\1(?:(?!\1).)*\1[gip0-9]*$/.test(script);
  const print = /^[0-9,$]*[pd]$/.test(script) || /^\/[^/]*\/[pd]$/.test(script);
  return substitution || print ? 'read-only' : 'unknown';
}

function classifyFind(args: string[]): RiskTier {
  if (args.includes('-delete')) return 'destructive';
  if (args.some((a) => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir' || a === '-fprint' || a === '-fprintf' || a === '-fls')) return 'unknown';
  return 'read-only';
}

function classifyKubectl(args: string[]): RiskTier {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'delete' || sub === 'drain' || sub === 'replace') return 'destructive';
  return 'touches-remote';
}

function classifyTerraform(args: string[]): RiskTier {
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'destroy' || (sub === 'apply' && args.includes('-destroy'))) return 'destructive';
  if (sub === 'state' && (args.includes('rm') || args.includes('push'))) return 'destructive';
  if (sub === 'fmt' || sub === 'validate' || sub === 'version') return sub === 'fmt' ? 'writes-local' : 'read-only';
  return 'touches-remote';
}
