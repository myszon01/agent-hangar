#!/usr/bin/env node
/**
 * agent-hangar command line. v0.1 subcommands are added slice by slice (docs/architecture.md, sections 2.1 and 14).
 */
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { CoordinatorRunningError, defaultAdapters, runCoordinator } from '../coordinator/main.ts';
import { runHost } from '../host/main.ts';
import { coordinatorHealth, CoordinatorUnreachableError, DashboardOpenError, findCoordinator, openDashboard, stopCoordinator } from './dashboard.ts';
import { defaultDoctorInputs, errorLine, homeAliases, hostListening, MIN_NODE_MAJOR, renderReport, runDoctor, tildeAll } from './doctor.ts';
import { HangarPathError, resolveHangarPaths, type HangarPaths } from '../platform/paths.ts';

/** "Claude Code, Codex, OpenCode and pi": the agents this build launches, from the adapter registry. */
export function supportedAgents(): string {
  const labels = [...defaultAdapters().values()].map((a) => a.label);
  return labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)!}`;
}

export const HELP = `Usage: agent-hangar [command]

Commands:
  start       Start the coordinator (or find the running one) and open the dashboard
                --no-open     don't open a browser
                --print       print a one-time dashboard link (valid 60 s) instead of opening a browser
                --port <n>    listen on this port (default 4317, or config/settings.json)
  open        Open the dashboard of the running coordinator (--print as above)
  stop        Stop the coordinator; sessions keep running in the session host
                --logout      also sign out every dashboard (revokes all credentials)
  status      Say whether the coordinator is running, and where (--json)
  doctor      Check what Hangar needs on this machine, changing nothing (--json)
  paths       Print the state, runtime and config directories
  host        Run the session host in the foreground (normally started by the coordinator)
  --version   Print the version
  --help      Print this help (also \`<command> --help\`)

Supported agents: ${supportedAgents()}.
To try it: https://github.com/myszon01/agent-hangar/blob/main/docs/try-it.md
`;

function readVersion(): string {
  // dist/cli/main.js and src/cli/main.ts are both two levels below the package root.
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** The Node.js version to check (tests); process.version otherwise. */
  nodeVersion?: string;
}

/**
 * The refusal for a Node.js older than Hangar needs, or undefined. package.json's `engines` only warns at install,
 * and an old Node can get far enough to make folders and then hang, so every command checks first.
 */
export function nodeTooOld(version: string): string | undefined {
  const major = Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);
  return major >= MIN_NODE_MAJOR ? undefined : `Agent Hangar needs Node.js ${MIN_NODE_MAJOR} or newer; this is ${version}.`;
}

/** An error as one line with the home folder as ~: never a stack, never the full home path. */
function redactedError(error: unknown): string {
  return tildeAll(errorLine(error), homeAliases(homedir(), process.env, process.platform), process.platform);
}

async function doctor(json: boolean, io: Io): Promise<number> {
  const inputs = defaultDoctorInputs(readVersion(), defaultAdapters());
  const report = await runDoctor(inputs);
  io.out(renderReport(report, json, homeAliases(inputs.home, inputs.env, inputs.platform), inputs.platform));
  return report.checks.some((c) => c.status === 'fail') ? 1 : 0;
}

async function status(json: boolean, io: Io): Promise<number> {
  const resolved = paths(io);
  if (resolved === undefined) return 1;
  let health: Awaited<ReturnType<typeof coordinatorHealth>>;
  try {
    health = await coordinatorHealth(resolved);
  } catch (error) {
    // A file where the state folder should be, say: say so in one line, and where to look.
    const message = `can't read Hangar's state: ${redactedError(error)} (\`agent-hangar doctor\` says more)`;
    if (json) io.out(`${JSON.stringify({ state: 'unreadable', error: message })}\n`);
    else io.err(`agent-hangar status: ${message}\n`);
    return 1;
  }
  let host = false;
  try {
    host = await hostListening(resolved);
  } catch {
    // Unknown counts as not running; doctor names the reason.
  }
  if (json) io.out(`${JSON.stringify({ ...health, host })}\n`);
  else if (health.state === 'answers') io.out(`Running: pid ${health.pid}, version ${health.version}, since ${health.startedAt}\nDashboard: ${health.url} (\`agent-hangar open\` signs you in)\nSession host: ${host ? 'running' : 'not running'}\n`);
  else if (health.state === 'none' || health.state === 'stale') io.out(`Not running. \`agent-hangar start\` starts it.${host ? '\nA session host is still running (it keeps sessions alive until the next start).' : ''}\n`);
  else if (health.state === 'not-answering') io.out(`The coordinator (pid ${health.pid}) is running but doesn't answer on port ${health.port}.\n`);
  else if (health.state === 'other-protocol') io.out(`Something on port ${health.port} answers, but not as this version of Agent Hangar.\n`);
  return health.state === 'answers' ? 0 : 1;
}

