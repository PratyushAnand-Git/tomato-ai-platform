import { spawn } from 'node:child_process';

const services = [
  { name: 'mock-providers', color: '\x1b[35m', cmd: 'pnpm', args: ['--filter', '@tomato/mock-providers', 'dev'] },
  { name: 'gateway', color: '\x1b[32m', cmd: 'pnpm', args: ['--filter', '@tomato/gateway', 'dev'] },
  { name: 'control-plane', color: '\x1b[36m', cmd: 'pnpm', args: ['--filter', '@tomato/control-plane', 'dev'] },
  { name: 'trace-worker', color: '\x1b[33m', cmd: 'pnpm', args: ['--filter', '@tomato/trace-worker', 'dev'] },
  { name: 'eval-runner', color: '\x1b[34m', cmd: 'pnpm', args: ['--filter', '@tomato/eval-runner', 'dev'] },
  { name: 'admin-ui', color: '\x1b[91m', cmd: 'pnpm', args: ['--filter', '@tomato/admin-ui', 'dev'] },
];

const RESET = '\x1b[0m';
const children = [];

for (const svc of services) {
  const child = spawn(svc.cmd, svc.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    env: { ...process.env },
  });
  children.push(child);

  const prefix = `${svc.color}[${svc.name}]${RESET} `;
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line.trim()) process.stdout.write(prefix + line + '\n');
    }
  });
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line.trim()) process.stderr.write(prefix + line + '\n');
    }
  });
  child.on('exit', (code) => {
    if (code !== null && code !== 0) {
      process.stderr.write(`${prefix}exited with code ${code}\n`);
    }
  });
}

function shutdown() {
  console.log('\nStopping Tomato AI Platform services...');
  for (const c of children) c.kill('SIGINT');
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
