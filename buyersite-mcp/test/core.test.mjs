import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicConfig, projectKnowledge, createPublicTools } from '../public-core.mjs';
import { operatorConfig, validateManifest, createOperatorTools } from '../operator-core.mjs';
import { fetchJson } from '../http.mjs';

const origin = 'https://buyersite.example';
const config = publicConfig({ BUYERSITE_ORIGIN: origin, BUYERSITE_EDITION_ID: 'sample' });
const page = '/materials/wool/';
const knowledge = () => ({
  schema_version: 'buyer-knowledge-v1', edition_id: 'sample', revision: 'a'.repeat(64),
  scope: 'Supplier statements are not independent verification.',
  publication: { name: 'Synthetic notes', visibility: 'public', url: origin + '/' },
  private_secret: 'do not return this',
  evidence: [{ evidence_id: 'composition', claim: 'Wool composition', value: '100% wool',
    source_url: 'https://supplier.example/fabric', status: 'supplier-stated', captured_at: '2026-11-18T00:00:00Z',
    valid_until: null, verification: 'not-independently-verified', private_note: 'do not return this' }],
  briefs: [{ page_path: page, url: origin + page, title: 'Wool specification', summary: 'Confirm current conditions.',
    product_name: 'Wool fabric', evidence_ids: ['composition'],
    questions: [{ id: 'moq', label: 'Confirm MOQ', prompt: 'What is the current MOQ?' }],
    unconfirmed: [{ id: 'price', label: 'Price', detail: 'Not yet confirmed.' }] }],
});
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json; charset=utf-8' },
});
const expectError = (promise, code) => assert.rejects(promise, (error) => error.code === code);

test('public knowledge projection rejects private or wrong editions and broken references', () => {
  const k = projectKnowledge(knowledge(), config);
  assert.equal(k.briefs[0].page_path, '/materials/wool');
  assert.equal(k.evidence[0].verification, 'not-independently-verified');
  assert.ok(!JSON.stringify(k).includes('do not return this'));
  for (const change of [
    (k) => { k.publication.visibility = 'private-preview'; },
    (k) => { k.edition_id = 'other'; },
    (k) => { k.publication.url = 'https://other.example/'; },
    (k) => { k.briefs[0].url = 'https://other.example/materials/wool/'; },
    (k) => { k.briefs[0].evidence_ids = ['unknown']; },
    (k) => { k.briefs[0].page_path = '/../../private'; },
  ]) {
    const raw = knowledge();
    change(raw);
    assert.throws(() => projectKnowledge(raw, config));
  }
});

test('public tools read only the configured export and preserve uncertainty and citations', async () => {
  const calls = [];
  const tools = createPublicTools(config, async (url, options) => {
    calls.push([url, options]);
    return json(knowledge());
  });
  assert.equal((await tools.get_site_profile()).brief_count, 1);
  assert.equal((await tools.list_buyer_readings()).readings.length, 1);
  const search = await tools.search_public_evidence({ query: 'wool composition', page_path: page });
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].source_url, 'https://supplier.example/fabric');
  assert.equal(search.inference_performed, false);
  assert.deepEqual((await tools.search_public_evidence({ query: 'xyznotfound' })).results, []);
  const brief = await tools.get_buyer_brief({ page_path: page });
  assert.equal(brief.brief.unconfirmed[0].status, 'unconfirmed');
  const draft = await tools.prepare_enquiry_draft({ page_path: page, question_ids: ['moq'], quantity: '10 metres' });
  assert.equal(draft.status, 'UNSENT_DRAFT');
  assert.equal(draft.supplier_sent, false);
  assert.equal(draft.questions[0].id, 'moq');
  assert.equal(draft.requirements.quantity, '10 metres');
  assert.ok(draft.enquiry_url.startsWith(origin + '/enquiry?'));
  assert.equal('receipt_id' in draft, false);
  await expectError(tools.prepare_enquiry_draft({ page_path: page, question_ids: ['wrong'] }), 'UNKNOWN_PUBLIC_QUESTION');
  await expectError(tools.get_buyer_brief({ page_path: '/unknown' }), 'PUBLIC_BRIEF_NOT_FOUND');
  await expectError(tools.get_buyer_brief({ page_path: 'https://other.example/' }), 'INVALID_PAGE_PATH');
  assert.ok(calls.every(([url, options]) => url === origin + '/buyer-data.json' && options.redirect === 'error' && options.method === undefined));
});

test('HTTP adapter rejects oversized, non-JSON, and error bodies', async () => {
  await expectError(fetchJson(origin, {}, async () => json({ x: 'abcd' }), 5), 'UPSTREAM_TOO_LARGE');
  await expectError(fetchJson(origin, {}, async () => new Response('html', { headers: { 'content-type': 'text/html' } })), 'UPSTREAM_NOT_JSON');
  await expectError(fetchJson(origin, {}, async () => json({ secret: 'never return' }, 403)), 'UPSTREAM_HTTP_403');
  await expectError(fetchJson(origin, {}, async () => { throw new Error('private detail'); }), 'UPSTREAM_UNAVAILABLE');
});