function paths(io: Io): HangarPaths | undefined {
  try {
    return resolveHangarPaths({ platform: process.platform, env: process.env, home: homedir() });
  } catch (error) {
    if (!(error instanceof HangarPathError)) throw error;
    io.err(`agent-hangar: ${error.message}\n`);
    return undefined;
  }
}

interface DashboardFlags {
  open: boolean;
  print: boolean;
  port?: number;
}

function parseDashboardFlags(args: readonly string[], allowStartFlags: boolean): DashboardFlags | string {
  const flags: DashboardFlags = { open: true, print: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--print') flags.print = true;
    else if (arg === '--no-open' && allowStartFlags) flags.open = false;
    else if (arg === '--port' && allowStartFlags) {
      const value = args[++i];
      const port = Number(value);
      if (value === undefined || !/^\d{1,5}$/.test(value) || !(port === 0 || (port >= 1024 && port <= 65535))) return '--port needs 0 or a number from 1024 to 65535';
      flags.port = port;
    } else return `unknown option "${arg}"`;
  }
  return flags;
}

async function showDashboard(paths: HangarPaths, io: Io, flags: DashboardFlags): Promise<number> {
  const running = await findCoordinator(paths);
  if (running === undefined) {
    io.err('agent-hangar: no coordinator is running; start one with `agent-hangar start`\n');
    return 1;
  }
  try {
    const result = await openDashboard(paths, running, { print: flags.print });
    if (result.codeUrl !== undefined) {
      io.out(`${result.codeUrl}\n`);
      io.err('This link works once, for 60 seconds, and is now in your terminal scrollback.\n');
    } else if (result.opened === true) {
      io.out(`Opening the dashboard at ${result.url}\nIf no browser tab opens (some sandboxed browsers can't open local files), run \`agent-hangar open --print\`.\n`);
    } else {
      io.err(`agent-hangar: couldn't start a browser; run \`agent-hangar open --print\` and open the link yourself\n`);
      return 1;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof DashboardOpenError)) throw error;
    io.err(`agent-hangar: ${error.message}\n`);
    return 1;
  }
}

