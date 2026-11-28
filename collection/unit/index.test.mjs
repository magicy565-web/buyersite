import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeUnit } from './index.mjs';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';
import { KnowledgeError, sha256 } from '../agent/contracts.mjs';

const principal = { enterpriseId: 'enterprise-one', actorId: 'reviewer-one' };
const product = { type: 'product', id: 'A1', label: 'A1 灯具' };
const requirement = [
  {
    field: 'product.material',
    label: '材质',
    priority: 90,
    question: '请提供材质。',
    why: '核对材质。',
    requested_materials: ['规格表'],
  },
];
const textFile = (text, extra = {}) => ({
  filename: 'spec.txt',
  media_type: 'text/plain',
  base64: Buffer.from(text).toString('base64'),
  ...extra,
});
const provider = {
  async extract({ segments, learning }) {
    const segment = segments.find((row) => /材质[:：]/.test(row.text));
    return {
      facts: segment
        ? [
            {
              field: 'product.material',
              value: /材质[:：]\s*([^\n]+)/.exec(segment.text)[1].trim(),
              confidence: 0.9,
              evidence: [{ segment_id: segment.id, quote: segment.text }],
            },
          ]
        : [],
      questions: [],
      memory: learning,
    };
  },
};
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-unit-'));
  const databasePath = join(root, 'unit.sqlite');
  const jobs = openJobStore({ databasePath, enterpriseId: principal.enterpriseId });
  const createUnit = (extra = {}) =>
    createKnowledgeUnit({
      databasePath,
      principal,
      provider,
      requirements: requirement,
      jobs,
      ...options,
      ...extra,
    });
  let unit = createUnit();
  const worker = createUnitWorker({ jobs, createUnit, workerId: 'test-worker' });
  t.after(async () => {
    await worker.stop();
    unit.close();
    jobs.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    get unit() {
      return unit;
    },
    jobs,
    worker,
    databasePath,
    createUnit,
    reopen() {
      unit.close();
      unit = createUnit();
      return unit;
    },
  };
}
function libraryFixture() {
  const id = 'doc_12345678-1234-1234-1234-123456789abc';
  let revision = 1;
  let documentRevision = 1;
  let body = '型号：A1\n材质：铝合金';
  let removed = false;
  let denied = false;
  return {
    library: {
      async listDocuments() {
        if (denied)
          throw new KnowledgeError('LIBRARY_AUTH_REQUIRED', 'Library credentials have expired');
        return removed
          ? []
          : [
              {
                source_id: `library:${id}`,
                document_id: id,
                enterprise_id: principal.enterpriseId,
                revision: String(revision),
                document_revision: documentRevision,
                title: 'spec',
                review_state: 'verified',
                has_file: false,
                has_inline_text: true,
              },
            ];
      },
      async readDocument({ version, entity }) {
        assert.equal(typeof version, 'number');
        assert.equal(version, revision);
        const bytes = Buffer.from(body);
        return {
          source_id: `library:${id}`,
          revision: String(revision),
          document_revision: documentRevision,
          enterprise_id: principal.enterpriseId,
          entity,
          filename: 'spec.txt',
          media_type: 'text/plain',
          sha256: sha256(bytes),
          bytes,
          review_state: 'verified',
          is_current_version: true,
        };
      },
    },
    update(text) {
      revision++;
      documentRevision++;
      body = text;
    },
    withdraw() {
      removed = true;
    },
    restore() {
      removed = false;
    },
    deny() {
      denied = true;
    },
    authorize() {
      denied = false;
    },
    metadataChange() {
      documentRevision++;
    },
  };
}

