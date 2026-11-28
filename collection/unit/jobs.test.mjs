import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openJobStore } from './jobs.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-jobs-'));
  const databasePath = join(directory, 'private', 'knowledge.sqlite');
  let time = 1_700_000_000_000;
  const stores = [];
  const open = (enterpriseId = 'enterprise-a') => {
    const store = openJobStore({ databasePath, enterpriseId, now: () => time });
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    open,
    databasePath,
    advance: (milliseconds) => {
      time += milliseconds;
    },
  };
}

test('durable queue resumes after restart and claims the oldest eligible job first', (t) => {
  const f = fixture(t);
  let store = f.open();
  const first = store.enqueue({ kind: 'sync', args: { full: true }, idempotencyKey: 'first' });
  f.advance(1);
  const second = store.enqueue({ kind: 'learn', args: { entity: { type: 'product', id: 'A' } } });
  store.close();
  store = f.open();
  assert.equal(store.listJobs().length, 2);
  const claimed = store.claim({ workerId: 'worker-after-restart' });
  assert.equal(claimed.id, first.id);
  assert.equal(claimed.attempts, 1);
  assert.ok(claimed.token);
  assert.ok(!Object.hasOwn(store.getJob(first.id), 'token'));
  assert.equal(store.claim({ workerId: 'same-worker' }), null);
  const finished = store.complete({
    id: claimed.id,
    token: claimed.token,
    result: { processed: 2 },
  });
  assert.equal(finished.status, 'succeeded');
  assert.deepEqual(finished.result, { processed: 2 });
  assert.equal(store.claim({ workerId: 'next-worker' }).id, second.id);
  assert.equal(statSync(f.databasePath).mode & 0o777, 0o600);
});

test('two SQLite connections cannot run different jobs for the same enterprise together', (t) => {
  const f = fixture(t);
  const left = f.open();
  const right = f.open();
  const first = left.enqueue({ kind: 'sync' });
  const second = right.enqueue({ kind: 'learn' });
  const owner = left.claim({ workerId: 'left' });
  assert.equal(owner.id, first.id);
  assert.equal(right.claim({ workerId: 'right' }), null);
  right.renew({ id: owner.id, token: owner.token, leaseMs: 10_000 });
  left.complete({ id: owner.id, token: owner.token });
  assert.equal(right.claim({ workerId: 'right' }).id, second.id);
});

test('expired workers are fenced before and after automatic lease recovery', (t) => {
  const f = fixture(t);
  const left = f.open();
  const right = f.open();
  left.enqueue({ kind: 'sync', maxAttempts: 2 });
  const old = left.claim({ workerId: 'old', leaseMs: 1000 });
  f.advance(1000);
  assert.throws(() => left.assertLease({ id: old.id, token: old.token }), {
    code: 'JOB_LEASE_LOST',
  });
  assert.throws(() => left.renew({ id: old.id, token: old.token }), { code: 'JOB_LEASE_LOST' });
  const replacement = right.claim({ workerId: 'replacement', leaseMs: 1000 });
  assert.equal(replacement.id, old.id);
  assert.notEqual(replacement.token, old.token);
  assert.equal(replacement.attempts, 2);
  assert.throws(() => left.complete({ id: old.id, token: old.token }), { code: 'JOB_LEASE_LOST' });
  assert.throws(() => left.fail({ id: old.id, token: old.token }), { code: 'JOB_LEASE_LOST' });
  f.advance(1000);
  assert.equal(left.claim({ workerId: 'last' }), null);
  assert.equal(left.getJob(old.id).status, 'failed');
  assert.equal(left.getJob(old.id).last_error_code, 'JOB_LEASE_EXPIRED');
});

test('cancellation invalidates a live worker and manual retry receives a fresh token', (t) => {
  const f = fixture(t);
  const store = f.open();
  const job = store.enqueue({ kind: 'analyze', args: { source_id: 'source', revision: '1' } });
  const old = store.claim({ workerId: 'worker' });
  store.updateProgress({
    id: job.id,
    token: old.token,
    progress: { stage: 'parsing', processed: 0 },
  });
  assert.equal(store.getJob(job.id).progress.stage, 'parsing');
  assert.deepEqual(store.listEvents({ jobId: job.id }).at(-1).details, {
    progress: { processed: 0, stage: 'parsing' },
  });
  assert.equal(store.cancel(job.id).status, 'cancelled');
  assert.equal(store.cancel(job.id).status, 'cancelled');
  assert.throws(() => store.assertLease({ id: job.id, token: old.token }), {
    code: 'JOB_LEASE_LOST',
  });
  assert.throws(() => store.updateProgress({ id: job.id, token: old.token, progress: {} }), {
    code: 'JOB_LEASE_LOST',
  });
  assert.equal(store.retry(job.id).attempts, 0);
  const current = store.claim({ workerId: 'worker' });
  assert.notEqual(current.token, old.token);
  assert.equal(current.progress, null);
  store.complete({ id: current.id, token: current.token });
  assert.throws(() => store.retry(job.id), { code: 'JOB_NOT_RETRYABLE' });
  assert.throws(() => store.cancel(job.id), { code: 'JOB_NOT_CANCELLABLE' });
  assert.deepEqual(
    store.listEvents({ jobId: job.id }).map((event) => event.type),
    ['enqueued', 'claimed', 'progress', 'cancelled', 'retried', 'claimed', 'succeeded'],
  );
});

