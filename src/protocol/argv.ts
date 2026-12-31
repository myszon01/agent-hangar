/**
 * Argument checks shared by the adapters and the session host (docs/architecture.md, sections 6.11 and 10).
 * Pure: no Node APIs.
 */

/**
 * Characters that cmd.exe (and a batch file's `%*`) re-parses: an argument containing any of them can't be passed
 * through a `.cmd`/`.bat` safely, so it is refused rather than escaped (BatBadBut).
 */
const CMD_METACHARACTERS = /[%"!^&|<>\r\n\0]/;

export function hasCmdMetacharacter(arg: string): boolean {
  return CMD_METACHARACTERS.test(arg);
}

/** Whether `file` is run through cmd.exe when spawned on Windows (a batch file). */
export function isBatchFile(file: string): boolean {
  return /\.(cmd|bat)$/i.test(file);
}

/** The first argument that can't go through cmd.exe, or undefined when all can. */
export function firstUnsafeBatchArgument(args: readonly string[]): string | undefined {
  return args.find(hasCmdMetacharacter);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A conversation ID that must be a UUID (Claude Code, Codex): 36 characters, never starting with `-`. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * One element of a command a POSIX shell runs: single-quoted, with `'` written as `'\''`, so `$`, backticks, `"`,
 * `%`, spaces and newlines are inert. Claude Code runs hook commands this way, through Git Bash on Windows too.
 */
export function posixQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}
