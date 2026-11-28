import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openJobStore } from './jobs.mjs';
import { createUnitWorker } from './worker.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function fixture(t, { realClock = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-worker-'));
  const databasePath = join(directory, 'knowledge.sqlite');
  let time = 1_700_000_000_000;
  const stores = [];
  const workers = [];
  const open = () => {
    const jobs = openJobStore({
      databasePath,
      enterpriseId: 'company-a',
      now: realClock ? Date.now : () => time,
    });
    stores.push(jobs);
    return jobs;
  };
  const worker = (options) => {
    const created = createUnitWorker({
      jobs: open(),
      workerId: `worker-${workers.length}`,
      ...options,
    });
    workers.push(created);
    return created;
  };
  t.after(async () => {
    for (const worker of workers) await worker.stop({ wait: false });
    for (const jobs of stores) jobs.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    open,
    worker,
    advance: (milliseconds) => {
      time += milliseconds;
    },
  };
}

async function until(predicate) {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('The worker did not reach the expected state');
    await delay(10);
  }
}

test('worker resumes a durable queued job and reports progress without exposing its lease token', async (t) => {
  const f = fixture(t);
  const before = f.open();
  const job = before.enqueue({ kind: 'learn', args: { entity: { type: 'company', id: 'a' } } });
  before.close();
  let created = 0;
  let closed = 0;
  const worker = f.worker({
    createUnit: ({ writeGuard }) => {
      created++;
      return {
        executeJob: async (input, { progress }) => {
          assert.equal(input.id, job.id);
          assert.ok(!Object.hasOwn(input, 'token'));
          writeGuard();
          progress({ stage: 'learning', processed: 1 });
          return { learned: 1 };
        },
        close() {
          closed++;
        },
      };
    },
  });
  const [first, duplicate] = await Promise.all([worker.runOnce(), worker.runOnce()]);
  assert.equal(first.id, job.id);
  assert.equal(duplicate.id, job.id);
  assert.equal(first.status, 'succeeded');
  assert.deepEqual(first.result, { learned: 1 });
  assert.deepEqual(first.progress, { processed: 1, stage: 'learning' });
  assert.equal(created, 1);
  assert.equal(closed, 1);
  assert.equal(await worker.runOnce(), null);
});

test('different workers cannot execute overlapping jobs in the same enterprise', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const first = jobs.enqueue({ kind: 'sync' });
  const second = jobs.enqueue({ kind: 'sync' });
  const entered = deferred();
  const finish = deferred();
  const left = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        entered.resolve();
        await finish.promise;
        writeGuard();
        return { owner: 'left' };
      },
      close() {},
    }),
  });
  const right = f.worker({
    createUnit: () => ({
      async executeJob() {
        return { owner: 'right' };
      },
      close() {},
    }),
  });
  const pending = left.runOnce();
  await entered.promise;
  assert.equal(await right.runOnce(), null);
  finish.resolve();
  assert.equal((await pending).id, first.id);
  assert.equal((await right.runOnce()).id, second.id);
});

test('cancellation fences pending knowledge writes and suppresses stale completion', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const job = jobs.enqueue({ kind: 'analyze' });
  const entered = deferred();
  const finish = deferred();
  let writes = 0;
  let closed = false;
  const worker = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        entered.resolve();
        await finish.promise;
        writeGuard();
        writes++;
        return { unsafe: true };
      },
      close() {
        closed = true;
      },
    }),
  });
  const pending = worker.runOnce();
  await entered.promise;
  jobs.cancel(job.id);
  finish.resolve();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(writes, 0);
  assert.equal(closed, true);
  assert.equal(jobs.getJob(job.id).result, null);
});

test('recovered leases reject a late original worker after another worker commits', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const job = jobs.enqueue({ kind: 'sync' });
  const entered = deferred();
  const finish = deferred();
  let oldWrites = 0;
  const old = f.worker({
    leaseMs: 1000,
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        entered.resolve();
        await finish.promise;
        writeGuard();
        oldWrites++;
        return { owner: 'old' };
      },
      close() {},
    }),
  });
  const pending = old.runOnce();
  await entered.promise;
  f.advance(1000);
  const next = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        writeGuard();
        return { owner: 'next' };
      },
      close() {},
    }),
  });
  const completed = await next.runOnce();
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.attempts, 2);
  finish.resolve();
  assert.equal((await pending).status, 'succeeded');
  assert.equal(oldWrites, 0);
  assert.deepEqual(jobs.getJob(job.id).result, { owner: 'next' });
});

test('heartbeat keeps a live long operation leased beyond its original expiration', async (t) => {
  const f = fixture(t, { realClock: true });
  const jobs = f.open();
  const job = jobs.enqueue({ kind: 'sync' });
  const entered = deferred();
  const finish = deferred();
  const worker = f.worker({
    leaseMs: 1000,
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        entered.resolve();
        await finish.promise;
        writeGuard();
        return { processed: 1 };
      },
      close() {},
    }),
  });
  const pending = worker.runOnce();
  await entered.promise;
  const originalExpiry = jobs.getJob(job.id).lease_expires_at;
  await delay(1200);
  assert.ok(jobs.getJob(job.id).lease_expires_at > originalExpiry);
  assert.equal(jobs.claim({ workerId: 'competing' }), null);
  finish.resolve();
  assert.equal((await pending).status, 'succeeded');
});

