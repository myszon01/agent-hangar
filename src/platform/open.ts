/**
 * Opening a local file with the system's default handler, with an argument array (never a shell string):
 * `xdg-open` on Linux and the BSDs, `open` on macOS, `explorer.exe` on Windows. Only the file path is in argv
 * (docs/architecture.md, section 5.6: never a launch code).
 */
import { spawn } from 'node:child_process';

export function openerFor(platform: NodeJS.Platform, file: string): { command: string; args: string[] } {
  if (platform === 'darwin') return { command: 'open', args: [file] };
  if (platform === 'win32') return { command: 'explorer.exe', args: [file] };
  return { command: 'xdg-open', args: [file] };
}

/** Starts the opener detached. Resolves false if it couldn't be started (no opener installed). */
export function openFile(file: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const { command, args } = openerFor(platform, file);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
