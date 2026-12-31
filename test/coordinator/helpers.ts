import { request } from 'node:http';

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: () => unknown;
}

/** A request with full control over headers (fetch won't let us forge Host). */
export function raw(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: { Host: `127.0.0.1:${port}`, ...options.headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: () => JSON.parse(body) }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** Reads SSE messages from a stream until `count` arrived. */
export function sse(port: number, credential: string, lastEventId?: string) {
  const messages: { id: string; event: string; data: unknown }[] = [];
  let buffer = '';
  const waiters: { count: number; resolve: () => void }[] = [];
  const req = request({
    host: '127.0.0.1',
    port,
    path: '/api/events',
    headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${credential}`, ...(lastEventId !== undefined && { 'Last-Event-ID': lastEventId }) },
  });
  const ready = new Promise<number>((resolve, reject) => {
    req.on('response', (res) => {
      resolve(res.statusCode ?? 0);
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        buffer += d;
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (block.startsWith(':')) continue;
          const field = (name: string) => block.split('\n').find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2) ?? '';
          messages.push({ id: field('id'), event: field('event'), data: JSON.parse(field('data')) });
        }
        for (const w of [...waiters]) if (messages.length >= w.count) w.resolve();
      });
    });
    req.on('error', reject);
  });
  req.end();
  return {
    ready,
    messages,
    until: (count: number) =>
      messages.length >= count ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    close: () => req.destroy(),
  };
}