test('raw execution errors are sanitized and durable retries can later succeed', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const job = jobs.enqueue({ kind: 'sync', maxAttempts: 2 });
  let attempt = 0;
  let closed = 0;
  const worker = f.worker({
    createUnit: () => ({
      async executeJob() {
        if (attempt++ === 0) throw new Error('Authorization: Bearer private-example');
        return { processed: 1 };
      },
      close() {
        closed++;
      },
    }),
  });
  const failed = await worker.runOnce();
  assert.equal(failed.status, 'retry_wait');
  assert.equal(failed.last_error_code, 'JOB_EXECUTION_FAILED');
  assert.ok(!JSON.stringify(jobs.listEvents()).includes('private-example'));
  f.advance(1000);
  assert.equal((await worker.runOnce()).status, 'succeeded');
  assert.equal(jobs.getJob(job.id).attempts, 2);
  assert.equal(closed, 2);
});

test('polling enqueues durable schedules and stop prevents additional dispatch', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  jobs.putSchedule({ id: 'poll-library', kind: 'sync', intervalMs: 1000 });
  let executed = 0;
  const worker = f.worker({
    pollMs: 10,
    createUnit: () => ({
      async executeJob() {
        executed++;
        return { processed: 1 };
      },
      close() {},
    }),
  });
  assert.equal(worker.start(), worker);
  assert.equal(worker.start(), worker);
  await until(() => jobs.listJobs()[0]?.status === 'succeeded');
  assert.equal(executed, 1);
  assert.deepEqual(await worker.stop(), { stopped: true, active: false });
  f.advance(5000);
  await delay(30);
  assert.equal(executed, 1);
  assert.equal(worker.status().running, false);
  assert.equal(await worker.runOnce(), null);
  assert.throws(() => worker.start(), { code: 'JOB_WORKER_STOPPED' });
});

test('immediate shutdown relinquishes ownership and fences late asynchronous work', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const job = jobs.enqueue({ kind: 'sync' });
  const entered = deferred();
  const finish = deferred();
  let signal;
  let writes = 0;
  const worker = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob(_job, context) {
        signal = context.signal;
        entered.resolve();
        await finish.promise;
        writeGuard();
        writes++;
        return {};
      },
      close() {},
    }),
  });
  const pending = worker.runOnce();
  await entered.promise;
  assert.deepEqual(await worker.stop({ wait: false }), { stopped: true, active: true });
  assert.equal(signal.aborted, true);
  assert.equal(jobs.getJob(job.id).status, 'retry_wait');
  assert.equal(jobs.getJob(job.id).last_error_code, 'JOB_WORKER_STOPPED');
  finish.resolve();
  assert.equal((await pending).status, 'retry_wait');
  assert.equal(writes, 0);
  const recovered = jobs.claim({ workerId: 'replacement' });
  assert.equal(recovered.id, job.id);
});

test('graceful shutdown waits for success and a deadline fences stalled units', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  jobs.enqueue({ kind: 'sync' });
  const entered = deferred();
  const finish = deferred();
  const worker = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        entered.resolve();
        await finish.promise;
        writeGuard();
        return { processed: 1 };
      },
      close() {},
    }),
  });
  const pending = worker.runOnce();
  await entered.promise;
  const stopping = worker.stop({ timeoutMs: 1000 });
  finish.resolve();
  assert.equal((await pending).status, 'succeeded');
  assert.deepEqual(await stopping, { stopped: true, active: false });

  const nextJob = jobs.enqueue({ kind: 'sync' });
  const stalled = deferred();
  const started = deferred();
  const next = f.worker({
    createUnit: ({ writeGuard }) => ({
      async executeJob() {
        started.resolve();
        await stalled.promise;
        writeGuard();
        return {};
      },
      close() {},
    }),
  });
  const stalledRun = next.runOnce();
  await started.promise;
  assert.deepEqual(await next.stop({ timeoutMs: 10 }), { stopped: true, active: true });
  assert.equal(jobs.getJob(nextJob.id).last_error_code, 'JOB_WORKER_STOPPED');
  stalled.resolve();
  assert.equal((await stalledRun).status, 'retry_wait');
});

test('invalid completion payloads and failed factory setup remain durable failed attempts', async (t) => {
  const f = fixture(t);
  const jobs = f.open();
  const first = jobs.enqueue({ kind: 'sync', maxAttempts: 1 });
  const resultWorker = f.worker({
    createUnit: () => ({
      async executeJob() {
        return { apiKey: 'private-example' };
      },
      close() {},
    }),
  });
  assert.equal((await resultWorker.runOnce()).last_error_code, 'JOB_INVALID_INPUT');
  assert.equal(jobs.getJob(first.id).status, 'failed');
  assert.equal(jobs.getJob(first.id).result, null);
  const second = jobs.enqueue({ kind: 'sync', maxAttempts: 1 });
  const factoryWorker = f.worker({
    createUnit: () => {
      throw new Error('password=private-example');
    },
  });
  assert.equal((await factoryWorker.runOnce()).status, 'failed');
  assert.equal(jobs.getJob(second.id).last_error_code, 'JOB_EXECUTION_FAILED');
});