test('upload → durable worker → human confirmation → consumer export → restart preserves state', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product, aliases: ['灯一号'] });
  const request = textFile('型号：A1\n材质：铝合金', { entity: product, request_id: 'first' });
  const received = await f.unit.upload(request);
  assert.equal(received.job.status, 'queued');
  const repeated = await f.unit.upload(request);
  assert.equal(received.job.id, repeated.job.id);
  const job = await f.worker.runOnce();
  assert.equal(job.status, 'succeeded');
  let pack = f.unit.consumerKnowledge(product);
  assert.equal(pack.facts.length, 0);
  assert.equal(pack.ready, false);
  const candidate = f.unit.knowledge(product).facts[0];
  f.unit.review({ entity: product, fact_id: candidate.id, action: 'confirm' });
  pack = f.unit.consumerKnowledge(product);
  assert.equal(pack.ready, true);
  assert.equal(pack.facts[0].value, '铝合金');
  assert.match(pack.facts[0].evidence[0].sha256, /^[a-f0-9]{64}$/);
  f.reopen();
  assert.equal(f.unit.consumerKnowledge(product).version, pack.version);
  assert.equal(
    f.unit.conversation(product).items.some((row) => row.role === 'assistant'),
    true,
  );
  await assert.rejects(f.unit.upload({ ...request, filename: 'different.txt' }), {
    code: 'REQUEST_CONFLICT',
  });
});

test('unassigned new model becomes a reviewable proposal, then exact source assignment triggers learning', async (t) => {
  const f = await fixture(t);
  const received = await f.unit.upload(
    textFile('型号：A1\n材质：铝合金', { request_id: 'unknown' }),
  );
  await f.worker.runOnce();
  assert.equal(f.unit.entities().length, 0);
  const proposal = f.unit.classifications()[0];
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.suggested_entities[0].entity.id, 'A1');
  const assigned = f.unit.resolveClassification({ id: proposal.id, entity: product });
  assert.notEqual(assigned.job.id, received.job.id);
  await f.worker.runOnce();
  assert.equal(f.unit.knowledge(product).facts[0].value, '铝合金');
  assert.equal(
    f.unit.plan().items.some((row) => row.kind === 'classify'),
    false,
  );
  assert.equal(f.unit.sourceRows()[0].entity.id, 'A1');
});

test('clear known identity associates automatically; mixed-product material stays pending', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  f.unit.registerEntity({ entity: { type: 'product', id: 'B2', label: 'B2' } });
  await f.unit.upload(textFile('型号：A1\n材质：铝合金', { request_id: 'clear' }));
  await f.worker.runOnce();
  assert.equal(f.unit.knowledge(product).facts.length, 1);
  await f.unit.upload(textFile('型号：A1\n型号：B2\n材质：钢', { request_id: 'mixed' }));
  await f.worker.runOnce();
  assert.equal(
    f.unit.classifications().find((row) => row.status === 'pending').candidates.length,
    2,
  );
  assert.equal(f.unit.knowledge(product).facts.length, 1);
});

test('confirmation conflicts are excluded from consumer facts and corrections feed later extraction after restart', async (t) => {
  const seen = [];
  const f = await fixture(t, {
    provider: {
      async extract(request) {
        seen.push(request.learning);
        return provider.extract(request);
      },
    },
  });
  f.unit.registerEntity({ entity: product });
  await f.unit.upload(textFile('材质：铝', { entity: product, request_id: 'aluminum' }));
  await f.worker.runOnce();
  const original = f.unit.knowledge(product).facts[0];
  f.unit.review({ entity: product, fact_id: original.id, action: 'confirm' });
  await f.unit.upload(textFile('材质：钢', { entity: product, request_id: 'steel' }));
  await f.worker.runOnce();
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 0);
  f.unit.review({
    entity: product,
    fact_id: original.id,
    action: 'correct',
    value: '不锈钢',
    reason: '规格修订已核对',
    request_id: 'correction',
  });
  f.reopen();
  await f.unit.upload(textFile('材质：不锈钢', { entity: product, request_id: 'next' }));
  await f.worker.runOnce();
  assert.equal(
    seen.at(-1).correction_examples.some((row) => row.corrected_value === '不锈钢'),
    true,
  );
});

