// `pnpm dev`: build a private (noindex) preview when the Worker bundle is missing or older than
// the source, then start the local Worker adapter. Public builds still go through `pnpm build`
// and the editorial release gate.
import { spawnSync, spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

async function newest(root) {
  let latest = 0;
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const info = await stat(join(entry.parentPath, entry.name)).catch(() => null);
    if (info && info.mtimeMs > latest) latest = info.mtimeMs;
  }
  return latest;
}

const bundle = await stat('dist/server/index.js').catch(() => null);
const sources = Math.max(...(await Promise.all(['src', 'runtime', 'scripts', 'drizzle'].map(newest))));
const env = { ...process.env, BUYERSITE_PRIVATE_PREVIEW: process.env.BUYERSITE_PRIVATE_PREVIEW ?? '1' };

if (!bundle || bundle.mtimeMs < sources || process.argv.includes('--rebuild')) {
  console.log('Building a private preview (noindex) before starting…');
  const built = spawnSync('pnpm', ['build'], { stdio: 'inherit', env });
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const server = spawn(process.execPath, ['scripts/dev-server.mjs', ...process.argv.slice(2).filter((arg) => arg !== '--rebuild')], { stdio: 'inherit', env });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
server.on('exit', (code) => process.exit(code ?? 0));
