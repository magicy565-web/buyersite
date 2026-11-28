import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const string = (value, max = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('INVALID_INPUT');
  return value.trim();
};
const digest = (value) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail('INVALID_DIGEST');
  return value;
};
const catalog = (value) => {
  const pages = value?.pages;
  if (!Number.isInteger(pages) || pages < 1 || pages > 1000) fail('INVALID_PAGE_COUNT');
  return { label: string(value.label), sha256: digest(value.sha256), pages };
};

/** Trusted local operator registry; never confers core fact or publication approval. */
export function openOemRegistry({ databasePath, enterpriseId, actorId }) {
  const tenant = string(enterpriseId), actor = string(actorId);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      SELECT 1 FROM ki_sources LIMIT 1;
      CREATE TABLE IF NOT EXISTS oem_pairs (
        tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
      CREATE TABLE IF NOT EXISTS oem_sku_reviews (
        tenant TEXT NOT NULL, pair_id TEXT NOT NULL, sku TEXT NOT NULL, version INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(tenant,pair_id,sku,version));`);
  } catch (error) { db.close(); throw error; }
  function transaction(write, fn) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function sources(original) {
    return db.prepare(`SELECT id,revision,data FROM ki_sources WHERE tenant=? AND active=1
      AND json_extract(data,'$.source_kind')='upload'
      AND json_extract(data,'$.lifecycle')='current'
      AND json_extract(data,'$.is_current_version')=1
      AND coalesce(json_extract(data,'$.review_state'),'')!='rejected'
      AND json_extract(data,'$.document_origin.sha256')=?`).all(tenant, original.sha256)
      .map((row) => ({ id: row.id, revision: row.revision, origin: JSON.parse(row.data).document_origin }))
      .filter((row) => row.origin.pages === original.pages && Number.isInteger(row.origin.start_page) &&
        Number.isInteger(row.origin.end_page) && row.origin.start_page >= 1 &&
        row.origin.end_page <= original.pages && row.origin.start_page <= row.origin.end_page);
  }
  function coverage(original) {
    const rows = sources(original), pages = new Set();
    for (const { origin } of rows) for (let p = origin.start_page; p <= origin.end_page; p++) pages.add(p);
    return { pages: original.pages, active_pages: pages.size, active_parts: rows.length, complete: pages.size === original.pages };
  }
  function pair(id) {
    const row = db.prepare('SELECT data FROM oem_pairs WHERE tenant=? AND id=?').get(tenant, string(id));
    if (!row) fail('PAIR_NOT_FOUND');
    return JSON.parse(row.data);
  }
  function register(input) {
    const factory = catalog(input.factory), customer = catalog(input.customer);
    if (factory.sha256 === customer.sha256) fail('CATALOGS_MUST_DIFFER');
    const basis = string(input.basis, 2000);
    const id = hash([factory.sha256, customer.sha256]);
    return transaction(true, () => {
      const old = db.prepare('SELECT data FROM oem_pairs WHERE tenant=? AND id=?').get(tenant, id);
      const proposed = { factory, customer, basis, relationship: 'oem_customer', visibility: 'internal_only' };
      if (old) {
        const stored = JSON.parse(old.data);
        if (hash(proposed) !== hash(Object.fromEntries(Object.keys(proposed).map((k) => [k, stored[k]])))) fail('PAIR_CONFLICT');
        return stored;
      }
      if (!coverage(factory).complete || !coverage(customer).complete) fail('INCOMPLETE_CATALOG');
      const record = { id, ...proposed, actor, created_at: new Date().toISOString() };
      db.prepare('INSERT INTO oem_pairs VALUES (?,?,?)').run(tenant, id, JSON.stringify(record));
      return record;
    });
  }
  function evidence(input, original) {
    const source_id = string(input?.source_id, 256), revision = string(input?.revision, 128), page = input?.page;
    if (!Number.isInteger(page)) fail('INVALID_EVIDENCE');
    const row = sources(original).find((s) => s.id === source_id && s.revision === revision &&
      s.origin.start_page <= page && page <= s.origin.end_page);
    if (!row) fail('EVIDENCE_NOT_CURRENT');
    return { source_id, revision, page };
  }
  function review(input) {
    return transaction(true, () => {
      const p = pair(input.pair_id), sku = string(input.customer_sku), status = input.status;
      if (!['confirmed_oem', 'excluded', 'unknown'].includes(status)) fail('INVALID_STATUS');
      if (!Number.isInteger(input.expected_version) || input.expected_version < 0) fail('INVALID_VERSION');
      const latest = db.prepare('SELECT version FROM oem_sku_reviews WHERE tenant=? AND pair_id=? AND sku=? ORDER BY version DESC LIMIT 1').get(tenant, p.id, sku);
      const version = (latest?.version ?? 0) + 1;
      if (input.expected_version !== version - 1) fail('REVIEW_VERSION_CONFLICT');
      const customer_evidence = evidence(input.customer_evidence, p.customer);
      const factory_model = input.factory_model == null ? null : string(input.factory_model);
      if (status !== 'confirmed_oem' && (factory_model || input.factory_evidence)) fail('INVALID_MAPPING');
      if (Boolean(factory_model) !== Boolean(input.factory_evidence)) fail('FACTORY_EVIDENCE_REQUIRED');
      const factory_evidence = factory_model ? evidence(input.factory_evidence, p.factory) : null;
      const record = { pair_id: p.id, customer_sku: sku, version, status, customer_evidence, factory_model,
        factory_evidence, basis: string(input.basis, 2000), actor, created_at: new Date().toISOString() };
      db.prepare('INSERT INTO oem_sku_reviews VALUES (?,?,?,?,?)').run(tenant, p.id, sku, version, JSON.stringify(record));
      return record;
    });
  }
  function inspect(id) {
    return transaction(false, () => {
      const p = pair(id), factory = coverage(p.factory), customer = coverage(p.customer);
      const reviews = db.prepare(`SELECT r.data FROM oem_sku_reviews r WHERE r.tenant=? AND r.pair_id=?
        AND r.version=(SELECT max(s.version) FROM oem_sku_reviews s WHERE s.tenant=r.tenant AND s.pair_id=r.pair_id AND s.sku=r.sku)
        ORDER BY r.sku LIMIT 1001`).all(tenant, p.id);
      const rows = reviews.slice(0,1000).map(({ data }) => {
        const row = JSON.parse(data);
        let current = true;
        try { evidence(row.customer_evidence, p.customer); if (row.factory_evidence) evidence(row.factory_evidence, p.factory); }
        catch (error) { if (error.code !== 'EVIDENCE_NOT_CURRENT') throw error; current = false; }
        return { ...row, evidence_current: current, effective_status: current ? row.status : 'needs_revalidation' };
      });
      return { pair: p, factory_coverage: factory, customer_coverage: customer,
        scope: 'explicit_sku_only', unreviewed_skus: 'unknown', complete_scope: false,
        reviews: rows, truncated: reviews.length > 1000, publication_allowed: false };
    });
  }
  return { register, review, inspect, close: () => db.close() };
}