test('answer/defer/resume conversation persists, repeated deferrals are idempotent, and incomplete stays false', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  let question = f.unit.questions(product).questions[0];
  const input = {
    entity: product,
    question_id: question.id,
    answer: '稍后补',
    request_id: 'later',
  };
  f.unit.answer(input);
  f.unit.answer(input);
  assert.equal(f.unit.questions(product).ready, false);
  assert.equal(f.unit.questions(product).questions.length, 0);
  assert.equal(f.unit.conversation(product).items.filter((row) => row.role === 'user').length, 1);
  f.reopen();
  f.unit.resume({ entity: product, field: question.field });
  question = f.unit.questions(product).questions[0];
  f.unit.answer({
    entity: product,
    question_id: question.id,
    answer: '铝合金',
    request_id: 'known',
  });
  assert.equal(f.unit.consumerKnowledge(product).ready, true);
  assert.equal(f.unit.consumerKnowledge(product).facts[0].evidence[0].method, 'user-statement');
  assert.equal((await f.unit.learn({ entity: product, force: true })).processed, 0);
});

test('retiring local material removes confirmed knowledge immediately and survives reanalysis', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  const uploaded = await f.unit.upload(
    textFile('材质：铝', { entity: product, request_id: 'retire' }),
  );
  await f.worker.runOnce();
  f.unit.review({
    entity: product,
    fact_id: f.unit.knowledge(product).facts[0].id,
    action: 'confirm',
  });
  const previous = f.unit.consumerKnowledge(product).version;
  f.unit.retire({ source_id: uploaded.source.source_id, reason: '规格停用' });
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 0);
  assert.notEqual(f.unit.consumerKnowledge(product).version, previous);
  await assert.rejects(
    f.unit.analyze({
      source_id: uploaded.source.source_id,
      revision: uploaded.source.revision,
      entity: product,
    }),
    { code: 'STALE_SOURCE' },
  );
  f.reopen();
  assert.equal(f.unit.knowledge(product).facts[0].stale, true);
});

test('library discovery detects versions, invalidates old facts and retains withdrawal history', async (t) => {
  const source = libraryFixture();
  const f = await fixture(t, { library: source.library });
  f.unit.registerEntity({ entity: product });
  await f.unit.sync();
  f.unit.review({
    entity: product,
    fact_id: f.unit.knowledge(product).facts[0].id,
    action: 'confirm',
  });
  assert.equal(f.unit.consumerKnowledge(product).ready, true);
  source.update('型号：A1\n材质：钢');
  await f.unit.sync();
  const data = f.unit.knowledge(product);
  assert.equal(data.facts.filter((row) => row.stale).length, 1);
  assert.equal(data.facts.find((row) => !row.stale).value, '钢');
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 0);
  source.withdraw();
  await f.unit.sync();
  assert.equal(
    f.unit.knowledge(product).facts.every((row) => row.stale),
    true,
  );
  source.restore();
  await f.unit.sync();
  assert.equal(
    f.unit.knowledge(product).facts.some((row) => !row.stale && row.value === '钢'),
    true,
  );
});

test('authorization loss suspends source facts and memory; authorized reread restores current state', async (t) => {
  const source = libraryFixture();
  const f = await fixture(t, { library: source.library });
  f.unit.registerEntity({ entity: product });
  await f.unit.sync();
  f.unit.review({
    entity: product,
    fact_id: f.unit.knowledge(product).facts[0].id,
    action: 'confirm',
  });
  source.deny();
  await assert.rejects(f.unit.sync(), { code: 'LIBRARY_AUTH_REQUIRED' });
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 0);
  assert.equal(f.unit.knowledge(product).learning.confirmed_facts.length, 0);
  source.authorize();
  await f.unit.sync();
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 1);
});

