import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';
import { KnowledgeError } from '../agent/contracts.mjs';

const principal = { enterpriseId: 'synthetic-unit-invariants', actorId: 'synthetic-reviewer' };
const product = { type: 'product', id: 'A1', label: 'Synthetic A1' };
const requirements = [
  {
    field: 'product.material',
    label: 'Material',
    priority: 100,
    question: 'What is the material?',
    why: 'The specification requires evidence.',
    requested_materials: ['Specification'],
  },
];
const documentId = 'doc_33333333-3333-4333-8333-333333333333';
const sourceId = 'library:' + documentId;
const text = (body, extra = {}) => ({
  filename: 'specification.txt',
  media_type: 'text/plain',
  base64: Buffer.from(body).toString('base64'),
  entity: product,
  ...extra,
});
const extract = async ({ segments }) => {
  const segment = segments.find((row) => /Material:/.test(row.text));
  return {
    facts: segment
      ? [
          {
            field: 'product.material',
            value: /Material:\s*([^\n]+)/.exec(segment.text)[1],
            confidence: 0.9,
            evidence: [{ segment_id: segment.id, quote: segment.text }],
          },
        ]
      : [],
    questions: [],
  };
};
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function remote() {
  const state = { documentRevision: 1, denied: false, invalid: false };
  return {
    state,
    library: {
      async listDocuments() {
        if (state.denied)
          throw new KnowledgeError('LIBRARY_AUTH_REQUIRED', 'Synthetic revoked authorization');
        return [
          {
            source_id: sourceId,
            document_id: documentId,
            enterprise_id: principal.enterpriseId,
            revision: '1',
            document_revision: state.invalid ? 0 : state.documentRevision,
            review_state: 'verified',
            has_file: false,
            has_inline_text: true,
          },
        ];
      },
      async readDocument({ version, entity }) {
        assert.equal(version, 1, 'The adapter accepts a numeric exact version');
        return {
          source_id: sourceId,
          revision: '1',
          enterprise_id: principal.enterpriseId,
          entity,
          filename: 'specification.txt',
          media_type: 'text/plain',
          bytes: Buffer.from('Model: A1\nMaterial: Aluminum'),
          document_revision: state.documentRevision,
          review_state: 'verified',
          is_current_version: true,
        };
      },
    },
  };
}
function fixture(t, options = {}, wrapJobs = (jobs) => jobs) {
  const directory = mkdtempSync(join(tmpdir(), 'buyersite-unit-invariants-'));
  const databasePath = join(directory, 'unit.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const unitJobs = wrapJobs(jobs);
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({
      databasePath,
      principal,
      jobs: unitJobs,
      provider: { extract },
      requirements,
      ...options,
      ...extra,
    });
  let unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'synthetic-worker' });
  t.after(async () => {
    await worker.stop({ wait: false });
    unit.close();
    jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    databasePath,
    jobs,
    worker,
    get unit() {
      return unit;
    },
    reopen() {
      unit.close();
      unit = createUnit();
      return unit;
    },
  };
}
function confirmMaterial(unit) {
  const candidate = unit
    .knowledge(product)
    .facts.find((row) => !row.stale && row.status === 'candidate');
  assert.ok(candidate);
  unit.review({ entity: product, fact_id: candidate.id, action: 'confirm' });
}

