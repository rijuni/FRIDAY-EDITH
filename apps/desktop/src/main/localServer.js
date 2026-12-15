import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8'
});

/**
 * Starts a loopback-only (127.0.0.1) HTTP static + /v1 HTTP/WebSocket reverse proxy server
 * for packaged Electron production builds so the React frontend runs on a genuine
 * same-origin HTTP context (preserving httpOnly cookies, CSRF, AudioWorklet, and WASM).
 */
export async function startLocalDesktopServer({
  distDir,
  apiTargetUrl = 'http://127.0.0.1:3000',
  host = '127.0.0.1',
  port = 0
}) {
  const resolvedDistDir = path.resolve(distDir);
  const parsedApi = new URL(apiTargetUrl);
  const clientLib = parsedApi.protocol === 'https:' ? https : http;

  const isApiPath = (reqUrl) => reqUrl === '/v1' || reqUrl.startsWith('/v1/') || reqUrl.startsWith('/v1?');

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';

    // 1. Proxy /v1/* HTTP API requests to the configured Node API
    if (isApiPath(rawUrl)) {
      const targetPath = new URL(rawUrl, parsedApi).pathname + new URL(rawUrl, parsedApi).search;
      const headers = { ...req.headers, host: parsedApi.host };
      const proxyReq = clientLib.request(
        {
          hostname: parsedApi.hostname,
          port: parsedApi.port || (parsedApi.protocol === 'https:' ? 443 : 80),
          path: targetPath,
          method: req.method,
          headers
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ status: 'error', statusCode: 502, message: 'F.R.I.D.A.Y. API service is unreachable.' }));
      });
      req.pipe(proxyReq);
      return;
    }

    // 2. Serve packaged frontend static assets strictly from distDir
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let candidatePath = path.resolve(resolvedDistDir, relative);

    if (candidatePath !== resolvedDistDir && !candidatePath.startsWith(`${resolvedDistDir}${path.sep}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(candidatePath) || fs.statSync(candidatePath).isDirectory()) {
      // SPA route fallback when path has no file extension
      if (!path.extname(pathname)) {
        candidatePath = path.join(resolvedDistDir, 'index.html');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
    }

    if (!fs.existsSync(candidatePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(candidatePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600'
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(candidatePath).pipe(res);
  });

  // 3. Proxy WebSocket upgrades (/v1/friday/voice/ws) to the Node API
  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url || '/';
    if (!isApiPath(rawUrl)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const targetUrl = new URL(rawUrl, parsedApi);
    const headers = { ...req.headers, host: parsedApi.host };
    const proxyReq = clientLib.request({
      hostname: parsedApi.hostname,
      port: parsedApi.port || (parsedApi.protocol === 'https:' ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method: 'GET',
      headers
    });

    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      const headerLines = [`HTTP/1.1 ${proxyRes.statusCode || 101} ${proxyRes.statusMessage || 'Switching Protocols'}`];
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headerLines.push(`${k}: ${item}`);
        } else if (v !== undefined) {
          headerLines.push(`${k}: ${v}`);
        }
      }
      socket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (proxyHead && proxyHead.length > 0) socket.write(proxyHead);
      if (head && head.length > 0) proxySocket.write(head);

      proxySocket.pipe(socket);
      socket.pipe(proxySocket);

      proxySocket.on('error', () => socket.destroy());
      socket.on('error', () => proxySocket.destroy());
    });

    proxyReq.on('response', (proxyRes) => {
      socket.write(`HTTP/1.1 ${proxyRes.statusCode || 502} ${proxyRes.statusMessage || 'Bad Gateway'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });

    proxyReq.on('error', () => {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    proxyReq.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const origin = `http://${host}:${addr.port}`;

  return {
    origin,
    port: addr.port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  };
}
