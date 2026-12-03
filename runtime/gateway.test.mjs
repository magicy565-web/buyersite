import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from './gateway.mjs';

const origin = 'https://buyersite.example';
const config = { siteSlug: 'material-notes', enquiriesEnabled: true, allowedPaths: ['/', '/enquiry', '/search', '/materials/wool'] };
const ownerToken = 'test-only-owner-token-012345678901234567890';
const body = {
  material: 'Wool fabric', quantity: '20 metres', application: 'Curtains; confirm technical sheet',
  delivery: 'Lisbon, Portugal; December 2026', email: 'buyer@example.test', name: 'Test buyer',
  company: 'Example buyer', page_path: '/enquiry', consent: true, consent_version: 'buyer-enquiry-v1',
};

function d1(sqlite) {
  return {
    prepare(sql) {
      let values = [];
      const stmt = {
        bind(...args) { values = args; return stmt; },
        async first() { return sqlite.prepare(sql).get(...values) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { const result = sqlite.prepare(sql).run(...values); return { meta: { changes: Number(result.changes) } }; },
      };
      return stmt;
    },
  };
}

async function database(t) {
  const directory = await mkdtemp(join(tmpdir(), 'buyersite-gateway-'));
  const file = join(directory, 'buyersite.sqlite');
  let sqlite = new DatabaseSync(file);
  sqlite.exec(await readFile(new URL('../drizzle/0000_buyer_enquiries.sql', import.meta.url), 'utf8'));
  sqlite.exec(await readFile(new URL('../drizzle/0002_enquiry_context.sql', import.meta.url), 'utf8'));
  t.after(async () => { sqlite.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    get sqlite() { return sqlite; },
    get binding() { return d1(sqlite); },
    reopen() { sqlite.close(); sqlite = new DatabaseSync(file); },
  };
}

function request(path, data, { key = crypto.randomUUID(), headers = {}, method = 'POST' } = {}) {
  return new Request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin, 'Idempotency-Key': key, 'CF-Connecting-IP': '203.0.113.10', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

test('real SQLite persistence survives reopening and receipt retries do not duplicate enquiries', async (t) => {
  const db = await database(t);
  const gateway = createGateway(config);
  const key = crypto.randomUUID();
  const sent = await gateway.fetch(request('/api/buyer/enquiries', body, { key }), { DB: db.binding });
  assert.equal(sent.status, 201);
  const first = await sent.json();
  assert.equal(first.destination, 'buyersite-editorial-inbox');
  assert.equal(first.supplier_sent, false);
  assert.equal(first.replay, false);
  assert.equal('email' in first, false);
  db.reopen();
  const retry = await gateway.fetch(request('/api/buyer/enquiries', body, { key }), { DB: db.binding });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).receipt_id, first.receipt_id);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS total FROM buyer_enquiries').get().total, 1);
  const conflict = await gateway.fetch(request('/api/buyer/enquiries', { ...body, quantity: '30 metres' }, { key }), { DB: db.binding });
  assert.equal(conflict.status, 409);
});

test('validation rejects cross-origin, absent consent, wrong edition, oversize and unsupported source pages before storing', async (t) => {
  const db = await database(t);
  const gateway = createGateway(config);
  const variants = [
    [request('/api/buyer/enquiries', body, { headers: { Origin: 'https://other.example' } }), 403],
    [request('/api/buyer/enquiries', { ...body, consent: false }), 400],
    [request('/api/buyer/enquiries', { ...body, site_slug: 'different' }), 400],
    [request('/api/buyer/enquiries', { ...body, email: 'invalid' }), 400],
    [request('/api/buyer/enquiries', { ...body, application: 'x'.repeat(20_000) }), 413],
    [request('/api/buyer/enquiries', { ...body, page_path: '//other.example/private' }), 400],
    [request('/api/buyer/enquiries', { ...body, page_path: '/not-in-edition' }), 400],
    [request('/api/buyer/enquiries', { ...body, website: 'spam.example' }), 400],
  ];
  for (const [req, expected] of variants) assert.equal((await gateway.fetch(req, { DB: db.binding })).status, expected);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS total FROM buyer_enquiries').get().total, 0);
});

test('D1-compatible atomic rate limits survive process restarts and do not store raw addresses', async (t) => {
  const db = await database(t);
  const gateway = createGateway(config);
  for (let i = 0; i < 5; i++) assert.equal((await gateway.fetch(request('/api/buyer/enquiries', body), { DB: db.binding })).status, 201);
  db.reopen();
  const limited = await gateway.fetch(request('/api/buyer/enquiries', body), { DB: db.binding });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.ok(Number(limited.headers.get('Retry-After')) <= 3_600);
  const rows = db.sqlite.prepare('SELECT * FROM buyer_rate_limits').all();
  assert.equal(rows.length, 1);
  assert.match(rows[0].bucket, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(rows).includes('203.0.113.10'), false);
});

test('only authenticated owner can read or qualify enquiries and storage stays tenant-bound', async (t) => {
  const db = await database(t);
  const gateway = createGateway(config);
  const environment = { DB: db.binding, BUYERSITE_ADMIN_TOKEN: ownerToken };
  const stored = await gateway.fetch(request('/api/buyer/enquiries', body), environment);
  const receipt = await stored.json();
  assert.equal((await gateway.fetch(new Request(origin + '/api/buyer/admin/enquiries'), environment)).status, 401);
  const owner = { Authorization: 'Bearer ' + ownerToken };
  const listed = await gateway.fetch(new Request(origin + '/api/buyer/admin/enquiries', { headers: owner }), environment);
  assert.equal(listed.status, 200);
  const entries = await listed.json();
  assert.equal(entries.items.length, 1);
  assert.equal(entries.items[0].email, body.email);
  assert.equal('payload_hash' in entries.items[0], false);
  const changed = await gateway.fetch(request('/api/buyer/admin/enquiries/' + receipt.receipt_id, { status: 'qualified' }, { method: 'PATCH', headers: owner }), environment);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).status, 'qualified');
  const other = createGateway({ ...config, siteSlug: 'other-edition' });
  const crossTenant = await other.fetch(new Request(origin + '/api/buyer/admin/enquiries', { headers: owner }), environment);
  assert.equal((await crossTenant.json()).items.length, 0);
});

