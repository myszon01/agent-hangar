/**
 * The pty backend: `@homebridge/node-pty-prebuilt-multiarch`, node-pty's API with bundled prebuilds
 * (docs/architecture.md, section 10; docs/spikes/pty.md). Loaded lazily, so the CLI and tests that don't spawn
 * never load the native module, and a load failure becomes a clear error instead of a crash.
 */
import { createRequire } from 'node:module';
import { BackendUnavailableError, type BackendProcess, type ExitInfo, type HostBackend, type SpawnOptions } from '../backend.ts';

export const PTY_MODULE = '@homebridge/node-pty-prebuilt-multiarch';

/** The parts of node-pty's API the backend uses. */
interface PtyModule {
  spawn(file: string, args: string[], options: {
    name: string;
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
    encoding: null;
    useConpty?: boolean;
  }): PtyProcess;
}

interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: Buffer | string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

function glibcVersion(): string | undefined {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return report?.header?.glibcVersionRuntime;
}

/**
 * The message for a PTY module that won't load: which platform, and the two ways out (docs/spikes/pty.md,
 * "Supply chain"). `doctor` prints the same text.
 */
export function ptyLoadFailureMessage(error: unknown, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const glibc = platform === 'linux' ? glibcVersion() : undefined;
  const where = `${platform}-${arch}${glibc !== undefined ? `, glibc ${glibc}` : ''}, Node ${process.versions.node}`;
  const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
  const tools =
    platform === 'darwin' ? 'the Xcode command-line tools (xcode-select --install)'
    : platform === 'win32' ? 'Visual Studio Build Tools with the C++ workload'
    : 'a C++ compiler, make and python3 (for example build-essential and python3)';
  return [
    `The terminal module (${PTY_MODULE}) could not be loaded on ${where}: ${reason}`,
    'Its bundled binaries cover Linux (glibc and musl), macOS and Windows on x64 and arm64.',
    `To build it for this machine instead, install ${tools} and reinstall Agent Hangar, or run it on a supported platform.`,
  ].join('\n');
}

let cached: PtyModule | undefined;

/** Why the PTY module doesn't load on this machine (ptyLoadFailureMessage), or undefined when it does: for doctor. */
export function ptyLoadError(): string | undefined {
  try {
    loadPty();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function loadPty(): PtyModule {
  if (cached !== undefined) return cached;
  try {
    cached = createRequire(import.meta.url)(PTY_MODULE) as PtyModule;
    return cached;
  } catch (error) {
    throw new BackendUnavailableError(ptyLoadFailureMessage(error));
  }
}

/** The PTY module version whose Windows internals releaseWindowsHandles was checked against. */
export const PTY_WORKAROUND_VERSION = '0.15.0';

let workaround: boolean | undefined;

/**
 * Whether the Windows handle workaround applies: only to the exact version it was checked against. Any other
 * version skips it, loudly, because reaching into changed internals would silently do nothing (or worse).
 */
export function windowsWorkaroundApplies(log: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): boolean {
  if (workaround !== undefined) return workaround;
  let version: unknown;
  try {
    version = (createRequire(import.meta.url)(`${PTY_MODULE}/package.json`) as { version?: unknown }).version;
  } catch {
    version = undefined;
  }
  workaround = version === PTY_WORKAROUND_VERSION;
  if (!workaround) {
    log(
      `agent-hangar: WARNING: ${PTY_MODULE} is ${String(version)}, not ${PTY_WORKAROUND_VERSION}; the Windows handle cleanup ` +
        'after a program exits is disabled, and the host may not shut down on its own. Re-check src/host/backends/pty.ts.',
    );
  }
  return workaround;
}

/** Internals of the Windows terminal used by releaseWindowsHandles (pinned version 0.15.0). */
interface WindowsPtyInternals {
  _agent?: {
    _pty?: number;
    _useConptyDll?: boolean;
    _ptyNative?: { kill?: (pty: number, useConptyDll: boolean) => void };
    _inSocket?: { destroy?: () => void };
    _outSocket?: { destroy?: () => void };
    _conoutSocketWorker?: { dispose?: () => void };
  };
}

/**
 * After a program exits on its own on Windows, the module (0.15.0) leaves the pseudoconsole, the console input
 * pipe and the output worker thread open; it releases them only from `kill()`, and they keep the host's event loop
 * alive. `kill()` itself is not safe after an exit: it also signals the PIDs that were on the console, which
 * Windows may already have reused. So we release only the handles. The native `kill` here is
 * ClosePseudoConsole, nothing more (src/win/conpty.cc, PtyKill). Run after the module's one-second output flush.
 * A version bump must re-check this (docs/spikes/pty.md, "Supply chain").
 */
function releaseWindowsHandles(pty: PtyProcess): void {
  const agent = (pty as unknown as WindowsPtyInternals)._agent;
  if (agent === undefined) return;
  const steps = [
    () => agent._pty !== undefined && agent._ptyNative?.kill?.(agent._pty, agent._useConptyDll === true),
    () => agent._inSocket?.destroy?.(),
    () => agent._outSocket?.destroy?.(),
    () => agent._conoutSocketWorker?.dispose?.(),
  ];
  for (const step of steps) {
    try {
      step();
    } catch {
      // Already released.
    }
  }
}

class PtyBackendProcess implements BackendProcess {
  readonly #pty: PtyProcess;

  constructor(pty: PtyProcess) {
    this.#pty = pty;
    if (process.platform === 'win32' && windowsWorkaroundApplies()) {
      pty.onExit(() => {
        setTimeout(() => releaseWindowsHandles(pty), 1500).unref();
      });
    }
  }

  get pid(): number {
    return this.#pty.pid;
  }

  onData(listener: (data: Uint8Array) => void): void {
    // With encoding null the module hands out Buffers; on Windows it may still give strings.
    this.#pty.onData((data) => listener(typeof data === 'string' ? Buffer.from(data, 'utf8') : data));
  }

  onExit(listener: (exit: ExitInfo) => void): void {
    this.#pty.onExit(({ exitCode, signal }) => listener(signal !== undefined && signal !== 0 ? { exitCode, signal } : { exitCode }));
  }

  write(data: string): void {
    this.#pty.write(data);
  }

  resize(cols: number, rows: number): void {
    this.#pty.resize(cols, rows);
  }

  kill(signal?: NodeJS.Signals): void {
    // node-pty's Windows kill takes no signal.
    if (process.platform === 'win32' || signal === undefined) this.#pty.kill();
    else this.#pty.kill(signal);
  }

  pause(): void {
    this.#pty.pause();
  }

  resume(): void {
    this.#pty.resume();
  }
}

export const ptyBackend: HostBackend = {
  name: 'pty',
  spawn(options: SpawnOptions): BackendProcess {
    const pty = loadPty();
    return new PtyBackendProcess(
      pty.spawn(options.file, options.args, {
        name: 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
        encoding: null,
      }),
    );
  },
};

/** Loads the module now, so `agent-hangar host` fails at start with the message above rather than on first spawn. */
export function checkPtyBackend(): void {
  loadPty();
}