async function start(paths: HangarPaths, io: Io, flags: DashboardFlags): Promise<number> {
  const running = await findCoordinator(paths);
  if (running !== undefined) {
    io.out(`A coordinator is already running (pid ${running.discovery.pid}).\n`);
    return flags.open ? showDashboard(paths, io, flags) : 0;
  }
  try {
    return await runCoordinator(paths, {
      version: readVersion(),
      log: (line) => io.err(`${new Date().toISOString()} coordinator: ${line}\n`),
      ...(flags.port !== undefined && { flags: { bind: { port: flags.port } } }),
      ...(process.env['AGENT_HANGAR_DEV'] === '1' && { dev: true }),
      onReady: async (coordinator) => {
        io.out(`Agent Hangar is running at http://${coordinator.host === '::1' ? '[::1]' : coordinator.host}:${coordinator.port}/ (Ctrl+C to stop)\n`);
        if (flags.open) await showDashboard(paths, io, flags);
      },
    });
  } catch (error) {
    if (!(error instanceof CoordinatorRunningError)) throw error;
    // Another `start` won the lock just now: report it once it answers, as when it was already running.
    for (let i = 0; i < 25; i++) {
      const other = await findCoordinator(paths);
      if (other !== undefined) {
        io.out(`A coordinator is already running (pid ${other.discovery.pid}).\n`);
        return flags.open ? showDashboard(paths, io, flags) : 0;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    io.err(`agent-hangar: ${error.message}\n`);
    return 1;
  }
}

async function stop(paths: HangarPaths, io: Io, logout: boolean): Promise<number> {
  const running = await findCoordinator(paths);
  if (running === undefined) {
    io.out('No coordinator is running.\n');
    return 0;
  }
  await stopCoordinator(paths, running, { logout });
  io.out(`Stopped the coordinator (pid ${running.discovery.pid})${logout ? ' and signed out every dashboard' : ''}. Any sessions still running keep running; \`agent-hangar start\` picks them up again.\n`);
  return 0;
}

/** `<command> --help`: that command's own lines from HELP. */
export const COMMAND_HELP: Record<string, string> = {
  start: `Usage: agent-hangar start [--no-open | --print] [--port <n>]

Start the coordinator (or find the running one) and open the dashboard.
  --no-open     don't open a browser
  --print       print a one-time dashboard link (valid 60 s) instead of opening a browser
  --port <n>    listen on this port (default 4317, or config/settings.json). If the port is in use by another
                program, Hangar says so and listens on another one.
`,
  open: `Usage: agent-hangar open [--print]

Open the dashboard of the running coordinator.
  --print       print a one-time dashboard link (valid 60 s) instead of opening a browser
`,
  stop: `Usage: agent-hangar stop [--logout]

Stop the coordinator. Sessions keep running in the session host; \`agent-hangar start\` picks them up again.
  --logout      also sign out every dashboard (revokes all credentials)
`,
  status: `Usage: agent-hangar status [--json]

Say whether the coordinator is running (its pid, version and dashboard address) and the session host. Exits 0 when it runs,
1 when it doesn't.
  --json        print it as JSON
`,
  doctor: `Usage: agent-hangar doctor [--json]

Check what Hangar needs on this machine: Node.js, the terminal module, its folders, the coordinator, the agents
and npm on PATH, and the packs. It changes nothing and goes to no network; it runs only \`<agent> --version\` and
\`npm --version\`. The output has no file contents or environment values, and your home folder as ~, so you can
paste it into a bug report. Exits 1 when a check fails.
  --json        print it as JSON
`,
  paths: `Usage: agent-hangar paths

Print the state, runtime and config directories.
`,
  host: `Usage: agent-hangar host

Run the session host in the foreground (normally started by the coordinator).
`,
  help: HELP,
};
const KNOWN_COMMANDS = new Set(Object.keys(COMMAND_HELP));

/** Commands that run until stopped. Everything else is synchronous (`run`). */
export async function runAsync(argv: readonly string[], io: Io): Promise<number> {
  // Help and --version do nothing, so they answer on any Node; every other command checks it first.
  const informational = argv.length === 0 || ['help', '--help', '-h', '--version', '-v'].includes(argv[0]!);
  const tooOld = informational ? undefined : nodeTooOld(io.nodeVersion ?? process.version);
  if (tooOld !== undefined) {
    io.err(`agent-hangar: ${tooOld}\n`);
    return 1;
  }
  // `<command> --help` (or -h) prints the help, whatever the command.
  if (argv.length > 1 && KNOWN_COMMANDS.has(argv[0]!) && (argv.includes('--help') || argv.includes('-h'))) {
    io.out(COMMAND_HELP[argv[0]!]!);
    return 0;
  }
  if (argv[0] === 'start' || argv[0] === 'open') {
    const flags = parseDashboardFlags(argv.slice(1), argv[0] === 'start');
    if (typeof flags === 'string') {
      io.err(`agent-hangar ${argv[0]}: ${flags}\n`);
      return 2;
    }
    const resolved = paths(io);
    if (resolved === undefined) return 1;
    try {
      return await (argv[0] === 'start' ? start(resolved, io, flags) : showDashboard(resolved, io, flags));
    } catch (error) {
      if (!(error instanceof CoordinatorUnreachableError)) throw error;
      io.err(`agent-hangar: ${error.message}\n`);
      return 1;
    }
  }
  if (argv[0] === 'stop') {
    const extra = argv.slice(1).filter((a) => a !== '--logout');
    if (extra.length > 0) {
      io.err(`agent-hangar stop: unknown option "${extra[0]}"\n`);
      return 2;
    }
    const resolved = paths(io);
    if (resolved === undefined) return 1;
    try {
      return await stop(resolved, io, argv.includes('--logout'));
    } catch (error) {
      if (!(error instanceof CoordinatorUnreachableError || error instanceof DashboardOpenError)) throw error;
      io.err(`agent-hangar: ${error.message}\n`);
      return 1;
    }
  }
  if (argv[0] === 'doctor' || argv[0] === 'status') {
    const extra = argv.slice(1).filter((a) => a !== '--json');
    if (extra.length > 0) {
      io.err(`agent-hangar ${argv[0]}: unknown option "${extra[0]}"\n`);
      return 2;
    }
    const json = argv.includes('--json');
    try {
      return await (argv[0] === 'doctor' ? doctor(json, io) : status(json, io));
    } catch (error) {
      // Each check catches its own errors; this is the last guard: one redacted line (or JSON), never a stack.
      const message = redactedError(error);
      if (json) io.out(`${JSON.stringify({ error: message })}\n`);
      else io.err(`agent-hangar ${argv[0]}: ${message}\n`);
      return 1;
    }
  }
  if (argv[0] === 'host') {
    if (argv.length > 1) {
      io.err('agent-hangar: host takes no arguments\n');
      return 2;
    }
    const resolved = paths(io);
    if (resolved === undefined) return 1;
    try {
      return await runHost(resolved, { log: (line) => io.err(`${line}\n`) });
    } catch (error) {
      io.err(`agent-hangar host: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  return run(argv, io);
}

export function run(argv: readonly string[], io: Io): number {
  const [command] = argv;
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      io.out(HELP);
      return 0;
    case '--version':
    case '-v':
      io.out(`${readVersion()}\n`);
      return 0;
    case 'paths': {
      const resolved = paths(io);
      if (resolved === undefined) return 1;
      io.out(`${JSON.stringify(resolved, null, 2)}\n`);
      return 0;
    }
    default:
      io.err(`agent-hangar: unknown command "${command}"\n\n${HELP}`);
      return 2;
  }
}

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    // npm and npx run bins through a symlink (or a .cmd shim on Windows), so compare real paths.
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const argv = process.argv.slice(2);
  const code = await runAsync(argv, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
  // The host has shut its sessions down by now; exit even if a native handle (a PTY's) still holds the loop.
  if (argv[0] === 'host') process.exit(code);
  process.exitCode = code;
}