for (const processor of ['transcription', 'image_vision']) {
  test(`restart discovers a newly configured ${processor} processor and keeps its recovered ready parse cached`, async (t) => {
    const source = remote();
    const readDocument = source.library.readDocument;
    let bytes = Buffer.from('Synthetic audio fixture');
    if (processor === 'image_vision') {
      const image = spawnSync(
        process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3',
        [
          '-c',
          `
import io, sys
from PIL import Image, ImageDraw, ImageFont
image = Image.new('RGB', (1200, 240), 'white')
ImageDraw.Draw(image).text((40, 65), 'SYNTHETIC LABEL', fill='black', font=ImageFont.truetype('DejaVuSans.ttf', 64))
image.save(sys.stdout.buffer, format='PNG')
`,
        ],
        { timeout: 5000 },
      );
      assert.equal(image.status, 0, image.stderr.toString());
      bytes = image.stdout;
    }
    source.library.readDocument = async (request) => ({
      ...(await readDocument(request)),
      bytes,
      filename: processor === 'transcription' ? 'recording.wav' : 'label.png',
      media_type: processor === 'transcription' ? 'audio/wav' : 'image/png',
    });
    const options = {
      library: source.library,
      provider: { extract },
      parserOptions: { python: process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3' },
    };
    const f = fixture(t, options);
    f.unit.registerEntity({ entity: product });
    await f.unit.sync();
    const incomplete = f.unit.inspectSource({ source_id: sourceId, revision: '1' }).parsed;
    assert.equal(incomplete.status, processor === 'transcription' ? 'needs_processor' : 'partial');
    assert.ok(incomplete.missing_processors.includes(processor));
    assert.equal(f.unit.classifications()[0].status, 'pending');
    await f.unit.sync();
    assert.equal(
      f.unit.inspectSource({ source_id: sourceId, revision: '1' }).parsed.id,
      incomplete.id,
      'An unchanged missing processor must not trigger repeated parsing',
    );
    let calls = 0;
    const hook = async (input) => {
      calls++;
      assert.ok(input.bytes.equals(bytes));
      return { text: 'Model: A1\nMaterial: Aluminum' };
    };
    options.provider = {
      extract,
      ...(processor === 'transcription' ? { transcribe: hook } : { describeImage: hook }),
    };
    f.reopen();
    await f.unit.sync();
    const recovered = f.unit.inspectSource({ source_id: sourceId, revision: '1' }).parsed;
    assert.equal(recovered.status, 'ready');
    assert.notEqual(recovered.id, incomplete.id);
    assert.equal(calls, 1);
    assert.equal(f.unit.classifications()[0].status, 'resolved');
    assert.equal(f.unit.knowledge(product).facts[0].value, 'Aluminum');
    assert.equal(f.unit.knowledge(product).facts[0].status, 'candidate');
    await f.unit.sync();
    assert.equal(
      calls,
      1,
      'A recovered ready source must not re-invoke a processor on the next sync',
    );
    assert.equal(
      f.unit.inspectSource({ source_id: sourceId, revision: '1' }).parsed.id,
      recovered.id,
    );
    assert.equal(f.unit.audit().core.filter((event) => event.action === 'source.parsed').length, 2);
  });
}

test('a reserved upload survives enqueue failure and rejects different bytes before mutating its source', async (t) => {
  let failOnce = true;
  const f = fixture(t, {}, (jobs) => ({
    ...jobs,
    enqueue(input) {
      if (failOnce) {
        failOnce = false;
        throw new KnowledgeError('SYNTHETIC_QUEUE_UNAVAILABLE', 'Synthetic queue interruption');
      }
      return jobs.enqueue(input);
    },
  }));
  f.unit.registerEntity({ entity: product });
  const request = text('Material: Aluminum', { request_id: 'reserved-upload' });
  await assert.rejects(f.unit.upload(request), { code: 'SYNTHETIC_QUEUE_UNAVAILABLE' });
  const before = f.unit.knowledge(product).sources;
  assert.equal(before.length, 1);
  assert.deepEqual(f.jobs.listJobs(), []);
  f.reopen();
  await assert.rejects(
    f.unit.upload({ ...request, base64: Buffer.from('Material: Steel').toString('base64') }),
    { code: 'REQUEST_CONFLICT' },
  );
  assert.deepEqual(f.unit.knowledge(product).sources, before);
  const resumed = await f.unit.upload(request);
  assert.equal(resumed.source.sha256, before[0].sha256);
  assert.equal((await f.worker.runOnce()).status, 'succeeded');
  assert.equal(f.unit.knowledge(product).facts[0].value, 'Aluminum');
  assert.equal(f.unit.audit().core.filter((event) => event.action === 'source.received').length, 1);
  assert.equal((await f.unit.upload(request)).job.id, resumed.job.id);
});

test('expired remote knowledge never enters a later upload extractor learning context', async (t) => {
  const source = remote();
  const seen = [];
  let now = Date.now();
  const f = fixture(t, {
    library: source.library,
    freshnessMs: 1000,
    now: () => now,
    provider: {
      extract: async (input) => {
        seen.push(structuredClone(input.learning));
        return extract(input);
      },
    },
  });
  f.unit.registerEntity({ entity: product });
  await f.unit.sync();
  confirmMaterial(f.unit);
  assert.equal(f.unit.consumerKnowledge(product).ready, true);
  now += 1001;
  await f.unit.upload(text('Material: Steel', { request_id: 'after-expiry' }));
  assert.equal((await f.worker.runOnce()).status, 'succeeded');
  assert.deepEqual(seen.at(-1).confirmed_facts, []);
  assert.deepEqual(seen.at(-1).correction_examples, []);
  assert.equal(
    f.unit.knowledge(product).sources.find((row) => row.source_id === sourceId).lifecycle,
    'suspended',
  );
  assert.equal(
    f.unit.consumerKnowledge(product).facts.some((row) => row.value === 'Aluminum'),
    false,
  );
});

test('metadata drift during inference and malformed initial snapshots durably close the freshness gate', async (t) => {
  const source = remote();
  let drift = true;
  const f = fixture(t, {
    library: source.library,
    provider: {
      extract: async (input) => {
        if (drift) {
          drift = false;
          source.state.documentRevision++;
        }
        return extract(input);
      },
    },
  });
  f.unit.registerEntity({ entity: product });
  await assert.rejects(f.unit.sync(), { code: 'LIBRARY_CHANGED' });
  f.reopen();
  assert.equal(
    f.unit.knowledge(product).facts.every((row) => row.stale),
    true,
  );
  assert.equal(f.unit.consumerKnowledge(product).freshness.status, 'unavailable');
  await f.unit.sync();
  confirmMaterial(f.unit);
  assert.equal(f.unit.consumerKnowledge(product).ready, true);
  source.state.invalid = true;
  await assert.rejects(f.unit.sync(), { code: 'INVALID_LIBRARY_SNAPSHOT' });
  f.reopen();
  assert.equal(f.unit.consumerKnowledge(product).freshness.status, 'unavailable');
  assert.deepEqual(f.unit.consumerKnowledge(product).facts, []);
  assert.deepEqual(f.unit.knowledge(product).learning.confirmed_facts, []);
});

test('retired remote history does not block complete independent human knowledge when the library is unavailable', async (t) => {
  const source = remote();
  const f = fixture(t, { library: source.library });
  f.unit.registerEntity({ entity: product });
  await f.unit.sync();
  confirmMaterial(f.unit);
  f.unit.retire({
    source_id: sourceId,
    reason: 'The operator withdrew this source from the knowledge unit.',
  });
  const question = f.unit
    .questions(product)
    .questions.find((row) => row.field === 'product.material');
  f.unit.answer({
    entity: product,
    question_id: question.id,
    answer: 'Linen',
    request_id: 'independent-answer',
  });
  source.state.denied = true;
  await assert.rejects(f.unit.sync(), { code: 'LIBRARY_AUTH_REQUIRED' });
  const result = f.unit.consumerKnowledge(product);
  assert.equal(result.freshness.status, 'unavailable');
  assert.equal(result.ready, true);
  assert.deepEqual(result.blocked_reasons, []);
  assert.deepEqual(
    result.facts.map((row) => row.value),
    ['Linen'],
  );
  assert.equal(
    f.unit.knowledge(product).sources.find((row) => row.source_id === sourceId).lifecycle,
    'retired',
  );
});

for (const phase of ['extract', 'transcribe']) {
  test(`cancellation from another process fences the real unit after awaited ${phase}`, async (t) => {
    const entered = deferred();
    const release = deferred();
    const provider = { extract };
    provider[phase] = async (input) => {
      entered.resolve();
      await release.promise;
      return phase === 'extract' ? extract(input) : { text: 'Material: Aluminum' };
    };
    const f = fixture(t, { provider });
    f.unit.registerEntity({ entity: product });
    const received = await f.unit.upload(
      text('Material: Aluminum', {
        request_id: `cancel-${phase}`,
        ...(phase === 'transcribe' ? { filename: 'recording.wav', media_type: 'audio/wav' } : {}),
      }),
    );
    const pending = f.worker.runOnce();
    try {
      await entered.promise;
      const before = f.unit.audit();
      const moduleUrl = new URL('./jobs.mjs', import.meta.url).href;
      const program = `import { openJobStore } from ${JSON.stringify(moduleUrl)};
        const [databasePath, enterpriseId, id] = process.argv.slice(1);
        const store = openJobStore({ databasePath, enterpriseId });
        try { store.cancel(id); } finally { store.close(); }`;
      const cancellation = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          program,
          f.databasePath,
          principal.enterpriseId,
          received.job.id,
        ],
        { encoding: 'utf8', timeout: 5000 },
      );
      assert.equal(cancellation.status, 0, cancellation.stderr);
      release.resolve();
      assert.equal((await pending).status, 'cancelled');
      assert.deepEqual(f.unit.knowledge(product).facts, []);
      const inspection = f.unit.inspectSource({
        entity: product,
        source_id: received.source.source_id,
        revision: received.source.revision,
      });
      assert.equal(inspection.analysis, null);
      assert.equal(Boolean(inspection.parsed), phase === 'extract');
      assert.deepEqual(f.unit.audit().core, before.core);
      assert.deepEqual(f.unit.audit().unit, before.unit);
      assert.equal(f.jobs.getJob(received.job.id).result, null);
      assert.ok(
        f.jobs
          .listEvents()
          .some((event) => event.type === 'cancelled' || event.event_type === 'cancelled'),
      );
    } finally {
      release.resolve();
      await pending;
    }
  });
}