test('unconfigured and synthetic editions expose honest capabilities and do not invent AI replies', async (t) => {
  const db = await database(t);
  const gateway = createGateway({ ...config, enquiriesEnabled: false });
  const caps = await gateway.fetch(new Request(origin + '/api/buyer/config'), { DB: db.binding });
  assert.deepEqual(await caps.json(), { site_slug: config.siteSlug, enquiries: false, assistant: false, assistant_mode: 'source-guide', source_guide: false, consent_version: 'buyer-enquiry-v1' });
  assert.equal((await gateway.fetch(request('/api/buyer/enquiries', body), { DB: db.binding })).status, 503);
  const response = await gateway.fetch(request('/api/buyer/assistant', { message: 'What is the price?', page_path: '/' }), {
    DB: db.binding, BUYERSITE_SOURCING_URL: 'https://sourcing.example', BUYERSITE_SOURCING_TOKEN: 'test-only-sourcing-token-123456',
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'SOURCING_NOT_CONFIGURED');
});

test('owner cursor retains enquiries received in the same millisecond', async (t) => {
  const db = await database(t);
  const gateway = createGateway(config);
  const environment = { DB: db.binding, BUYERSITE_ADMIN_TOKEN: ownerToken };
  for (let i = 0; i < 3; i++) {
    assert.equal((await gateway.fetch(request('/api/buyer/enquiries', { ...body, quantity: `${i + 1} metres` }), environment)).status, 201);
  }
  db.sqlite.prepare('UPDATE buyer_enquiries SET created_at = ?').run('2026-11-18T12:00:00.000Z');
  const headers = { Authorization: 'Bearer ' + ownerToken };
  const first = await (await gateway.fetch(new Request(origin + '/api/buyer/admin/enquiries?limit=2', { headers }), environment)).json();
  assert.equal(first.items.length, 2);
  assert.ok(first.next_cursor);
  const second = await (await gateway.fetch(new Request(origin + '/api/buyer/admin/enquiries?limit=2&cursor=' + encodeURIComponent(first.next_cursor), { headers }), environment)).json();
  assert.equal(second.items.length, 1);
  assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 3);
  assert.equal(second.next_cursor, null);
});