test('idempotency is durable and compares canonical request content', (t) => {
  const f = fixture(t);
  let store = f.open();
  const first = store.enqueue({ kind: 'sync', args: { b: 2, a: [1] }, idempotencyKey: 'repeat' });
  store.close();
  store = f.open();
  assert.equal(
    store.enqueue({ kind: 'sync', args: { a: [1], b: 2 }, idempotencyKey: 'repeat' }).id,
    first.id,
  );
  assert.throws(
    () => store.enqueue({ kind: 'learn', args: { a: [1], b: 2 }, idempotencyKey: 'repeat' }),
    {
      code: 'JOB_IDEMPOTENCY_CONFLICT',
    },
  );
  assert.throws(() => store.enqueue({ kind: 'sync', args: { b: 3 }, idempotencyKey: 'repeat' }), {
    code: 'JOB_IDEMPOTENCY_CONFLICT',
  });
  assert.throws(
    () =>
      store.enqueue({
        kind: 'sync',
        args: { a: [1], b: 2 },
        idempotencyKey: 'repeat',
        maxAttempts: 2,
      }),
    {
      code: 'JOB_IDEMPOTENCY_CONFLICT',
    },
  );
  assert.equal(store.listJobs().length, 1);
});

test('failed attempts back off and stop at the configured attempt limit', (t) => {
  const f = fixture(t);
  const store = f.open();
  const job = store.enqueue({ kind: 'sync', maxAttempts: 2 });
  const first = store.claim({ workerId: 'worker' });
  const waiting = store.fail({
    id: first.id,
    token: first.token,
    errorCode: 'LIBRARY_UNAVAILABLE',
  });
  assert.equal(waiting.status, 'retry_wait');
  assert.equal(store.claim({ workerId: 'worker' }), null);
  f.advance(1000);
  const second = store.claim({ workerId: 'worker' });
  assert.equal(second.id, job.id);
  assert.equal(second.attempts, 2);
  assert.equal(
    store.fail({ id: second.id, token: second.token, errorCode: 'password=do-not-store' }).status,
    'failed',
  );
  assert.equal(store.getJob(job.id).last_error_code, 'JOB_EXECUTION_FAILED');
  assert.ok(!JSON.stringify(store.listEvents({ jobId: job.id })).includes('do-not-store'));
  f.advance(1_000_000);
  assert.equal(store.claim({ workerId: 'worker' }), null);
});

test('tenant isolation covers jobs, leases, events, idempotency and schedules', (t) => {
  const f = fixture(t);
  const first = f.open('a');
  const second = f.open('b');
  const a = first.enqueue({ kind: 'sync', idempotencyKey: 'same' });
  const b = second.enqueue({ kind: 'sync', idempotencyKey: 'same' });
  assert.notEqual(a.id, b.id);
  assert.equal(first.listJobs().length, 1);
  assert.equal(second.listJobs().length, 1);
  assert.throws(() => second.getJob(a.id), { code: 'JOB_NOT_FOUND' });
  assert.throws(() => second.cancel(a.id), { code: 'JOB_NOT_FOUND' });
  assert.throws(() => second.listEvents({ jobId: a.id }), { code: 'JOB_NOT_FOUND' });
  const owner = first.claim({ workerId: 'same-worker' });
  assert.ok(second.claim({ workerId: 'same-worker' }));
  assert.throws(() => second.assertLease({ id: a.id, token: owner.token }), {
    code: 'JOB_NOT_FOUND',
  });
  first.putSchedule({ id: 'poll', kind: 'sync', intervalMs: 1000 });
  assert.deepEqual(second.listSchedules(), []);
  assert.deepEqual(second.removeSchedule('poll'), { removed: false });
  assert.equal(first.listSchedules().length, 1);
});

test('schedules persist and concurrent due checks enqueue only one job per tick', (t) => {
  const f = fixture(t);
  let store = f.open();
  const schedule = { id: 'library-poll', kind: 'sync', args: { scope: 'all' }, intervalMs: 5000 };
  store.putSchedule(schedule);
  store.close();
  store = f.open();
  const other = f.open();
  const [first] = store.enqueueDue();
  assert.ok(first);
  assert.deepEqual(other.enqueueDue(), []);
  assert.equal(other.getJob(first.id).schedule_id, 'library-poll');
  f.advance(20_000);
  assert.deepEqual(other.enqueueDue(), [], 'Missed ticks coalesce while a job is outstanding');
  assert.equal(store.listJobs().length, 1);
  const owner = store.claim({ workerId: 'worker' });
  store.complete({ id: owner.id, token: owner.token });
  f.advance(5000);
  const [next] = other.enqueueDue();
  assert.ok(next);
  assert.notEqual(next.id, first.id);
  assert.equal(other.listSchedules()[0].last_job_id, next.id);
});

