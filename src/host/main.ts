/**
 * `agent-hangar host`: runs the session host daemon in the foreground (docs/architecture.md, sections 2.3 and
 * 4.1). The coordinator starts it detached with its output going to a log file; it can also be run by hand for
 * debugging. It exits when told to (SIGINT/SIGTERM), terminating its sessions first.
 */
import { hostEndpoint } from '../platform/ipc.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { loadOrCreateHostSecret } from '../platform/secret.ts';
import { checkPtyBackend, ptyBackend } from './backends/pty.ts';
import { HostServer, isListening } from './server.ts';

export interface HostCommandIo {
  log: (line: string) => void;
  /** The installed copy this host runs from (section 8.4); omitted when run by hand. */
  versionId?: string;
}

export async function runHost(paths: HangarPaths, io: HostCommandIo): Promise<number> {
  const log = (line: string) => io.log(`${new Date().toISOString()} host: ${line}`);
  // Fail now, with the platform and the way out, if the PTY module can't load here.
  checkPtyBackend();
  const endpoint = hostEndpoint(paths);
  if ((await isListening(endpoint)) === true) {
    io.log('agent-hangar: a session host is already running for this state directory');
    return 1;
  }
  // Last resort: the sessions are the point of the host, so a bug in one request must not take them all down.
  process.on('uncaughtException', (error) => log(`uncaught exception (host kept running): ${error.stack ?? error.message}`));
  process.on('unhandledRejection', (reason) => log(`unhandled rejection (host kept running): ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`));
  const secret = loadOrCreateHostSecret(paths);
  let drained!: () => void;
  const whenDrained = new Promise<void>((resolve) => (drained = resolve));
  const server = new HostServer({
    backend: ptyBackend,
    secret,
    log,
    onDrained: () => drained(),
    ...(io.versionId !== undefined && { versionId: io.versionId }),
  });
  await server.listen(endpoint);
  log(`listening (protocol v1, instance ${server.instanceId}, pid ${process.pid}, copy ${io.versionId ?? 'unversioned'})`);
  await Promise.race([
    whenDrained,
    new Promise<void>((resolve) => {
      const stop = (signal: string) => {
        log(`${signal}: terminating ${server.sessionCount} session(s)`);
        resolve();
      };
      process.once('SIGINT', () => stop('SIGINT'));
      process.once('SIGTERM', () => stop('SIGTERM'));
    }),
  ]);
  await server.shutdown();
  log('stopped');
  return 0;
}