test('mock upstream contract: server binds the provider session to this site and never forwards client product assertions', async (t) => {
  const db = await database(t);
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url: String(url), options });
    return Response.json(String(url).endsWith('/sessions') ? { session_id: 'provider-session-1234' } : { answer: 'Confirm the specification with the supplier.' });
  };
  const gateway = createGateway(config, { fetchFn });
  const environment = { DB: db.binding, BUYERSITE_SOURCING_URL: 'https://sourcing.example/gateway', BUYERSITE_SOURCING_TOKEN: 'test-provider-token-123456' };
  const answer = await gateway.fetch(request('/api/buyer/assistant', { message: 'Which width?', page_path: '/materials/wool', product_context: { price: 1 } }), environment);
  assert.equal(answer.status, 200);
  const first = await answer.json();
  assert.notEqual(first.session_id, 'provider-session-1234');
  assert.equal(first.mode, 'connected');
  assert.equal(calls[0].url, 'https://sourcing.example/gateway/v1/public-sites/material-notes/sessions');
  assert.equal(calls[1].options.headers['X-Visitor-Session'], 'provider-session-1234');
  assert.equal(JSON.parse(calls[1].options.body).product_context, null);
  assert.equal(calls[1].options.redirect, 'error');
  const second = await gateway.fetch(request('/api/buyer/assistant', { message: 'What else?', page_path: '/' }, { headers: { 'X-Buyer-Session': first.session_id } }), environment);
  assert.equal(second.status, 200);
  assert.equal(calls.length, 3);
  const other = createGateway({ ...config, siteSlug: 'other-edition' }, { fetchFn });
  const invalid = await other.fetch(request('/api/buyer/assistant', { message: 'Continue', page_path: '/' }, { headers: { 'X-Buyer-Session': first.session_id } }), environment);
  assert.equal(invalid.status, 401);
  assert.equal(calls.length, 3);
});

const brief = {
  page_path: '/materials/wool/', title: 'Wool: buyer review', summary: 'Published supplier specification.',
  product_name: 'Wool fabric', product_id: 'wool-01', supplier_id: 'mill-01', source_url: 'https://mill.example/spec',
  evidence_ids: ['wool-composition'],
  unconfirmed: [{ id: 'price', label: 'Current price', detail: 'Request a written offer.' }],
  questions: [{ id: 'sample', label: 'Request a sample', prompt: 'Please confirm sample availability and charges.' }],
};
const contextual = {
  ...body, context_page_path: brief.page_path, question_ids: ['sample'], landing_page_path: '/materials/wool/',
  attribution: { source: 'newsletter', medium: 'email', campaign: 'wool-launch' }, attribution_opt_out: false,
};
const contextConfig = { ...config, buyerBriefs: [brief], knowledgeRevision: 'test-catalog-revision' };