test('updating an identical schedule preserves its cadence and disabling stops future ticks', (t) => {
  const f = fixture(t);
  const store = f.open();
  const schedule = { id: 'poll', kind: 'sync', intervalMs: 1000 };
  store.putSchedule(schedule);
  const [job] = store.enqueueDue();
  const next = store.listSchedules()[0].next_run_at;
  f.advance(300);
  assert.equal(store.putSchedule(schedule).next_run_at, next);
  store.cancel(job.id);
  store.putSchedule({ ...schedule, enabled: false });
  f.advance(5000);
  assert.deepEqual(store.enqueueDue(), []);
  store.putSchedule({ ...schedule, enabled: true });
  assert.equal(store.enqueueDue().length, 1);
  assert.deepEqual(store.removeSchedule('poll'), { removed: true });
  assert.deepEqual(store.removeSchedule('poll'), { removed: false });
});

test('recreating a schedule at the same instant receives a distinct durable tick', (t) => {
  const f = fixture(t);
  const store = f.open();
  const schedule = { id: 'poll', kind: 'sync', intervalMs: 1000 };
  store.putSchedule(schedule);
  const [old] = store.enqueueDue();
  store.cancel(old.id);
  store.removeSchedule('poll');
  store.putSchedule(schedule);
  const [fresh] = store.enqueueDue();
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.status, 'queued');
});

test('bounded queue inputs reject credentials, host configuration and invalid payloads before persistence', (t) => {
  const f = fixture(t);
  const store = f.open();
  const cyclic = {};
  cyclic.self = cyclic;
  for (const args of [
    null,
    [],
    { apiKey: 'secret' },
    { nested: { Authorization: 'Bearer secret' } },
    { principal: { actorId: 'x' } },
    { data: 'x'.repeat(65 * 1024) },
    { list: Array(1001).fill(0) },
    { bad: Infinity },
    { bad: undefined },
    cyclic,
  ]) {
    assert.throws(() => store.enqueue({ kind: 'sync', args }), { code: 'JOB_INVALID_INPUT' });
  }
  for (const request of [
    { kind: 'review' },
    { kind: 'sync', maxAttempts: 0 },
    { kind: 'sync', maxAttempts: 11 },
    { kind: 'sync', idempotencyKey: '_schedule:fake' },
  ])
    assert.throws(() => store.enqueue(request), { code: 'JOB_INVALID_INPUT' });
  assert.throws(() => store.claim({ workerId: 'w', leaseMs: 999 }), { code: 'JOB_INVALID_INPUT' });
  assert.throws(() => store.putSchedule({ id: 'poll', kind: 'sync', intervalMs: 999 }), {
    code: 'JOB_INVALID_INPUT',
  });
  assert.equal(store.listJobs().length, 0);
});

test('job progress and result are bounded and cannot persist credentials', (t) => {
  const f = fixture(t);
  const store = f.open();
  store.enqueue({ kind: 'sync' });
  const job = store.claim({ workerId: 'worker' });
  assert.throws(
    () => store.updateProgress({ id: job.id, token: job.token, progress: { secret: 'x' } }),
    { code: 'JOB_INVALID_INPUT' },
  );
  assert.throws(
    () => store.updateProgress({ id: job.id, token: job.token, progress: 'x'.repeat(17 * 1024) }),
    { code: 'JOB_INVALID_INPUT' },
  );
  assert.throws(
    () => store.complete({ id: job.id, token: job.token, result: 'x'.repeat(257 * 1024) }),
    { code: 'JOB_INVALID_INPUT' },
  );
  assert.equal(store.getJob(job.id).status, 'running');
  store.complete({
    id: job.id,
    token: job.token,
    result: { processed: 3, enterprise_id: 'enterprise-a' },
  });
  assert.equal(store.getJob(job.id).result.enterprise_id, 'enterprise-a');
});

test('aggregate counts include old jobs beyond the public list limit and remain tenant scoped', (t) => {
  const f = fixture(t);
  const store = f.open();
  const old = store.enqueue({ kind: 'sync', maxAttempts: 1 });
  const owned = store.claim({ workerId: 'worker' });
  store.fail({ id: old.id, token: owned.token, errorCode: 'SOURCE_UNAVAILABLE' });
  for (let index = 0; index < 500; index++) store.enqueue({ kind: 'sync' });
  assert.ok(store.listJobs({ limit: 500 }).every((job) => job.id !== old.id));
  assert.deepEqual(store.counts(), {
    queued: 500,
    running: 0,
    retry_wait: 0,
    succeeded: 0,
    failed: 1,
    cancelled: 0,
  });
  assert.deepEqual(f.open('another-enterprise').counts(), {
    queued: 0,
    running: 0,
    retry_wait: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
  });
});
