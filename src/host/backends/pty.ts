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

function loadPty(): PtyModule {
  if (cached !== undefined) return cached;
  try {
    cached = createRequire(import.meta.url)(PTY_MODULE) as PtyModule;
    return cached;
  } catch (error) {
    throw new BackendUnavailableError(ptyLoadFailureMessage(error));
  }
}

/** Internals of the Windows terminal used by releaseConoutWorker (pinned version 0.15.0). */
interface WindowsPtyInternals {
  _agent?: { _conoutSocketWorker?: { dispose?: () => void } };
}

/**
 * On Windows the module reads ConPTY output in a worker thread, which it terminates only from `kill()`. After a
 * program exits on its own, nothing does, and the thread keeps the host's event loop alive. `kill()` after exit
 * is not safe: it signals the PIDs that were on the console, which Windows may already have reused. So we
 * dispose just the worker, after the module's own one-second data flush. Checked against 0.15.0; a version bump
 * must re-check it (docs/spikes/pty.md, "Supply chain").
 */
function releaseConoutWorker(pty: PtyProcess): void {
  try {
    (pty as unknown as WindowsPtyInternals)._agent?._conoutSocketWorker?.dispose?.();
  } catch {
    // Already disposed.
  }
}

class PtyBackendProcess implements BackendProcess {
  readonly #pty: PtyProcess;

  constructor(pty: PtyProcess) {
    this.#pty = pty;
    if (process.platform === 'win32') {
      pty.onExit(() => {
        setTimeout(() => releaseConoutWorker(pty), 1500).unref();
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
