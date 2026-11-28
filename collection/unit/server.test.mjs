import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createUnitServer } from './server.mjs';
import { createUnitWorker } from './worker.mjs';

const access = {
  viewer: 'test-viewer-credential-'.padEnd(40, 'v'),
  operator: 'test-operator-credential-'.padEnd(40, 'o'),
  reviewer: 'test-reviewer-credential-'.padEnd(40, 'r'),
};
const tokens = Object.entries(access).map(([role, token]) => ({
  token,
  role,
  actorId: `test-${role}`,
}));
const product = { type: 'product', id: 'A1', label: 'Sample product' };
const provider = {
  async extract({ segments }) {
    return {
      facts: [
        {
          field: 'product.material',
          value: segments[0].text,
          confidence: 0.9,
          evidence: [{ segment_id: segments[0].id, quote: segments[0].text }],
        },
      ],
      questions: [],
    };
  },
};

function request(
  base,
  path,
  { method = 'GET', role, token, body, rawBody, chunks, headers = {} } = {},
) {
  return new Promise((resolve, reject) => {
    const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = httpRequest(
      new URL(base),
      {
        path,
        method,
        headers: {
          ...(role || token ? { Authorization: `Bearer ${token ?? access[role]}` } : {}),
          ...(payload !== undefined || chunks ? { 'Content-Type': 'application/json' } : {}),
          ...(payload !== undefined ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const data = [];
        res.on('data', (chunk) => data.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(data).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            /* Static resources and 304 have no JSON. */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error('HTTP test request timed out')));
    req.on('error', reject);
    if (chunks) for (const chunk of chunks) req.write(chunk);
    req.end(payload);
  });
}

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-http-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  const applications = [];
  const workers = [];
  async function open(overrides = {}) {
    const app = createUnitServer({
      databasePath,
      enterpriseId: 'tenant-a',
      tokens,
      provider,
      ...options,
      ...overrides,
    });
    applications.push(app);
    const base = await app.listen({ port: 0 });
    return { app, base, request: (path, config) => request(base, path, config) };
  }
  t.after(async () => {
    for (const worker of workers) await worker.stop({ wait: false });
    for (const app of applications) await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const first = await open();
  return {
    ...first,
    open,
    databasePath,
    worker() {
      const worker = createUnitWorker({
        jobs: first.app.jobs,
        createUnit: first.app.createWorkerUnit,
        workerId: 'http-test-worker',
      });
      workers.push(worker);
      return worker;
    },
  };
}

async function register(f, entity = product) {
  const response = await f.request('/v1/entities', {
    method: 'POST',
    role: 'operator',
    body: { entity },
  });
  assert.equal(response.status, 200, response.text);
}

async function upload(f, value, requestId) {
  const response = await f.request('/v1/uploads', {
    method: 'POST',
    role: 'operator',
    body: {
      filename: `${requestId}.txt`,
      media_type: 'text/plain',
      base64: Buffer.from(value).toString('base64'),
      entity: product,
      request_id: requestId,
    },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal((await f.worker().runOnce()).status, 'succeeded');
  return response.json.data.source;
}

test('private API requires a valid bearer token and fixes identity to host configuration', async (t) => {
  const f = await fixture(t);
  const health = await f.request('/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.service, 'buyersite-knowledge-unit');
  for (const config of [
    {},
    { token: 'incorrect' },
    { headers: { Authorization: `Basic ${access.viewer}` } },
  ]) {
    const denied = await f.request('/v1/session', config);
    assert.equal(denied.status, 401);
    assert.equal(denied.json.error.code, 'UNAUTHENTICATED');
    assert.equal(denied.headers['www-authenticate'], 'Bearer');
    assert.equal(denied.headers['cache-control'], 'no-store');
  }
  assert.equal((await f.request(`/v1/session?token=${access.viewer}`)).status, 401);
  const session = await f.request('/v1/session?enterpriseId=tenant-b&actorId=owner', {
    role: 'viewer',
    headers: { 'X-Enterprise-Id': 'tenant-b', 'X-Actor-Id': 'owner' },
  });
  assert.equal(session.status, 200);
  assert.deepEqual(
    {
      enterprise: session.json.data.enterpriseId,
      actor: session.json.data.actorId,
      role: session.json.data.role,
    },
    { enterprise: 'tenant-a', actor: 'test-viewer', role: 'viewer' },
  );
  assert.ok(!session.text.includes(access.viewer));
});

test('viewer, operator and reviewer roles separate reads, operations and confirmation', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/entities', { role: 'viewer' })).status, 200);
  for (const path of ['/v1/entities', '/v1/jobs', '/v1/uploads', '/v1/review', '/v1/answer']) {
    const denied = await f.request(path, { method: 'POST', role: 'viewer', body: {} });
    assert.equal(denied.status, 403, path);
    assert.equal(denied.json.error.code, 'FORBIDDEN');
  }
  await register(f);
  for (const path of ['/v1/review', '/v1/answer', '/v1/defer', '/v1/resume', '/v1/supplement']) {
    assert.equal(
      (await f.request(path, { method: 'POST', role: 'operator', body: {} })).status,
      403,
      path,
    );
  }
  assert.equal((await f.request('/v1/audit', { role: 'viewer' })).status, 403);
  assert.equal((await f.request('/v1/audit', { role: 'operator' })).status, 403);
  assert.equal((await f.request('/v1/audit', { role: 'reviewer' })).status, 200);
  assert.equal(
    (await f.request('/v1/schedules?id=missing', { method: 'DELETE', role: 'viewer' })).status,
    403,
  );
});

test('tenant injection cannot redirect requests or access another enterprise in the same database', async (t) => {
  const f = await fixture(t);
  const peer = await f.open({ enterpriseId: 'tenant-b' });
  await register(peer, { type: 'product', id: 'private-b', label: 'Private B product' });
  for (const key of [
    'enterpriseId',
    'enterprise_id',
    'actorId',
    'actor_id',
    'principal',
    'databasePath',
    'library',
    'provider',
  ]) {
    const response = await f.request('/v1/entities', {
      method: 'POST',
      role: 'operator',
      body: { entity: product, [key]: 'tenant-b' },
    });
    assert.equal(response.status, 400, key);
    assert.equal(response.json.error.code, 'HOST_CONFIGURATION_FORBIDDEN');
  }
  const nested = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    body: {
      kind: 'sync',
      request_id: 'inject',
      args: { enterprise_id: 'tenant-b' },
    },
  });
  assert.equal(nested.status, 400);
  assert.equal(nested.json.error.code, 'JOB_INVALID_INPUT');
  assert.equal(
    (await f.request('/v1/knowledge?entity=product:private-b', { role: 'viewer' })).status,
    404,
  );
  const entities = await f.request('/v1/entities?enterprise_id=tenant-b', { role: 'viewer' });
  assert.deepEqual(entities.json.data.items, []);
});

test('host and origin validation require the exact configured origin including its scheme', async (t) => {
  const f = await fixture(t, { publicOrigin: 'https://knowledge.example' });
  const local = new URL(f.base).host;
  assert.equal(
    (await f.request('/v1/session', { role: 'viewer', headers: { Origin: f.base } })).status,
    200,
  );
  assert.equal(
    (
      await f.request('/v1/session', {
        role: 'viewer',
        headers: { Host: 'knowledge.example', Origin: 'https://knowledge.example' },
      })
    ).status,
    200,
  );
  for (const headers of [
    { Host: 'knowledge.example', Origin: 'http://knowledge.example' },
    { Host: 'knowledge.example', Origin: 'https://knowledge.example.evil' },
    { Host: local, Origin: 'https://foreign.example' },
    { Host: 'foreign.example' },
  ]) {
    const response = await f.request('/v1/session', { role: 'viewer', headers });
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(response.json.error.code, 'ORIGIN_FORBIDDEN');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  }
});

test('explicit routing cannot resolve prototype names or expose private filesystem files', async (t) => {
  const f = await fixture(t);
  for (const path of [
    '/v1/__proto__',
    '/v1/constructor',
    '/v1/toString',
    '/server.mjs',
    '/jobs.mjs',
    '/knowledge.sqlite',
    '/ui/../server.mjs',
  ]) {
    const response = await f.request(path, { role: 'viewer' });
    assert.equal(response.status, 404, path);
    assert.equal(response.json.error.code, 'NOT_FOUND');
  }
  const polluted = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    rawBody: '{"kind":"sync","request_id":"prototype","args":{"__proto__":{"polluted":true}}}',
  });
  assert.equal(polluted.status, 400);
  assert.equal({}.polluted, undefined);
});

test('JSON requests enforce content type, shape and declared body size', async (t) => {
  const f = await fixture(t);
  for (const rawBody of ['[1]', 'null', '{broken']) {
    const response = await f.request('/v1/jobs', { method: 'POST', role: 'operator', rawBody });
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'INVALID_JSON');
  }
  const type = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    body: {},
    headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(type.status, 400);
  assert.equal(type.json.error.code, 'CONTENT_TYPE_REQUIRED');
  const declared = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    rawBody: '',
    headers: { 'Content-Length': 256 * 1024 + 1 },
  });
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error.code, 'BODY_TOO_LARGE');
});

