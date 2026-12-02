import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

async function startPreview(root) {
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const path = request.url.split('?')[0];
    if (!/^\/[a-zA-Z0-9._/-]*$/.test(path) || path.split('/').some((part) => part === '.' || part === '..')) {
      response.writeHead(404).end();
      return;
    }
    const file = join(root, path, extname(path) ? '' : 'index.html');
    try {
      const bytes = await readFile(file);
      response.writeHead(200, { 'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream' });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) {
        response.writeHead(500).end();
        return;
      }
      const notFound = await readFile(join(root, '404.html')).catch(() => undefined);
      response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }).end(request.method === 'HEAD' ? undefined : notFound);
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

export function previewServers() {
  const open = new Map();
  return {
    async open(root) {
      if (!open.has(root)) {
        open.set(root, startPreview(root).catch((error) => {
          open.delete(root);
          throw error;
        }));
      }
      return (await open.get(root)).url;
    },
    async close() {
      for (const result of await Promise.allSettled(open.values())) {
        if (result.status === 'fulfilled') {
          result.value.server.close();
          result.value.server.closeAllConnections();
        }
      }
      open.clear();
    },
  };
}
