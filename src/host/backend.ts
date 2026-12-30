/**
 * The session host's backend interface (docs/architecture.md, section 2.3). The pty backend wraps the PTY
 * module; tests use an in-memory one. Swapping the PTY package (for example back to upstream node-pty) touches
 * only backends/pty.ts.
 */
export interface SpawnOptions {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface ExitInfo {
  exitCode: number;
  /** The signal that ended the process, if any (Unix). */
  signal?: number;
}

export interface BackendProcess {
  readonly pid: number;
  onData(listener: (data: Uint8Array) => void): void;
  onExit(listener: (exit: ExitInfo) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Signals the leader only (Unix), or closes the console (Windows). Group signals are the host's job. */
  kill(signal?: NodeJS.Signals): void;
  pause(): void;
  resume(): void;
}

export interface HostBackend {
  readonly name: string;
  spawn(options: SpawnOptions): BackendProcess;
}

/** The backend can't run on this machine (for example the PTY module's binary doesn't load). */
export class BackendUnavailableError extends Error {
  override name = 'BackendUnavailableError';
}