test('chunked oversized JSON receives a structured 413 before the connection closes', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    chunks: [
      '{"data":"',
      'a'.repeat(100 * 1024),
      'b'.repeat(100 * 1024),
      'c'.repeat(100 * 1024),
      '"}',
    ],
  });
  assert.equal(response.status, 413);
  assert.equal(response.json.error.code, 'BODY_TOO_LARGE');
});

test('login assets are allowlisted, have a restrictive CSP and never embed enterprise data or tokens', async (t) => {
  const f = await fixture(t);
  await register(f);
  for (const [path, type] of [
    ['/', 'text/html'],
    ['/app.js', 'text/javascript'],
    ['/style.css', 'text/css'],
  ]) {
    const response = await f.request(path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers['content-type'].startsWith(type));
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
    assert.match(response.headers['content-security-policy'], /default-src 'none'/);
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.ok(!response.headers['content-security-policy'].includes('unsafe-'));
    for (const token of Object.values(access)) assert.ok(!response.text.includes(token));
    assert.ok(!response.text.includes('tenant-a'));
    assert.ok(!response.text.includes('Sample product'));
  }
  assert.equal((await f.request('/knowledge.sqlite')).status, 401);
  assert.equal((await f.request('/v1/entities')).status, 401);
});

test('HTTP enqueue is idempotent and read-only job listings never expose active lease credentials', async (t) => {
  const f = await fixture(t);
  const body = { kind: 'learn', args: {}, request_id: 'run-1' };
  const first = await f.request('/v1/jobs', { method: 'POST', role: 'operator', body });
  const again = await f.request('/v1/jobs', { method: 'POST', role: 'operator', body });
  assert.equal(first.status, 200);
  assert.equal(first.json.data.id, again.json.data.id);
  const conflict = await f.request('/v1/jobs', {
    method: 'POST',
    role: 'operator',
    body: { ...body, kind: 'sync' },
  });
  assert.equal(conflict.status, 400);
  assert.equal(conflict.json.error.code, 'JOB_IDEMPOTENCY_CONFLICT');
  const active = f.app.jobs.claim({ workerId: 'test' });
  const listed = await f.request('/v1/jobs', { role: 'viewer' });
  assert.ok(!listed.text.includes(active.token));
  assert.ok(!Object.hasOwn(listed.json.data.items[0], 'token'));
  assert.equal(
    (
      await f.request('/v1/jobs/cancel', {
        method: 'POST',
        role: 'operator',
        body: { id: active.id },
      })
    ).status,
    200,
  );
  assert.throws(() => f.app.jobs.assertLease({ id: active.id, token: active.token }), {
    code: 'JOB_LEASE_LOST',
  });
});