test('context is server-resolved and durable; idempotent retries retain the original catalog snapshot', async (t) => {
  const db = await database(t);
  const key = crypto.randomUUID();
  const gateway = createGateway(contextConfig);
  const saved = await gateway.fetch(request('/api/buyer/enquiries', contextual, { key }), { DB: db.binding });
  assert.equal(saved.status, 201);
  const first = await saved.json();
  const row = db.sqlite.prepare('SELECT * FROM buyer_enquiries').get();
  const context = JSON.parse(row.context_json);
  assert.equal(row.originating_page_path, '/materials/wool');
  assert.equal(row.landing_page_path, '/materials/wool');
  assert.equal(row.page_path, '/enquiry');
  assert.equal(row.attribution_method, 'reported-session');
  assert.equal(context.product_id, 'wool-01');
  assert.equal(context.supplier_id, 'mill-01');
  assert.equal(context.source_url, brief.source_url);
  assert.equal(context.knowledge_revision, contextConfig.knowledgeRevision);
  assert.deepEqual(context.evidence_ids, ['wool-composition']);
  assert.deepEqual(context.questions, brief.questions);
  const updated = createGateway({ ...contextConfig, buyerBriefs: [{ ...brief, title: 'Updated headline', source_url: 'https://mill.example/new-spec' }] });
  db.reopen();
  const retry = await updated.fetch(request('/api/buyer/enquiries', contextual, { key }), { DB: db.binding });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).receipt_id, first.receipt_id);
  assert.equal(JSON.parse(db.sqlite.prepare('SELECT context_json FROM buyer_enquiries').get().context_json).source_url, brief.source_url);
  assert.equal((await updated.fetch(request('/api/buyer/enquiries', { ...contextual, context_page_path: null, question_ids: [] }, { key }), { DB: db.binding })).status, 409);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS total FROM buyer_enquiries').get().total, 1);
});

test('tampered article, identifiers, questions and invalid campaign values never create an enquiry', async (t) => {
  const db = await database(t);
  const gateway = createGateway(contextConfig);
  const invalid = [
    { context_page_path: 'https://evil.example/offer' }, { context_page_path: '/materials/unpublished' },
    { context_page_path: { path: brief.page_path } }, { context_page_path: '/enquiry' },
    { context_page_path: brief.page_path + '?subject=guaranteed' }, { question_ids: ['price-is-confirmed'] },
    { question_ids: ['sample', 'sample'] }, { question_ids: 'sample' }, { context_page_path: null },
    ...['product_id', 'supplier_id', 'source_url', 'evidence_ids', 'context_json', 'product_name'].map((key) => ({ [key]: 'untrusted' })),
    { landing_page_path: '/not-published' }, { landing_page_path: '//evil.example' },
    { attribution_opt_out: 'false' }, { attribution: 'newsletter' }, { attribution: [] },
    { attribution: { source: 'buyer@example.test' } }, { attribution: { campaign: 'https://other.example/page' } },
    { attribution: { campaign: 'Please call buyer' } }, { attribution: { campaign: 'buyer1234567890' } },
    { attribution: { campaign: 'a'.repeat(65) } }, { attribution: { source: 'a'.repeat(33) } },
    { attribution: { source: 17 } }, { attribution: { email: 'buyer@example.test' } },
  ];
  for (const change of invalid) {
    const response = await gateway.fetch(request('/api/buyer/enquiries', { ...contextual, ...change }), { DB: db.binding });
    assert.equal(response.status, 400, JSON.stringify(change));
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) AS total FROM buyer_enquiries').get().total, 0);
});

test('DNT, GPC and explicit removal withhold visit attribution while preserving deliberately selected article context', async (t) => {
  const db = await database(t);
  const gateway = createGateway(contextConfig);
  for (const [headers, change] of [[{ DNT: '1' }, {}], [{ 'Sec-GPC': '1' }, {}], [{}, { attribution_opt_out: true }]]) {
    const response = await gateway.fetch(request('/api/buyer/enquiries', { ...contextual, ...change }, { headers }), { DB: db.binding });
    assert.equal(response.status, 201);
  }
  for (const row of db.sqlite.prepare('SELECT * FROM buyer_enquiries').all()) {
    assert.equal(row.landing_page_path, null);
    assert.equal(row.attribution_json, '{}');
    assert.equal(row.attribution_method, 'withheld');
    assert.equal(row.originating_page_path, '/materials/wool');
  }
});

