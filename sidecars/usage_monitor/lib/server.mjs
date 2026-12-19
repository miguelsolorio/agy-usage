import { createServer } from 'node:http';
import { MAX_STANDALONE_BODY_BYTES } from './constants.mjs';

export class FallbackResponse {
  constructor(body, opts = {}) {
    this.body = body;
    this.status = opts.status || 200;
    this.contentType = opts.contentType || 'application/octet-stream';
    this.headers = opts.headers || {};
  }
}

export function isLoopbackOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '[::1]' ||
      u.hostname === '::1'
    );
  } catch {
    return false;
  }
}

export function isLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  try {
    const u = new URL(`http://${hostHeader}`);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '[::1]' ||
      u.hostname === '::1'
    );
  } catch {
    return false;
  }
}

export class FallbackSidecarApp {
  constructor() {
    this.pages = new Map();
    this.routes = new Map();
    this.config = {};
    this.server = null;
  }
  page(path, handler) {
    this.pages.set(path, handler);
  }
  api(path, handler, method = 'GET') {
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
  }
  run() {
    const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
    const server = createServer(async (req, res) => {
      try {
        if (!isLoopbackHost(req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Forbidden host' }));
          return;
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/preload.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end('window.sidecar = window.sidecar || { fetch: (u, o) => fetch(u, o) };');
          return;
        }
        if (req.method === 'GET' && this.pages.has(url.pathname)) {
          const result = await this.pages.get(url.pathname)();
          if (result instanceof FallbackResponse) {
            res.writeHead(result.status, { 'Content-Type': result.contentType, ...result.headers });
            res.end(result.body);
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(result);
          }
          return;
        }
        const key = `${req.method.toUpperCase()} ${url.pathname}`;
        if (this.routes.has(key)) {
          let data = Object.fromEntries(url.searchParams.entries());
          if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
            if (!isLoopbackOrigin(req.headers.origin)) {
              res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Forbidden origin' }));
              return;
            }
            const chunks = [];
            let totalBytes = 0;
            for await (const c of req) {
              totalBytes += c.length;
              if (totalBytes > MAX_STANDALONE_BODY_BYTES) {
                res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
                return;
              }
              chunks.push(c);
            }
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (raw) {
              try {
                data = { ...data, ...JSON.parse(raw) };
              } catch {
                // ignore malformed json
              }
            }
          }
          const result = await this.routes.get(key)(data);
          if (result instanceof FallbackResponse) {
            res.writeHead(result.status, { 'Content-Type': result.contentType, ...result.headers });
            res.end(result.body);
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          }
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    this.server = server;
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      console.log(`[agy-usage] standalone listening on http://127.0.0.1:${addr.port}`);
    });
    return server;
  }
  close() {
    return new Promise((resolve) => {
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }
}

export async function createApp() {
  try {
    const sdk = await import('sidecar_sdk');
    return { app: new sdk.SidecarApp(), ResponseCtor: sdk.Response };
  } catch {
    return { app: new FallbackSidecarApp(), ResponseCtor: FallbackResponse };
  }
}
