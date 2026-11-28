import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openOemRegistry } from './registry.mjs';

const factory = { label: 'Factory A', sha256: 'a'.repeat(64), pages: 2 };
const customer = { label: 'Customer B', sha256: 'b'.repeat(64), pages: 3 };
const registration = { factory, customer, basis: 'Operator confirmed customer relationship; scope unknown' };
const ev = (source_id, page) => ({ source_id, revision: 'r1', page });
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oem-registry-'));
  const databasePath = join(dir, 'db.sqlite');
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE ki_sources (tenant TEXT,id TEXT,revision TEXT,active INTEGER,data TEXT)');
  const insert = db.prepare('INSERT INTO ki_sources VALUES (?,?,?,?,?)');
  for (const [tenant,id,original,start,end] of [
    ['one','f',factory,1,2], ['one','c1',customer,1,2], ['one','c2',customer,3,3],
    ['two','c3',customer,1,3],
  ]) insert.run(tenant,id,'r1',1,JSON.stringify({ source_kind:'upload', lifecycle:'current',
    is_current_version:true, document_origin:{sha256:original.sha256,pages:original.pages,start_page:start,end_page:end} }));
  const open = (tenant = 'one') => openOemRegistry({ databasePath, enterpriseId:tenant, actorId:'reviewer' });
  const a = open(), b = open('two');
  t.after(() => { a.close(); b.close(); db.close(); rmSync(dir,{recursive:true,force:true}); });
  return { a,b,db,open };
}
const review = (pair_id, overrides = {}) => ({ pair_id,customer_sku:'SKU-1',status:'confirmed_oem',
  expected_version:0,customer_evidence:ev('c1',1),factory_model:'F-1',factory_evidence:ev('f',1),
  basis:'Human verified the mapping',...overrides });

test('complete catalogs register once, relationship never confirms products', (t) => {
  const {a,b,open} = setup(t); const p = a.register(registration);
  assert.deepEqual(a.register(registration),p);
  assert.throws(() => a.register({...registration,basis:'different'}),{code:'PAIR_CONFLICT'});
  assert.throws(() => b.register(registration),{code:'INCOMPLETE_CATALOG'});
  assert.throws(() => b.inspect(p.id),{code:'PAIR_NOT_FOUND'});
  const again = open(); try {
    const s = again.inspect(p.id);
    assert.equal(s.factory_coverage.active_pages,2); assert.equal(s.customer_coverage.active_pages,3);
    assert.equal(s.unreviewed_skus,'unknown'); assert.equal(s.complete_scope,false);
    assert.equal(s.publication_allowed,false); assert.deepEqual(s.reviews,[]);
  } finally { again.close(); }
});

test('SKU review requires exact catalog and original page references', (t) => {
  const {a} = setup(t); const p = a.register(registration);
  for (const bad of [ev('f',1),ev('c1',3),ev('c3',1),{...ev('c1',1),revision:'old'}])
    assert.throws(() => a.review(review(p.id,{customer_evidence:bad})),{code:'EVIDENCE_NOT_CURRENT'});
  assert.throws(() => a.review(review(p.id,{factory_evidence:null})),{code:'FACTORY_EVIDENCE_REQUIRED'});
  assert.throws(() => a.review(review(p.id,{status:'excluded'})),{code:'INVALID_MAPPING'});
  assert.equal(a.review(review(p.id)).version,1);
  assert.equal(a.inspect(p.id).reviews[0].effective_status,'confirmed_oem');
  assert.throws(() => a.review(review(p.id)),{code:'REVIEW_VERSION_CONFLICT'});
});

test('retirement removes effective scope, new review preserves history', (t) => {
  const {a,db} = setup(t); const p = a.register(registration);
  a.review(review(p.id));
  db.prepare('UPDATE ki_sources SET active=0 WHERE tenant=? AND id=?').run('one','f');
  assert.equal(a.inspect(p.id).reviews[0].effective_status,'needs_revalidation');
  assert.equal(a.inspect(p.id).factory_coverage.complete,false);
  a.review(review(p.id,{expected_version:1,status:'excluded',factory_model:null,factory_evidence:null}));
  assert.equal(a.inspect(p.id).reviews[0].effective_status,'excluded');
  assert.equal(db.prepare('SELECT count(*) AS n FROM oem_sku_reviews').get().n,2);
});
