import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { serveStatic } from '../../src/coordinator/static.ts';
import { raw } from './helpers.ts';

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('serveStatic', () => {
  it('serves index.html with a fresh nonce and the CSP, plain-named assets, and nothing else', async () => {
    const root = temp('ah-web-');
    mkdirSync(path.join(root, 'assets'));
    writeFileSync(path.join(root, 'index.html'), '<meta name="csp-nonce" content="__CSP_NONCE__">');
    writeFileSync(path.join(root, 'assets', 'index-abc.js'), 'export {}');
    writeFileSync(path.join(root, 'secret.txt'), 'no');
    const server = createServer((req, res) => {
      if (!serveStatic(root, new URL(req.url ?? '/', 'http://x').pathname, res)) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const a = await raw(port, { path: '/' });
      const b = await raw(port, { path: '/' });
      const nonce = /content="([^"]+)"/.exec(a.body)![1]!;
      assert.notEqual(nonce, /content="([^"]+)"/.exec(b.body)![1], 'a fresh nonce per response');
      assert.equal(a.headers['content-security-policy'], `default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
      assert.equal(a.headers['x-content-type-options'], 'nosniff');
      const js = await raw(port, { path: '/assets/index-abc.js' });
      assert.equal(js.status, 200);
      assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');
      for (const p of ['/secret.txt', '/assets/../secret.txt', '/assets/%2e%2e%2fsecret.txt', '/assets/x.txt', '/assets/.hidden.js', '/assets/sub/a.js', '/other']) {
        assert.equal((await raw(port, { path: p })).status, 404, p);
      }
    } finally {
      server.close();
    }
  });
});
