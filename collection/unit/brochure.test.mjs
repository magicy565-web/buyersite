import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBrochure } from '../agent/brochure.mjs';
import { parseAsset } from '../agent/parse.mjs';
import { openKnowledgeStore } from '../agent/store.mjs';
import { sha256 } from '../agent/contracts.mjs';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';
import { importBrochure, brochureStatus } from './brochure.mjs';

const principal = { enterpriseId: 'brochure-test', actorId: 'operator' };
const target = { type: 'product', id: 'AX3', label: 'AX3' };
async function fixture(t, provider) {
  const directory = mkdtempSync(join(tmpdir(), 'unit-brochure-'));
  const original = join(directory, 'synthetic.pdf');
  execFileSync('python3', [
    '-c',
    `import fitz,sys
d=fitz.open()
for i in range(3):
 p=d.new_page()
 p.insert_text((72,72), 'Page '+str(i+1))
 if i==2:
  p.insert_text((72,100), 'Model AX3; Material: steel')
  p.draw_rect(fitz.Rect(100,150,120,170),color=(0,0,0))
d.save(sys.argv[1])`,
    original,
  ]);
  const prepared = await prepareBrochure({
    path: original,
    outputDir: join(directory, 'parts'),
    batchPages: 2,
  });
  const databasePath = join(directory, 'knowledge.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({ databasePath, principal, jobs, provider, ...extra });
  let unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'brochure-worker' });
  t.after(async () => {
    await worker.stop();
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    original,
    prepared,
    databasePath,
    jobs,
    worker,
    get unit() {
      return unit;
    },
    restart() {
      unit.close();
      unit = createUnit();
    },
  };
}

test('host brochure import resumes after interruption without duplicate jobs, bytes or provenance', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    importBrochure({
      unit: f.unit,
      directory: f.prepared.directory,
      onProgress() {
        throw new Error('host interrupted');
      },
    }),
    /host interrupted/,
  );
  assert.equal(f.unit.sourceRows().length, 1);
  f.restart();
  const imported = await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  const repeated = await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  assert.deepEqual(repeated.parts, imported.parts);
  assert.equal(f.unit.sourceRows().length, 2);
  assert.equal(f.jobs.listJobs().length, 2);
  assert.equal(
    (await brochureStatus({ unit: f.unit, directory: f.prepared.directory })).pages_inspected,
    0,
  );
  await f.worker.runOnce();
  await f.worker.runOnce();
  const status = await brochureStatus({ unit: f.unit, directory: f.prepared.directory });
  assert.equal(status.all_parts_imported, true);
  assert.equal(status.all_pages_inspected, true);
  assert.equal(status.pages_with_text, 3);
  assert.equal(status.unassigned_parts, 2);
  assert.deepEqual(status.visual_review_pending_pages, [3]);
  assert.equal(status.requires_confirmation, true);
  f.unit.retire({ source_id: imported.parts[1].source_id, reason: 'Test withdrawal' });
  const after = await brochureStatus({ unit: f.unit, directory: f.prepared.directory });
  assert.equal(after.all_parts_imported, false);
  assert.equal(after.all_pages_inspected, false);
  assert.deepEqual(after.pages_missing_text, [3]);
  const retryWithdrawn = await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  assert.equal(retryWithdrawn.all_parts_imported, false);
  assert.equal(retryWithdrawn.status, 'requires_attention');
  assert.equal(retryWithdrawn.parts[1].lifecycle, 'retired');
  assert.equal(f.jobs.listJobs().length, 2);
});

test('a renamed original creates an explicit separate immutable identity without retry conflicts', async (t) => {
  const f = await fixture(t);
  const first = await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  const renamed = join(f.directory, 'renamed.pdf');
  copyFileSync(f.original, renamed);
  const other = await prepareBrochure({
    path: renamed,
    outputDir: join(f.directory, 'renamed-parts'),
    batchPages: 2,
  });
  assert.equal(
    (await brochureStatus({ unit: f.unit, directory: other.directory })).all_parts_imported,
    false,
  );
  const second = await importBrochure({ unit: f.unit, directory: other.directory });
  assert.equal(first.original.sha256, second.original.sha256);
  assert.notEqual(first.parts[0].source_id, second.parts[0].source_id);
  const repeated = await importBrochure({ unit: f.unit, directory: other.directory });
  assert.deepEqual(repeated.parts, second.parts);
  assert.equal(f.jobs.listJobs().length, 4);
});

test('cancelling an import preserves committed receipts and resumes the remaining parts', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(
    importBrochure({
      unit: f.unit,
      directory: f.prepared.directory,
      signal: controller.signal,
      onProgress() {
        controller.abort();
      },
    }),
    { code: 'ABORTED' },
  );
  assert.equal(f.unit.sourceRows().length, 1);
  assert.equal(f.jobs.listJobs().length, 1);
  await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  assert.equal(f.unit.sourceRows().length, 2);
  assert.equal(f.jobs.listJobs().length, 2);
});

