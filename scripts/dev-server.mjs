/** Dependency-free stand-in for the Vercel routes. */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import badgeHandler from '../api/index.js';
import healthHandler from '../api/health.js';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT || 3_000);

const FUNCTION_ROUTES = new Map([
  ['/api', badgeHandler],
  ['/badge', badgeHandler],
  ['/api/health', healthHandler],
  ['/health', healthHandler],
]);

const STATIC_ROUTES = new Map([
  ['/', 'docs/index.html'],
  ['/validator.css', 'docs/validator.css'],
  ['/validator.js', 'docs/validator.js'],
  ['/validation.js', 'docs/validation.js'],
  ['/docs/index.html', 'docs/index.html'],
  ['/docs/validator.css', 'docs/validator.css'],
  ['/docs/validator.js', 'docs/validator.js'],
  ['/docs/validation.js', 'docs/validation.js'],
]);

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
]);

/** Repeated parameters remain arrays, matching the Vercel request contract. */
function parseQuery(searchParams) {
  const query = Object.create(null);
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }
  return query;
}

function decorateResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.send = (body) => res.end(body);
  res.json = (body) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };
  return res;
}

async function serveStatic(pathname, res) {
  const relative = STATIC_ROUTES.get(pathname);
  if (!relative) return false;

  const file = resolve(PROJECT_ROOT, relative);
  try {
    const body = await readFile(file);
    res.setHeader('Content-Type', CONTENT_TYPES.get(extname(file)) ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(body);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Creates a server without starting it, so routing can be tested in isolation. */
export function createDevServer() {
  return createServer(async (req, res) => {
    const response = decorateResponse(res);
    let pathname = '/';

    try {
      if (req.url?.startsWith('//')) {
        response.status(400).send('Bad Request\n');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/';
      const handler = FUNCTION_ROUTES.get(pathname);

      if (handler) {
        await handler({ method: req.method, headers: req.headers, query: parseQuery(url.searchParams) }, response);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD');
        response.setHeader('Cache-Control', 'no-store');
        response.status(405).json({ error: 'Method Not Allowed' });
        return;
      }

      if (await serveStatic(pathname, response)) return;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.status(404).send('Not Found\n');
    } catch (error) {
      if (error instanceof URIError || error instanceof TypeError && error.code === 'ERR_INVALID_URL') {
        response.status(400).send('Bad Request\n');
        return;
      }
      console.error(`Request ${req.method} ${pathname} failed:`, error);
      if (!response.headersSent) response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      if (response.headersSent) response.end();
      else response.status(500).send('Internal Server Error\n');
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65_535) throw new Error('PORT must be between 0 and 65535');
  const server = createDevServer();
  server.listen(PORT, HOST, () => {
    const port = server.address().port;
    console.log(`Issues-heroes-badge dev server on http://localhost:${port}`);
    console.log(`  badge   http://localhost:${port}/api?user=readme-SVG&repo=Issues-heroes-badge`);
    console.log(`  health  http://localhost:${port}/api/health`);
    console.log(`  page    http://localhost:${port}/`);
  });
}