test('legacy persisted receipt hashes remain replayable after the additive migration', async (t) => {
  const db = await database(t);
  const key = crypto.randomUUID();
  const hash = async (value) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('hex');
  const legacyData = { email: body.email, name: body.name, company: body.company, material: body.material,
    quantity: body.quantity, application: body.application, delivery: body.delivery, page_path: '/enquiry', attribution: {}, consent_version: body.consent_version };
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.sqlite.prepare(`INSERT INTO buyer_enquiries
    (id, site_slug, idempotency_key_hash, payload_hash, created_at, updated_at, status, email, name, company,
     material, quantity, application, delivery, page_path, attribution_json, consent_version, consent_at)
    VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`)
    .run(id, config.siteSlug, await hash(key), await hash(JSON.stringify(legacyData)), now, now, body.email, body.name, body.company,
      body.material, body.quantity, body.application, body.delivery, '/enquiry', body.consent_version, now);
  const response = await createGateway(contextConfig).fetch(request('/api/buyer/enquiries', body, { key }), { DB: db.binding });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).receipt_id, id);
  const row = db.sqlite.prepare('SELECT context_json, originating_page_path, landing_page_path FROM buyer_enquiries').get();
  assert.deepEqual({ ...row }, { context_json: null, originating_page_path: null, landing_page_path: null });
});

test('mock connected provider receives published context and evidence only, with browser product assertions ignored', async (t) => {
  const db = await database(t);
  const calls = [];
  const sourceRecord = { id: 'wool-composition', page_path: '/materials/wool/', claim: 'Composition', value: '100% wool', source_url: brief.source_url, status: 'source-verified', captured_at: '2026-11-18' };
  const gateway = createGateway({ ...contextConfig, sourceRecords: [sourceRecord, { ...sourceRecord, id: 'different' }] }, {
    fetchFn: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return Response.json(calls.length === 1 ? { session_id: 'mock-provider-session' } : { answer: 'Read the cited specification.' });
    },
  });
  const response = await gateway.fetch(request('/api/buyer/assistant', {
    message: 'What should I confirm?', page_path: brief.page_path, product_context: { product_id: 'forged', price: 1, source_url: 'https://evil.example' },
  }), { DB: db.binding, BUYERSITE_SOURCING_URL: 'https://sourcing.example', BUYERSITE_SOURCING_TOKEN: 'test-provider-token-123456' });
  assert.equal(response.status, 200);
  assert.equal(calls[1].product_context.product_id, brief.product_id);
  assert.equal(calls[1].product_context.knowledge_revision, contextConfig.knowledgeRevision);
  assert.equal(calls[1].product_context.evidence.length, 1);
  assert.equal(calls[1].product_context.evidence[0].value, sourceRecord.value);
  assert.equal('price' in calls[1].product_context, false);
});

test('catalog question reordering does not change the canonical request digest or the saved context snapshot', async (t) => {
  const db = await database(t);
  const second = { id: 'offer', label: 'Written offer', prompt: 'Please provide the current terms.' };
  const questions = [...brief.questions, second];
  const original = createGateway({ ...contextConfig, buyerBriefs: [{ ...brief, questions }] });
  const reordered = createGateway({ ...contextConfig, buyerBriefs: [{ ...brief, questions: [...questions].reverse() }] });
  const key = crypto.randomUUID();
  const payload = { ...contextual, question_ids: ['sample', 'offer'] };
  const saved = await original.fetch(request('/api/buyer/enquiries', payload, { key }), { DB: db.binding });
  assert.equal(saved.status, 201);
  const id = (await saved.json()).receipt_id;
  const retry = await reordered.fetch(request('/api/buyer/enquiries', { ...payload, question_ids: ['offer', 'sample'] }, { key }), { DB: db.binding });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).receipt_id, id);
  assert.deepEqual(JSON.parse(db.sqlite.prepare('SELECT context_json FROM buyer_enquiries').get().context_json).questions, questions);
});

