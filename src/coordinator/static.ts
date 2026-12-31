/**
 * Serves the built dashboard (dist/web, section 2.5) with the strict CSP of L6. Only `/` (index.html) and
 * files directly under `/assets/` with plain names are served; everything else is 404, so no path can leave the
 * directory.
 *
 * xterm.js injects `<style>` elements, which `style-src 'self'` would block, so index.html is served with a
 * fresh nonce in both the CSP and a `<meta name="csp-nonce">` that the terminal component applies to those
 * elements only. Scripts stay `'self'` only.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NONCE_PLACEHOLDER = '__CSP_NONCE__';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `style-src 'self' 'nonce-${nonce}'`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** dist/web next to the built coordinator, or, running from src, the one the build made. */
export function defaultWebRoot(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [path.join(here, '..', 'web'), path.join(here, '..', '..', 'dist', 'web')].find((dir) => existsSync(path.join(dir, 'index.html')));
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const;

/** Answers a GET for the dashboard; returns false when the path is not one it serves. */
export function serveStatic(root: string | undefined, pathname: string, res: ServerResponse): boolean {
  if (root === undefined) return false;
  if (pathname === '/' || pathname === '/index.html') {
    const file = path.join(root, 'index.html');
    if (!existsSync(file)) return false;
    const nonce = randomBytes(16).toString('base64');
    const html = readFileSync(file, 'utf8').replaceAll(NONCE_PLACEHOLDER, nonce);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Security-Policy': contentSecurityPolicy(nonce),
      'Cache-Control': 'no-store',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
    return true;
  }
  const match = /^\/assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(pathname);
  if (match === null) return false;
  const name = match[1]!;
  const type = TYPES[path.extname(name)];
  if (type === undefined || name.includes('..')) return false;
  const file = path.join(root, 'assets', name);
  try {
    if (!statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  const body = readFileSync(file);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Security-Policy': "default-src 'none'",
    // Vite puts a content hash in every asset name.
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Type': type,
    'Content-Length': body.length,
  });
  res.end(body);
  return true;
}
