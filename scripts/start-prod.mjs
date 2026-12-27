import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT ?? 8080);
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? 3000);
const CONTROL_PLANE_PORT = Number(process.env.CONTROL_PLANE_PORT ?? 3001);
const UI_DIST = path.join(ROOT, 'apps', 'admin-ui', 'dist');

// Ensure DB path resolves from repo root and seed initial demo data if empty
const childEnv = {
  ...process.env,
  GATEWAY_PORT: String(GATEWAY_PORT),
  CONTROL_PLANE_PORT: String(CONTROL_PLANE_PORT),
  GATEWAY_URL: process.env.GATEWAY_URL ?? `http://127.0.0.1:${GATEWAY_PORT}`,
  ENABLE_EVAL_HOOKS: process.env.ENABLE_EVAL_HOOKS ?? 'true',
  SQLITE_PATH: process.env.SQLITE_PATH
    ? path.isAbsolute(process.env.SQLITE_PATH)
      ? process.env.SQLITE_PATH
      : path.resolve(ROOT, process.env.SQLITE_PATH)
    : path.join(ROOT, 'data', 'tomato.db'),
};

fs.mkdirSync(path.dirname(childEnv.SQLITE_PATH), { recursive: true });

// Auto-seed once on cold start so live incognito visits immediately have rich data
if (!fs.existsSync(childEnv.SQLITE_PATH)) {
  console.log('[start-prod] Seeding initial database...');
  spawnSync(process.execPath, ['--import', 'tsx', 'scripts/seed.ts'], {
    cwd: ROOT,
    env: childEnv,
    stdio: 'inherit',
  });
}

const procs = [
  { name: 'gateway', args: ['services/gateway/dist/index.js'] },
  { name: 'control-plane', args: ['services/control-plane/dist/index.js'] },
  { name: 'trace-worker', args: ['services/trace-worker/dist/index.js'] },
  { name: 'eval-runner', args: ['services/eval-runner/dist/index.js'] },
];

if (childEnv.ENABLE_MOCK_PROVIDERS === 'true') {
  procs.unshift({ name: 'mock-providers', args: ['services/mock-providers/dist/index.js'] });
}

const children = procs.map((svc) => {
  const child = spawn(process.execPath, svc.args, {
    cwd: ROOT,
    env: childEnv,
    stdio: 'inherit',
  });
  child.on('exit', (code) => {
    console.log(`[start-prod] ${svc.name} exited with code ${code}`);
  });
  return child;
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function resolveTargetPort(urlPath) {
  if (
    urlPath.startsWith('/v1/') ||
    urlPath === '/v1' ||
    urlPath.startsWith('/api/eval/') ||
    urlPath === '/metrics' ||
    urlPath === '/gw-health'
  ) {
    return GATEWAY_PORT;
  }
  if (urlPath.startsWith('/api/')) {
    return CONTROL_PLANE_PORT;
  }
  return null;
}

function proxyRequest(req, res, targetPort) {
  const reqPath = req.url === '/gw-health' ? '/health' : req.url;
  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: targetPort,
      path: reqPath,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );
  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Upstream unavailable: ${err.message}`, type: 'proxy_error' } }));
  });
  req.pipe(proxyReq, { end: true });
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];

  if (urlPath === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'tomato-ai-platform' }));
    return;
  }

  const targetPort = resolveTargetPort(urlPath);
  if (targetPort) {
    proxyRequest(req, res, targetPort);
    return;
  }

  // Serve static built Admin UI (SPA fallback to index.html)
  const safePath = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(UI_DIST, safePath === '/' ? 'index.html' : safePath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(UI_DIST, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[start-prod] Tomato AI Platform unified server listening on http://0.0.0.0:${PORT}`);
});

function shutdown() {
  server.close();
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