test('consumer export excludes candidates, supports semantic ETags, and withdraws disputed facts', async (t) => {
  const f = await fixture(t);
  await register(f);
  await upload(f, 'Cotton', 'cotton');
  const path = '/v1/knowledge/export?entity=product:A1';
  const initial = await f.request(path, { role: 'viewer' });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json.data.facts, []);
  assert.ok(!Object.hasOwn(initial.json.data, 'learning'));
  assert.match(initial.headers.etag, /^W\/"[a-f0-9]+"$/);
  const workspace = await f.request('/v1/knowledge?entity=product:A1', { role: 'viewer' });
  const fact = workspace.json.data.facts.find((row) => row.value === 'Cotton');
  assert.equal(fact.status, 'candidate');
  const reviewed = await f.request('/v1/review', {
    method: 'POST',
    role: 'reviewer',
    body: { entity: product, fact_id: fact.id, action: 'confirm' },
  });
  assert.equal(reviewed.status, 200, reviewed.text);
  const confirmed = await f.request(path, {
    role: 'viewer',
    headers: { 'If-None-Match': initial.headers.etag },
  });
  assert.equal(confirmed.status, 200);
  assert.notEqual(confirmed.headers.etag, initial.headers.etag);
  assert.deepEqual(
    confirmed.json.data.facts.map((row) => row.value),
    ['Cotton'],
  );
  assert.ok(confirmed.json.data.facts[0].evidence[0].sha256);
  assert.equal(confirmed.headers['cache-control'], 'no-store');
  for (const value of [
    confirmed.headers.etag,
    confirmed.headers.etag.slice(2),
    `"older", ${confirmed.headers.etag}`,
    '*',
  ]) {
    const unchanged = await f.request(path, {
      role: 'viewer',
      headers: { 'If-None-Match': value },
    });
    assert.equal(unchanged.status, 304, value);
    assert.equal(unchanged.text, '');
    assert.equal(unchanged.headers.etag, confirmed.headers.etag);
  }
  await upload(f, 'Wool', 'wool');
  const disputed = await f.request(path, {
    role: 'viewer',
    headers: { 'If-None-Match': confirmed.headers.etag },
  });
  assert.equal(disputed.status, 200);
  assert.deepEqual(disputed.json.data.facts, []);
  assert.deepEqual(disputed.json.data.disputed_fields, ['product.material']);
  assert.equal(disputed.json.data.ready, false);
});