test('expired library verification closes the consumer gate until the next successful sync', async (t) => {
  let time = Date.now();
  const source = libraryFixture();
  const f = await fixture(t, { library: source.library, now: () => time, freshnessMs: 1000 });
  f.unit.registerEntity({ entity: product });
  await f.unit.sync();
  f.unit.review({
    entity: product,
    fact_id: f.unit.knowledge(product).facts[0].id,
    action: 'confirm',
  });
  const previous = f.unit.consumerKnowledge(product).version;
  time += 1001;
  const expired = f.unit.consumerKnowledge(product);
  assert.equal(expired.ready, false);
  assert.equal(expired.facts.length, 0);
  assert.notEqual(expired.version, previous);
  assert.deepEqual(expired.blocked_reasons, ['LIBRARY_NOT_FRESH']);
  await f.unit.sync();
  assert.equal(f.unit.consumerKnowledge(product).facts.length, 1);
});

test('supplementary transcript is linked only after extraction and remains pending human fact review', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  await f.unit.upload({
    filename: 'recording.wav',
    media_type: 'audio/wav',
    base64: Buffer.from('placeholder audio').toString('base64'),
    entity: product,
    request_id: 'audio',
  });
  await f.worker.runOnce();
  const question = f.unit
    .questions(product)
    .questions.find((row) => row.reason === 'processor_or_material');
  assert.ok(question);
  await f.unit.upload(
    textFile('材质：铝合金', {
      entity: product,
      request_id: 'transcript',
      question_id: question.id,
    }),
  );
  await f.worker.runOnce();
  const data = f.unit.knowledge(product);
  assert.equal(data.supplements.length, 1);
  assert.equal(data.facts[0].status, 'candidate');
  assert.equal(
    f.unit.questions(product).questions.some((row) => row.id === question.id),
    false,
  );
});

test('unit metadata and knowledge remain isolated in a shared SQLite file', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  await f.unit.upload(textFile('材质：铝', { entity: product, request_id: 'one' }));
  await f.worker.runOnce();
  const otherJobs = openJobStore({ databasePath: f.databasePath, enterpriseId: 'enterprise-two' });
  const other = createKnowledgeUnit({
    databasePath: f.databasePath,
    principal: { enterpriseId: 'enterprise-two', actorId: 'reviewer' },
    jobs: otherJobs,
  });
  try {
    assert.deepEqual(other.entities(), []);
    assert.deepEqual(other.sourceRows(), []);
    assert.deepEqual(other.classifications(), []);
    assert.deepEqual(otherJobs.listJobs(), []);
    assert.throws(() => other.knowledge(product), { code: 'ENTITY_NOT_FOUND' });
  } finally {
    other.close();
    otherJobs.close();
  }
});

test('invalid empty uploads do not reserve an idempotency key before validation', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  const request = textFile('', { entity: product, request_id: 'invalid-then-fixed' });
  await assert.rejects(f.unit.upload(request), { code: 'INVALID_ASSET_SIZE' });
  const valid = await f.unit.upload({
    ...request,
    base64: Buffer.from('材质：铝').toString('base64'),
  });
  assert.equal(valid.job.status, 'queued');
  assert.equal(f.unit.sourceRows().length, 1);
});

test('the full 25 MiB upload bound is usable without regex stack exhaustion and oversized bytes never persist', async (t) => {
  const f = await fixture(t);
  f.unit.registerEntity({ entity: product });
  const bytes = Buffer.alloc(25 * 1024 * 1024);
  const request = {
    filename: 'large.bin',
    media_type: 'application/octet-stream',
    entity: product,
    base64: bytes.toString('base64'),
    request_id: 'maximum-file',
  };
  const uploaded = await f.unit.upload(request);
  assert.equal(uploaded.source.sha256, sha256(bytes));
  await assert.rejects(
    f.unit.upload({
      ...request,
      base64: Buffer.alloc(bytes.length + 1).toString('base64'),
      request_id: 'oversized',
    }),
    { code: 'INVALID_ASSET_SIZE' },
  );
  await assert.rejects(f.unit.upload({ ...request, base64: 'a===', request_id: 'bad-padding' }), {
    code: 'INVALID_UPLOAD',
  });
  assert.equal(f.unit.sourceRows().length, 1);
});
