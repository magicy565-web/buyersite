import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { loadUnitConfig } from './config.mjs';

test(
  'private CLI starts without a model, persists queued work across serve → worker restart, and shuts down',
  { timeout: 20_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'knowledge-cli-'));
    const token = randomBytes(32).toString('hex');
    const tokensPath = join(directory, 'tokens.json');
    await writeFile(
      tokensPath,
      JSON.stringify([{ token, actorId: 'cli-reviewer', role: 'reviewer' }]),
      { mode: 0o600 },
    );
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const env = {
      ...process.env,
      KI_ENTERPRISE_ID: 'cli-tenant',
      KI_DATABASE_PATH: join(directory, 'unit.sqlite'),
      KI_TOKENS_FILE: tokensPath,
      KI_PORT: String(port),
      KI_HOST: '127.0.0.1',
      KI_POLL_MS: '100',
      KI_MODEL: '',
      KI_OPENAI_API_KEY: '',
      KI_VISION_MODEL: '',
      KI_TRANSCRIPTION_MODEL: '',
      KI_LIBRARY_ORIGIN: '',
      KI_PUBLIC_ORIGIN: '',
    };
    const children = [];
    t.after(async () => {
      for (const child of children)
        if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      await Promise.all(
        children.map((child) =>
          child.exitCode == null && child.signalCode == null
            ? once(child, 'exit').catch(() => {})
            : null,
        ),
      );
      await rm(directory, { recursive: true, force: true });
    });
    async function start(mode) {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('./cli.mjs', import.meta.url)), mode],
        { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      children.push(child);
      let output = '';
      let errors = '';
      child.stderr.on('data', (chunk) => {
        errors += chunk;
      });
      await new Promise((resolve, reject) => {
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('"status":"started"')) resolve();
        });
        child.once('exit', () => reject(new Error(`CLI failed before startup: ${errors}`)));
      });
      return child;
    }
    async function stop(child) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      const [code] = await exit;
      assert.equal(code, 0);
    }
    async function request(path, body) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await response.json();
      assert.equal(response.status, 200, JSON.stringify(json));
      return json.data;
    }
    let server = await start('serve');
    assert.equal((await request('/v1/session')).capabilities.extract, false);
    const entity = { type: 'product', id: 'CLI-1', label: 'CLI fixture' };
    await request('/v1/entities', { entity });
    const upload = await request('/v1/uploads', {
      entity,
      filename: 'fixture.txt',
      media_type: 'text/plain',
      base64: Buffer.from('型号：CLI-1\n材质：钢').toString('base64'),
      request_id: 'persisted-upload',
    });
    assert.equal(upload.job.status, 'queued');
    await stop(server);
    const worker = await start('worker');
    server = await start('serve');
    let job;
    for (let attempt = 0; attempt < 60; attempt++) {
      job = (await request('/v1/jobs')).items.find((row) => row.id === upload.job.id);
      if (job.status === 'succeeded') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result.status, 'needs_attention');
    assert.equal((await request('/v1/sources')).items[0].status, 'needs_semantic_provider');
    await stop(worker);
    await stop(server);
  },
);

test('configuration requires complete provider settings and bounded timing', () => {
  const env = { KI_ENTERPRISE_ID: 'tenant', KI_DATABASE_PATH: '/tmp/unused.sqlite' };
  assert.throws(() => loadUnitConfig(env), { code: 'TOKENS_REQUIRED' });
  assert.throws(() => loadUnitConfig({ ...env, KI_MODEL: 'configured' }, { http: false }), {
    code: 'INCOMPLETE_PROVIDER_CONFIG',
  });
  assert.throws(() => loadUnitConfig({ ...env, KI_FRESHNESS_MS: 'NaN' }, { http: false }), {
    code: 'INVALID_CONFIG',
  });
  assert.equal(loadUnitConfig(env, { http: false }).provider, undefined);
});