const draftId = '11111111-1111-4111-8111-111111111111';
const caseId = '22222222-2222-4222-8222-222222222222';
const agentDraft = {
  id: draftId, revision: 1, status: 'open', expires_at: '2026-11-29T12:00:00Z', case_id: null, page_path: '/materials/wool',
  product: { name: 'Wool fabric', title: 'Wool fabric' }, open_questions: [{ id: 'samples', label: 'Sample availability' }],
  fields: { quantity: 200, unit: 'm', destination: 'Shanghai', application: 'hotel', sample_request: true },
  buyer_id: 'site:material-notes:leak',
};
const agentCase = {
  id: caseId, status: 'quote_received', created_at: '2026-11-29T10:00:00Z', outreach: 'manual',
  product: agentDraft.product, fields: agentDraft.fields, quote_link: 'https://quotes.example/q/secret',
  requests: [{ id: '33333333-3333-4333-8333-333333333333', supplier_name: 'Synthetic Mill A', status: 'received', deadline: '2026-12-02T10:00:00Z', contact: 'leak@example.test' }],
  quotes: [{ id: '44444444-4444-4444-8444-444444444444', supplier_name: 'Synthetic Mill A', currency: 'USD', unit_price: '18.50', moq: 100, lead_time_days: 25,
    trade_term: 'FOB', valid_until: '2099-01-01T00:00:00Z', is_expired: false, payment_terms: null, notes: null, submitted_at: '2026-11-29T11:00:00Z' }],
};
const agentEnv = (db) => ({ DB: db.binding, BUYERSITE_SOURCING_URL: 'https://sourcing.example', BUYERSITE_SOURCING_TOKEN: 'test-provider-token-123456' });

function agentUpstream(overrides = {}) {
  const calls = [];
  const fetchFn = async (url, options) => {
    const path = new URL(String(url)).pathname.replace('/v1/public-sites/material-notes', '');
    calls.push({ path, method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : undefined });
    const override = overrides[`${options.method} ${path}`] ?? overrides[path];
    if (override) return override(options);
    if (path === '/sessions') return Response.json({ session_id: 'provider-session-1234' });
    if (path === '/chat') return Response.json({ answer: 'I have drafted the request.', draft: agentDraft, capabilities: { model: false, drafts: true, cases: true } });
    if (path === '/state') return Response.json({ messages: [{ id: 1, role: 'user', kind: 'text', text: 'hi', draft_id: null, case_id: null }], drafts: { [draftId]: agentDraft }, cases: { [caseId]: agentCase } });
    if (path === `/drafts/${draftId}` && options.method === 'PATCH') return Response.json({ draft: { ...agentDraft, revision: 2 } });
    if (path === `/drafts/${draftId}/confirm`) return Response.json({ case: agentCase, draft: { ...agentDraft, status: 'confirmed', case_id: caseId }, replay: false });
    if (path === `/cases/${caseId}`) return Response.json({ case: agentCase });
    return Response.json({ error: { code: 'NOPE' } }, { status: 404 });
  };
  return { calls, fetchFn };
}

async function startAgentSession(gateway, env) {
  const reply = await gateway.fetch(request('/api/buyer/assistant', { message: '200 m to Shanghai', page_path: '/materials/wool' }), env);
  return reply.json();
}

const withSession = (session, extra = {}) => ({ 'X-Buyer-Session': session, ...extra });
const getRequest = (path, session) => new Request(origin + path, { headers: withSession(session) });

test('agent: chat returns a rebuilt draft and drops identifiers the browser must never see', async (t) => {
  const db = await database(t);
  const { fetchFn } = agentUpstream();
  const gateway = createGateway(config, { fetchFn });
  const reply = await startAgentSession(gateway, agentEnv(db));
  assert.equal(reply.draft.id, draftId);
  assert.deepEqual(reply.draft.fields, { quantity: 200, unit: 'm', destination: 'Shanghai', application: 'hotel', sample_request: true });
  assert.equal('buyer_id' in reply.draft, false);
  assert.deepEqual(reply.capabilities, { model: false, drafts: true, cases: true });
});

test('agent: a malformed draft from the upstream is refused instead of rendered', async (t) => {
  const db = await database(t);
  const { fetchFn } = agentUpstream({ '/chat': () => Response.json({ answer: 'ok', draft: { ...agentDraft, fields: { ...agentDraft.fields, quantity: -5 } } }) });
  const response = await createGateway(config, { fetchFn }).fetch(request('/api/buyer/assistant', { message: 'x', page_path: '/' }), agentEnv(db));
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'INVALID_SOURCING_RESPONSE');
});