test('original PDF pages survive scoped extraction, confirmation, restart and consumer export', async (t) => {
  const f = await fixture(t, {
    async extract({ segments }) {
      const segment = segments.find((row) => row.text.includes('Material: steel'));
      return {
        facts: segment
          ? [
              {
                field: 'product.material',
                value: 'steel',
                confidence: 0.9,
                evidence: [{ segment_id: segment.id, quote: 'Material: steel' }],
              },
            ]
          : [],
        questions: [],
      };
    },
  });
  const imported = await importBrochure({ unit: f.unit, directory: f.prepared.directory });
  await f.worker.runOnce();
  await f.worker.runOnce();
  const part = imported.parts[1];
  const inspected = f.unit.inspectSource(part);
  assert.equal(inspected.parsed.segments[0].id, 'p3');
  assert.deepEqual(inspected.parsed.segments[0].locator, {
    kind: 'page',
    page: 3,
    excerpt_page: 1,
  });
  assert.equal(inspected.parsed.pages[0].region_id, 'page:3');
  assert(inspected.parsed.warnings.some((row) => row.message.includes('original PDF pages 3')));
  f.unit.registerEntity({ entity: target });
  f.unit.assignSource({ ...part, entity: target, segment_ids: ['p3'] });
  await f.worker.runOnce();
  assert.equal(f.unit.consumerKnowledge(target).facts.length, 0);
  const fact = f.unit.knowledge(target).facts[0];
  assert.equal(fact.evidence[0].document_origin.sha256, sha256(readFileSync(f.original)));
  assert.equal(fact.evidence[0].locator.page, 3);
  assert.notEqual(fact.evidence[0].sha256, fact.evidence[0].document_origin.sha256);
  f.unit.review({
    entity: target,
    fact_id: fact.id,
    action: 'confirm',
    reason: 'Synthetic verification',
  });
  f.restart();
  assert.deepEqual(f.unit.consumerKnowledge(target).facts[0].evidence[0], fact.evidence[0]);
  f.unit.retire({ source_id: part.source_id, reason: 'Superseded' });
  assert.equal(f.unit.consumerKnowledge(target).facts.length, 0);
});

test('HTTP-shaped upload properties cannot assert original-document provenance', async (t) => {
  const f = await fixture(t);
  const forged = { ...f.prepared.manifest.original, start_page: 1, end_page: 3 };
  const result = await f.unit.upload({
    filename: 'original.pdf',
    media_type: 'application/pdf',
    base64: readFileSync(f.original).toString('base64'),
    request_id: 'untrusted-body',
    document_origin: forged,
    documentOrigin: forged,
  });
  assert.equal(result.source.document_origin, undefined);
  const store = openKnowledgeStore({ path: f.databasePath, ...principal });
  t.after(() => store.close());
  assert.throws(
    () =>
      store.putSource({
        ...result.source,
        bytes: readFileSync(f.original),
        entity: { type: 'company', id: '__intake__' },
        enterprise_id: principal.enterpriseId,
        document_origin: forged,
      }),
    { code: 'SOURCE_ORIGIN_CONFLICT' },
  );
});

test('page-vision renders local excerpt pages then persists original page evidence', async (t) => {
  const f = await fixture(t);
  const part = f.prepared.manifest.parts[1];
  const received = [];
  const parsed = await parseAsset(
    {
      filename: part.filename,
      media_type: 'application/pdf',
      bytes: readFileSync(join(f.prepared.directory, part.filename)),
      document_origin: { ...f.prepared.manifest.original, start_page: 3, end_page: 3 },
    },
    {
      async describePage({ page, bytes }) {
        received.push(page);
        assert(bytes.length > 0);
        return 'Synthetic rectangle observation';
      },
    },
  );
  assert.deepEqual(received, [1]);
  assert.equal(parsed.pages[0].page, 3);
  const vision = parsed.segments.find((row) => row.method === 'vision');
  assert.equal(vision.id, 'p3-vision');
  assert.deepEqual(vision.structure.text_segment_ids, ['p3']);
  assert.equal(vision.structure.page, 3);
  await assert.rejects(
    parseAsset({
      filename: part.filename,
      media_type: 'application/pdf',
      bytes: readFileSync(join(f.prepared.directory, part.filename)),
      document_origin: { ...f.prepared.manifest.original, start_page: 2, end_page: 3 },
    }),
    { code: 'PDF_ORIGIN_PAGE_MISMATCH' },
  );
});