const token = 'synthetic_bridge_token_012345678901234567890';
const env = { BUYERSITE_ENTERPRISE_ID: 'ent_a', BUYERSITE_BRIDGE_TOKEN: token };
const id = randomUUID();
const artifactHash = 'b'.repeat(64);
const manifest = () => {
  const bytes = Buffer.from('{"synthetic":true}');
  return { job: { id, enterpriseId: 'ent_a', outputKind: 'site', sourceHash: createHash('sha256').update(bytes).digest('hex') },
    sourceBytesBase64: bytes.toString('base64') };
};
const workerJob = (state = 'READY') => ({ id, enterpriseId: 'ent_a', outputKind: 'site', state,
  createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:01Z', sourceHash: manifest().job.sourceHash,
  revision: 'site_fixture', artifactHash, publication: 'BLOCKED', previewPath: 'https://untrusted.example/', sourceBytesBase64: 'private' });

test('operator configuration fixes the tenant and loopback origin', () => {
  assert.equal(operatorConfig(env).origin, 'http://127.0.0.1:4319');
  for (const url of ['https://127.0.0.1:4319/', 'http://evil.example/', 'http://127.0.0.1:4319/api', 'http://u:p@127.0.0.1:4319/'])
    assert.throws(() => operatorConfig({ ...env, BUYERSITE_WORKER_URL: url }));
  assert.throws(() => operatorConfig({ ...env, BUYERSITE_BRIDGE_TOKEN: 'short' }));
  assert.throws(() => operatorConfig({ ...env, BUYERSITE_TRUSTED_JOB_DIR: 'relative' }));
});

test('operator checks tenant, preview state and artifact-bound review without exposing source bytes', async () => {
  const cfg = operatorConfig(env);
  const calls = [];
  const tools = createOperatorTools(cfg, async (url, options) => {
    calls.push([url, options]);
    if (url.endsWith('/visual-review')) return json({ artifact_sha256: artifactHash, publication: 'BLOCKED', status: 'REVISION_REQUIRED' });
    if (url.endsWith('/site-jobs')) return json([workerJob()]);
    return json(workerJob());
  });
  assert.equal((await tools.list_site_jobs()).jobs.length, 1);
  const job = await tools.get_site_job({ job_id: id });
  assert.equal(job.publication, 'BLOCKED');
  assert.equal(job.previewPath, '/api/magazines/site-jobs/' + id + '/preview/');
  assert.equal('sourceBytesBase64' in job, false);
  assert.equal((await tools.get_site_visual_review({ job_id: id })).review.status, 'REVISION_REQUIRED');
  assert.ok(calls.every(([url, options]) => url.startsWith(cfg.origin + '/site-jobs') &&
    options.headers['x-enterprise-id'] === 'ent_a' && options.headers['x-magazine-bridge'] === token &&
    options.redirect === 'error' && options.method === 'GET'));
  await expectError(tools.get_site_job({ job_id: '../secret' }), 'INVALID_JOB_ID');
  await expectError(createOperatorTools(cfg, async () => json({ ...workerJob(), enterpriseId: 'ent_b' })).get_site_job({ job_id: id }), 'INVALID_WORKER_JOB');
  await expectError(createOperatorTools(cfg, async () => json(workerJob('QUEUED'))).get_site_visual_review({ job_id: id }), 'PREVIEW_NOT_READY');
  await expectError(createOperatorTools(cfg, async (url) => url.endsWith('/visual-review') ?
    json({ artifact_sha256: 'c'.repeat(64), publication: 'BLOCKED' }) : json(workerJob())).get_site_visual_review({ job_id: id }), 'VISUAL_REVIEW_STALE');
});

test('queue requires an explicit confirmation, trusted manifest, matching tenant and exact frozen source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'buyer-site-mcp-'));
  try {
    const cfg = operatorConfig({ ...env, BUYERSITE_TRUSTED_JOB_DIR: dir });
    const file = join(dir, id + '.json');
    await writeFile(file, JSON.stringify(manifest()), { mode: 0o600 });
    let requests = 0;
    const tools = createOperatorTools(cfg, async (url, options) => {
      requests++;
      assert.equal(url, cfg.origin + '/site-jobs');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), manifest());
      return json(workerJob('QUEUED'), 202);
    });
    await expectError(tools.queue_private_site_build({ job_id: id, confirm_private_build: false }), 'PRIVATE_BUILD_CONFIRMATION_REQUIRED');
    assert.equal(requests, 0);
    assert.equal((await tools.queue_private_site_build({ job_id: id, confirm_private_build: true })).state, 'QUEUED');
    const changed = manifest();
    changed.job.sourceHash = '0'.repeat(64);
    await writeFile(file, JSON.stringify(changed));
    await expectError(tools.queue_private_site_build({ job_id: id, confirm_private_build: true }), 'STUDIO_SOURCE_CHANGED');
    const foreign = manifest();
    foreign.job.enterpriseId = 'ent_b';
    assert.throws(() => validateManifest(foreign, id, 'ent_a'), /SITE_JOB_BINDING_REQUIRED/);
    await rm(file);
    await symlink(join(dir, 'other.json'), file);
    await writeFile(join(dir, 'other.json'), JSON.stringify(manifest()));
    await expectError(tools.queue_private_site_build({ job_id: id, confirm_private_build: true }), 'TRUSTED_MANIFEST_UNAVAILABLE');
    assert.equal(requests, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