test('retiring an original source invalidates its consumer version and confirmed facts', async (t) => {
  const f = await fixture(t);
  await register(f);
  const source = await upload(f, 'Cotton', 'retire-cotton');
  const workspace = await f.request('/v1/knowledge?entity=product:A1', { role: 'viewer' });
  const fact = workspace.json.data.facts[0];
  assert.equal(
    (
      await f.request('/v1/review', {
        method: 'POST',
        role: 'reviewer',
        body: { entity: product, fact_id: fact.id, action: 'confirm' },
      })
    ).status,
    200,
  );
  const path = '/v1/knowledge/export?entity=product:A1';
  const before = await f.request(path, { role: 'viewer' });
  const retired = await f.request('/v1/source/retire', {
    method: 'POST',
    role: 'operator',
    body: {
      source_id: source.source_id,
      revision: source.revision,
      reason: 'Superseded product specification',
    },
  });
  assert.equal(retired.status, 200, retired.text);
  const after = await f.request(path, {
    role: 'viewer',
    headers: { 'If-None-Match': before.headers.etag },
  });
  assert.equal(after.status, 200);
  assert.deepEqual(after.json.data.facts, []);
  assert.notEqual(after.headers.etag, before.headers.etag);
});

test('source and pagination query errors remain bounded public input errors', async (t) => {
  const f = await fixture(t);
  await register(f);
  for (const path of [
    '/v1/source',
    '/v1/source?source_id=missing',
    '/v1/source?revision=1',
    '/v1/questions?entity=product:A1&limit=0',
    '/v1/questions?entity=product:A1&limit=101',
    '/v1/questions?entity=product:A1&limit=1.5',
    '/v1/questions?entity=product:A1&offset=NaN',
    '/v1/questions?entity=product:A1&offset=-1',
  ]) {
    const response = await f.request(path, { role: 'viewer' });
    assert.equal(response.status, 400, path);
    assert.equal(response.json.error.code, 'INVALID_INPUT');
  }
  const response = await f.request('/v1/questions?entity=product:A1&limit=1&offset=1', {
    role: 'viewer',
  });
  assert.equal(response.status, 200);
  assert.equal(response.json.data.questions.length, 1);
  assert.equal(response.json.data.offset, 1);
});