test('agent: accepts PostgreSQL case states and preserves email outreach mode', async (t) => {
  const db = await database(t);
  for (const status of ['under_review', 'sent', 'declined', 'closed']) {
    const backendCase = { ...agentCase, status, outreach: 'email', requests: [], quotes: [] };
    const { fetchFn } = agentUpstream({ [`GET /cases/${caseId}`]: () => Response.json({ case: backendCase }) });
    const gateway = createGateway(config, { fetchFn });
    const env = agentEnv(db);
    const { session_id: session } = await startAgentSession(gateway, env);
    const response = await gateway.fetch(getRequest(`/api/buyer/agent/cases/${caseId}`, session), env);
    assert.equal(response.status, 200);
    const result = (await response.json()).case;
    assert.equal(result.status, status);
    assert.equal(result.outreach, 'email');
  }
});

test('agent: confirmation forwards only the revision and idempotency key, once per call, and replays as 200', async (t) => {
  const db = await database(t);
  let replay = false;
  const { calls, fetchFn } = agentUpstream({ [`POST /drafts/${draftId}/confirm`]: () => Response.json({ case: agentCase, draft: { ...agentDraft, status: 'confirmed', case_id: caseId }, replay }) });
  const gateway = createGateway(config, { fetchFn });
  const env = agentEnv(db);
  const { session_id: session } = await startAgentSession(gateway, env);
  const key = crypto.randomUUID();
  const first = await gateway.fetch(request(`/api/buyer/agent/drafts/${draftId}/confirm`, { revision: 1 }, { key, headers: withSession(session) }), env);
  assert.equal(first.status, 201);
  const confirmed = await first.json();
  assert.equal(confirmed.case.status, 'quote_received');
  assert.equal(JSON.stringify(confirmed).includes('secret'), false);
  assert.equal(JSON.stringify(confirmed).includes('leak@example.test'), false);
  const forwarded = calls.at(-1);
  assert.deepEqual(forwarded.body, { revision: 1 });
  assert.equal(forwarded.headers['Idempotency-Key'], key);
  assert.equal(forwarded.headers['X-Visitor-Session'], 'provider-session-1234');
  replay = true;
  const again = await gateway.fetch(request(`/api/buyer/agent/drafts/${draftId}/confirm`, { revision: 1 }, { key, headers: withSession(session) }), env);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).replay, true);
});

test('agent: confirmation and edits reject bad keys, cross-origin calls, unknown fields and missing sessions before the upstream is called', async (t) => {
  const db = await database(t);
  const { calls, fetchFn } = agentUpstream();
  const gateway = createGateway(config, { fetchFn });
  const env = agentEnv(db);
  const { session_id: session } = await startAgentSession(gateway, env);
  const before = calls.length;
  const confirmPath = `/api/buyer/agent/drafts/${draftId}/confirm`;
  assert.equal((await gateway.fetch(request(confirmPath, { revision: 1 }, { key: 'not-a-uuid', headers: withSession(session) }), env)).status, 400);
  assert.equal((await gateway.fetch(request(confirmPath, { revision: 1 }, { headers: withSession(session, { Origin: 'https://other.example' }) }), env)).status, 403);
  assert.equal((await gateway.fetch(request(confirmPath, { revision: 1, buyer_id: 'someone-else' }, { headers: withSession(session) }), env)).status, 400);
  assert.equal((await gateway.fetch(request(confirmPath, { revision: 1 }), env)).status, 401);
  assert.equal((await gateway.fetch(request(confirmPath, { revision: 1 }, { headers: withSession(crypto.randomUUID()) }), env)).status, 401);
  const editPath = `/api/buyer/agent/drafts/${draftId}`;
  assert.equal((await gateway.fetch(request(editPath, { revision: 1, fields: { product_id: 'other' } }, { method: 'PATCH', headers: withSession(session) }), env)).status, 400);
  assert.equal((await gateway.fetch(request(editPath, { revision: 1, fields: { quantity: 0 } }, { method: 'PATCH', headers: withSession(session) }), env)).status, 400);
  assert.equal(calls.length, before);
});

