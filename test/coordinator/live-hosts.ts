import { existsSync } from 'node:fs';
import { HostClient } from '../../src/host/client.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { loadOrCreateHostSecret } from '../../src/platform/secret.ts';

/** The state, runtime and config folders one coordinator and its session host used. */
export interface TestPaths {
  state: string;
  runtime: string;
  config: string;
}

/** Whether `pid` is still running; ESRCH (gone) and EPERM (no longer ours to signal) count as gone. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops only what a live session host reports, for each set of paths a test used: its running sessions (the host
 * kills each agent itself), then the host itself by the PID it reports right then. Never a PID saved earlier or
 * read from a file, which may be another program's by now. Then waits, up to 30 s, until they have exited: on
 * Windows a process keeps its working folder busy until it is gone, and an agent can take seconds to go.
 */
export async function stopLiveHosts(all: Iterable<TestPaths>): Promise<void> {
  const pids: number[] = [];
  for (const paths of all) {
    if (!existsSync(paths.runtime)) continue;
    let client: HostClient | undefined;
    try {
      client = await HostClient.connect(hostEndpoint(paths), loadOrCreateHostSecret(paths), { retryMs: 0, requestTimeoutMs: 2000 });
      for (const session of (await client.list()).filter((s) => s.running)) {
        pids.push(session.pid);
        await client.kill(session.hostId).catch(() => {});
      }
      const host = (await client.info()).pid;
      client.close();
      client = undefined;
      pids.push(host);
      try {
        process.kill(host, 'SIGKILL');
      } catch {
        // Gone already.
      }
    } catch {
      // No host answers there: nothing of it runs.
    } finally {
      client?.close();
    }
  }
  const until = Date.now() + 30_000;
  while (pids.some(alive) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
}