test('allowed long actor identities retain actor-scoped enqueue idempotency', async (t) => {
  const f = await fixture(t, {
    tokens: tokens.map((row) => ({ ...row, actorId: row.role.padEnd(200, 'x') })),
  });
  const body = { kind: 'sync', args: {}, request_id: 'r'.repeat(150) };
  const first = await f.request('/v1/jobs', { method: 'POST', role: 'operator', body });
  const repeated = await f.request('/v1/jobs', { method: 'POST', role: 'operator', body });
  const otherActor = await f.request('/v1/jobs', { method: 'POST', role: 'reviewer', body });
  assert.equal(first.status, 200, first.text);
  assert.equal(repeated.json.data.id, first.json.data.id);
  assert.notEqual(otherActor.json.data.id, first.json.data.id);
  assert.ok(first.json.data.idempotency_key.length <= 200);
});

test('OpenAPI discovery declares actual roles, query parameters and concrete consumer/request schemas', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/openapi.json')).status, 401);
  const response = await f.request('/v1/openapi.json', { role: 'viewer' });
  assert.equal(response.status, 200);
  const spec = response.json.data;
  assert.equal(spec.openapi, '3.1.0');
  assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
  assert.deepEqual(spec.paths['/healthz'].get.security, []);
  for (const path of ['/v1/overview', '/v1/audit', '/v1/jobs/events', '/v1/openapi.json']) {
    assert.ok(spec.paths[path].get);
  }
  assert.equal(spec.paths['/v1/audit'].get['x-required-role'], 'reviewer');
  assert.equal(spec.paths['/v1/review'].post['x-required-role'], 'reviewer');
  assert.equal(spec.paths['/v1/uploads'].post['x-required-role'], 'operator');
  assert.deepEqual(
    spec.paths['/v1/source'].get.parameters
      .filter((item) => item.required)
      .map((item) => item.name),
    ['source_id', 'revision'],
  );
  assert.equal(spec.paths['/v1/schedules'].delete.parameters[0].name, 'id');
  assert.ok(
    spec.paths['/v1/knowledge/export'].get.parameters.some((item) => item.name === 'If-None-Match'),
  );
  assert.ok(spec.paths['/v1/knowledge/export'].get.responses['304'].headers.ETag);
  const schemas = spec.components.schemas;
  for (const [name, fields] of Object.entries({
    Upload: ['filename', 'media_type', 'base64', 'request_id'],
    EnqueueJob: ['kind', 'request_id'],
    PutSchedule: ['id', 'kind', 'intervalMs'],
    AnswerQuestion: ['entity', 'question_id', 'answer', 'request_id'],
    ReviewFact: ['entity', 'fact_id', 'action'],
  }))
    for (const field of fields)
      assert.ok(schemas[name].required.includes(field), `${name}.${field}`);
  assert.equal(
    schemas.ConsumerKnowledge.properties.facts.items.$ref,
    '#/components/schemas/ConfirmedFact',
  );
  assert.equal(schemas.ConfirmedFact.additionalProperties, false);
  assert.ok(schemas.Evidence.required.includes('sha256'));
  assert.ok(schemas.Evidence.required.includes('locator'));
  function checkReferences(value) {
    if (!value || typeof value !== 'object') return;
    if (value.$ref)
      assert.ok(
        value.$ref
          .split('/')
          .slice(1)
          .reduce((node, key) => node?.[key], spec),
        value.$ref,
      );
    for (const entry of Object.values(value)) checkReferences(entry);
  }
  checkReferences(spec);
});