test('agent: edits forward whitelisted fields and refusals use our wording, not the upstream message', async (t) => {
  const db = await database(t);
  const { calls, fetchFn } = agentUpstream();
  const gateway = createGateway(config, { fetchFn });
  const env = agentEnv(db);
  const { session_id: session } = await startAgentSession(gateway, env);
  const edited = await gateway.fetch(request(`/api/buyer/agent/drafts/${draftId}`, { revision: 1, fields: { quantity: 250, destination: 'Hangzhou' } }, { method: 'PATCH', headers: withSession(session) }), env);
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).draft.revision, 2);
  assert.deepEqual(calls.at(-1).body, { revision: 1, fields: { quantity: 250, destination: 'Hangzhou' } });
  const refusing = agentUpstream({ [`POST /drafts/${draftId}/confirm`]: () => Response.json({ error: { code: 'DRAFT_SUPERSEDED', message: 'internal: row 12 buyer site:x' } }, { status: 409 }) });
  const other = createGateway(config, { fetchFn: refusing.fetchFn });
  const { session_id: second } = await startAgentSession(other, env);
  const refused = await other.fetch(request(`/api/buyer/agent/drafts/${draftId}/confirm`, { revision: 1 }, { headers: withSession(second) }), env);
  assert.equal(refused.status, 409);
  const error = (await refused.json()).error;
  assert.equal(error.code, 'DRAFT_SUPERSEDED');
  assert.equal(error.message.includes('internal'), false);
});

test('agent: state and case reads are session bound, rebuilt and report an expired upstream session', async (t) => {
  const db = await database(t);
  const { fetchFn } = agentUpstream();
  const gateway = createGateway(config, { fetchFn });
  const env = agentEnv(db);
  const { session_id: session } = await startAgentSession(gateway, env);
  const state = await (await gateway.fetch(getRequest('/api/buyer/agent/state', session), env)).json();
  assert.equal(state.messages[0].text, 'hi');
  assert.equal(state.cases[caseId].quotes[0].unit_price, '18.50');
  assert.equal(JSON.stringify(state).includes('secret'), false);
  const single = await gateway.fetch(getRequest(`/api/buyer/agent/cases/${caseId}`, session), env);
  assert.equal((await single.json()).case.requests[0].supplier_name, 'Synthetic Mill A');
  assert.equal((await gateway.fetch(new Request(origin + '/api/buyer/agent/state'), env)).status, 401);
  assert.equal((await gateway.fetch(getRequest('/api/buyer/agent/cases/not-an-id', session), env)).status, 404);
  const expiring = createGateway(config, { fetchFn: agentUpstream({ '/state': () => Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 }) }).fetchFn });
  const { session_id: third } = await startAgentSession(expiring, env);
  assert.equal((await expiring.fetch(getRequest('/api/buyer/agent/state', third), env)).status, 401);
});

test('agent: a plain-HTTP upstream is accepted only for loopback with the local preview opt-in', async (t) => {
  const db = await database(t);
  const { fetchFn } = agentUpstream();
  const gateway = createGateway(config, { fetchFn });
  const local = { DB: db.binding, BUYERSITE_SOURCING_URL: 'http://127.0.0.1:8100', BUYERSITE_SOURCING_TOKEN: 'test-provider-token-123456' };
  assert.equal((await gateway.fetch(request('/api/buyer/assistant', { message: 'x', page_path: '/' }), local)).status, 503);
  assert.equal((await gateway.fetch(request('/api/buyer/assistant', { message: 'x', page_path: '/' }), { ...local, BUYERSITE_ALLOW_LOCAL_SOURCING: '1' })).status, 200);
  const remote = { ...local, BUYERSITE_SOURCING_URL: 'http://sourcing.example', BUYERSITE_ALLOW_LOCAL_SOURCING: '1' };
  assert.equal((await gateway.fetch(request('/api/buyer/assistant', { message: 'x', page_path: '/' }), remote)).status, 503);
});
