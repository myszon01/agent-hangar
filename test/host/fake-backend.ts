/** An in-memory HostBackend for server tests (docs/architecture.md, section 13: fake transports). */
import type { BackendProcess, ExitInfo, HostBackend, SpawnOptions } from '../../src/host/backend.ts';

export class FakeProcess implements BackendProcess {
  static nextPid = 10_000;
  readonly pid = FakeProcess.nextPid++;
  readonly options: SpawnOptions;
  readonly written: string[] = [];
  readonly signals: (NodeJS.Signals | undefined)[] = [];
  size: [number, number];
  paused = false;
  #data: ((data: Uint8Array) => void)[] = [];
  #exit: ((exit: ExitInfo) => void)[] = [];
  exited = false;

  constructor(options: SpawnOptions) {
    this.options = options;
    this.size = [options.cols, options.rows];
  }

  onData(listener: (data: Uint8Array) => void): void {
    this.#data.push(listener);
  }
  onExit(listener: (exit: ExitInfo) => void): void {
    this.#exit.push(listener);
  }
  write(data: string): void {
    this.written.push(data);
  }
  resize(cols: number, rows: number): void {
    this.size = [cols, rows];
  }
  kill(signal?: NodeJS.Signals): void {
    this.signals.push(signal);
    // Like a well-behaved program: the first signal ends it.
    this.exit({ exitCode: 0, ...(signal !== undefined && { signal: 1 }) });
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }

  /** Test hooks */
  emit(text: string | Uint8Array): void {
    const data = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    for (const l of this.#data) l(data);
  }
  exit(info: ExitInfo): void {
    if (this.exited) return;
    this.exited = true;
    for (const l of this.#exit) l(info);
  }
}

export class FakeBackend implements HostBackend {
  readonly name = 'fake';
  readonly processes: FakeProcess[] = [];
  failNext: Error | undefined;

  spawn(options: SpawnOptions): BackendProcess {
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    const proc = new FakeProcess(options);
    this.processes.push(proc);
    return proc;
  }
}
