import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { KnowledgeError, requireText } from '../agent/contracts.mjs';

const KINDS = new Set(['sync', 'analyze', 'learn', 'diagnose', 'evaluate']);
const STATUSES = new Set(['queued', 'running', 'retry_wait', 'succeeded', 'failed', 'cancelled']);
const SENSITIVE_KEYS =
  /^(?:authorization|password|secret|api_?key|access_?token|refresh_?token|token|headers|env)$/i;
const HOST_KEYS = /^(?:principal|database_?path|enterprise_?id|actor_?id)$/i;
const MAX_INTERVAL = 365 * 24 * 60 * 60 * 1000;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const invalid = (message) => {
  throw new KnowledgeError('JOB_INVALID_INPUT', message);
};

function integer(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    invalid(`${label} must be an integer between ${minimum} and ${maximum}`);
  return value;
}

function jobKind(value) {
  if (!KINDS.has(value)) invalid('Job kind must be sync, analyze, learn, diagnose or evaluate');
  return value;
}

// Durable requests contain only bounded JSON references and business options.
// Credentials and host identity belong to the process configuration, never jobs.
function json(value, maximum, label, { request = false } = {}) {
  const ancestors = new Set();
  const normalize = (item, depth) => {
    if (depth > 24) invalid(`${label} is too deeply nested`);
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item !== 'object' || ancestors.has(item)) invalid(`${label} must contain JSON data`);
    if (Array.isArray(item)) {
      if (item.length > 1000) invalid(`${label} contains too many array entries`);
      ancestors.add(item);
      const entries = item.map((entry) => normalize(entry, depth + 1));
      ancestors.delete(item);
      return entries;
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(item)))
      invalid(`${label} must contain plain objects`);
    const keys = Object.keys(item).sort();
    if (keys.length > 200) invalid(`${label} contains too many object fields`);
    ancestors.add(item);
    const normalized = Object.create(null);
    for (const key of keys) {
      if (
        SENSITIVE_KEYS.test(key) ||
        (request && HOST_KEYS.test(key)) ||
        ['__proto__', 'constructor', 'prototype'].includes(key)
      )
        invalid(`${label} must not contain credentials or host configuration`);
      normalized[key] = normalize(item[key], depth + 1);
    }
    ancestors.delete(item);
    return normalized;
  };
  const serialized = JSON.stringify(normalize(value, 0));
  if (Buffer.byteLength(serialized, 'utf8') > maximum) invalid(`${label} exceeds its byte limit`);
  return serialized;
}

function argsJSON(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Job args must be a JSON object');
  return json(value, 64 * 1024, 'Job args', { request: true });
}

function code(value, fallback = 'JOB_EXECUTION_FAILED') {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : fallback;
}

function decoded(row, includeToken = false) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    args: JSON.parse(row.args),
    status: row.status,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    idempotency_key: row.idempotency_key,
    created_at: row.created_at,
    updated_at: row.updated_at,
    available_at: row.available_at,
    worker_id: row.worker_id,
    lease_expires_at: row.lease_expires_at,
    result: row.result === null ? null : JSON.parse(row.result),
    progress: row.progress === null ? null : JSON.parse(row.progress),
    last_error_code: row.last_error_code,
    schedule_id: row.schedule_id,
    ...(includeToken && row.token ? { token: row.token } : {}),
  };
}

function decodedSchedule(row) {
  return {
    id: row.id,
    kind: row.kind,
    args: JSON.parse(row.args),
    interval_ms: row.interval_ms,
    enabled: Boolean(row.enabled),
    next_run_at: row.next_run_at,
    max_attempts: row.max_attempts,
    last_job_id: row.last_job_id,
    updated_at: row.updated_at,
  };
}

/**
 * Durable, tenant-scoped queue with a single active worker lease per enterprise.
 * Use assertLease as the core store's synchronous writeGuard, inside its write
 * transaction. The queue never executes tasks and never discovers credentials.
 */
export function openJobStore({ databasePath, enterpriseId, now = Date.now }) {
  requireText(databasePath, 'databasePath', 4096);
  enterpriseId = requireText(enterpriseId, 'enterpriseId', 200);
  if (typeof now !== 'function') invalid('now must be a clock function');
  const clock = () => integer(now(), 'Clock time', 0, Number.MAX_SAFE_INTEGER - MAX_INTERVAL);
  if (databasePath !== ':memory:')
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ':memory:') chmodSync(databasePath, 0o600);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS ku_jobs (
      tenant TEXT NOT NULL, id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, kind TEXT NOT NULL, args TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, available_at INTEGER NOT NULL,
      worker_id TEXT, token TEXT, lease_expires_at INTEGER,
      result TEXT, progress TEXT, last_error_code TEXT, schedule_id TEXT,
      PRIMARY KEY (tenant,id), UNIQUE (tenant,idempotency_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ku_one_running_job ON ku_jobs(tenant) WHERE status='running';
    CREATE INDEX IF NOT EXISTS ku_jobs_ready ON ku_jobs(tenant,status,available_at,created_at);
    CREATE TABLE IF NOT EXISTS ku_schedules (
      tenant TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, args TEXT NOT NULL,
      interval_ms INTEGER NOT NULL, enabled INTEGER NOT NULL, next_run_at INTEGER NOT NULL,
      max_attempts INTEGER NOT NULL, last_job_id TEXT, updated_at INTEGER NOT NULL,
      generation TEXT NOT NULL,
      PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ku_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL,
      job_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at INTEGER NOT NULL,
      details TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ku_job_events_scope ON ku_job_events(tenant,job_id,id);
  `);
  let closed = false;
  let inTransaction = false;
  const assertOpen = () => {
    if (closed) throw new KnowledgeError('JOB_STORE_CLOSED', 'The job store is closed');
  };
  function transaction(operation) {
    assertOpen();
    if (inTransaction) return operation();
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      inTransaction = false;
    }
  }
  function row(id) {
    assertOpen();
    requireText(id, 'job id', 200);
    const found = db.prepare('SELECT * FROM ku_jobs WHERE tenant=? AND id=?').get(enterpriseId, id);
    if (!found) throw new KnowledgeError('JOB_NOT_FOUND', 'Job not found in this enterprise');
    return found;
  }
  function event(id, type, details = {}) {
    db.prepare(
      'INSERT INTO ku_job_events (tenant,job_id,event_type,occurred_at,details) VALUES (?,?,?,?,?)',
    ).run(enterpriseId, id, type, clock(), JSON.stringify(details));
  }
  function enqueueInternal({ kind, args, idempotencyKey, maxAttempts, scheduleId = null }) {
    const fingerprint = hash(JSON.stringify([kind, args, maxAttempts]));
    const previous = db
      .prepare('SELECT * FROM ku_jobs WHERE tenant=? AND idempotency_key=?')
      .get(enterpriseId, idempotencyKey);
    if (previous) {
      if (previous.request_hash !== fingerprint)
        throw new KnowledgeError(
          'JOB_IDEMPOTENCY_CONFLICT',
          'This idempotency key belongs to another request',
        );
      return decoded(previous);
    }
    const time = clock();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO ku_jobs (
      tenant,id,idempotency_key,request_hash,kind,args,status,attempts,max_attempts,
      created_at,updated_at,available_at,schedule_id
    ) VALUES (?,?,?,?,?,?,'queued',0,?,?,?,?,?)`,
    ).run(
      enterpriseId,
      id,
      idempotencyKey,
      fingerprint,
      kind,
      args,
      maxAttempts,
      time,
      time,
      time,
      scheduleId,
    );
    event(id, 'enqueued', { kind, schedule_id: scheduleId });
    return decoded(row(id));
  }
  function enqueue({ kind, args = {}, idempotencyKey = randomUUID(), maxAttempts = 3 } = {}) {
    jobKind(kind);
    const serializedArgs = argsJSON(args);
    idempotencyKey = requireText(idempotencyKey, 'idempotencyKey', 200);
    if (idempotencyKey.startsWith('_schedule:')) invalid('This idempotency namespace is reserved');
    integer(maxAttempts, 'maxAttempts', 1, 10);
    return transaction(() =>
      enqueueInternal({ kind, args: serializedArgs, idempotencyKey, maxAttempts }),
    );
  }
  function recover(time) {
    const expired = db
      .prepare("SELECT * FROM ku_jobs WHERE tenant=? AND status='running' AND lease_expires_at<=?")
      .all(enterpriseId, time);
    for (const job of expired) {
      const status = job.attempts >= job.max_attempts ? 'failed' : 'queued';
      db.prepare(
        `UPDATE ku_jobs SET status=?,updated_at=?,available_at=?,worker_id=NULL,
        token=NULL,lease_expires_at=NULL,last_error_code='JOB_LEASE_EXPIRED'
        WHERE tenant=? AND id=?`,
      ).run(status, time, time, enterpriseId, job.id);
      event(job.id, 'lease_expired', { status, attempts: job.attempts });
    }
  }
  function claim({ workerId, leaseMs = 60_000 } = {}) {
    workerId = requireText(workerId, 'workerId', 200);
    integer(leaseMs, 'leaseMs', 1000, 600_000);
    return transaction(() => {
      const time = clock();
      recover(time);
      const running = db
        .prepare("SELECT 1 FROM ku_jobs WHERE tenant=? AND status='running'")
        .get(enterpriseId);
      if (running) return null;
      const next = db
        .prepare(
          `SELECT id FROM ku_jobs WHERE tenant=?
        AND status IN ('queued','retry_wait') AND available_at<=?
        ORDER BY created_at,rowid LIMIT 1`,
        )
        .get(enterpriseId, time);
      if (!next) return null;
      const token = randomUUID();
      db.prepare(
        `UPDATE ku_jobs SET status='running',attempts=attempts+1,updated_at=?,worker_id=?,
        token=?,lease_expires_at=?,progress=NULL WHERE tenant=? AND id=?`,
      ).run(time, workerId, token, time + leaseMs, enterpriseId, next.id);
      event(next.id, 'claimed', { worker_id: workerId, lease_expires_at: time + leaseMs });
      return decoded(row(next.id), true);
    });
  }
  function assertLease({ id, token } = {}) {
    requireText(token, 'lease token', 200);
    const current = row(id);
    if (
      current.status !== 'running' ||
      current.token !== token ||
      current.lease_expires_at <= clock()
    )
      throw new KnowledgeError('JOB_LEASE_LOST', 'This worker no longer owns the active job lease');
    return decoded(current);
  }
  function renew({ id, token, leaseMs = 60_000 } = {}) {
    integer(leaseMs, 'leaseMs', 1000, 600_000);
    return transaction(() => {
      assertLease({ id, token });
      const time = clock();
      db.prepare('UPDATE ku_jobs SET lease_expires_at=?,updated_at=? WHERE tenant=? AND id=?').run(
        time + leaseMs,
        time,
        enterpriseId,
        id,
      );
      return { id, token, lease_expires_at: time + leaseMs };
    });
  }
  function complete({ id, token, result = {} } = {}) {
    const serialized = json(result, 256 * 1024, 'Job result');
    return transaction(() => {
      assertLease({ id, token });
      db.prepare(
        `UPDATE ku_jobs SET status='succeeded',updated_at=?,result=?,worker_id=NULL,
        token=NULL,lease_expires_at=NULL,last_error_code=NULL WHERE tenant=? AND id=?`,
      ).run(clock(), serialized, enterpriseId, id);
      event(id, 'succeeded');
      return decoded(row(id));
    });
  }
  function fail({ id, token, errorCode, retryDelayMs } = {}) {
    if (retryDelayMs !== undefined) integer(retryDelayMs, 'retryDelayMs', 0, 86_400_000);
    const safeError = code(errorCode);
    return transaction(() => {
      const current = assertLease({ id, token });
      const time = clock();
      const status = current.attempts < current.max_attempts ? 'retry_wait' : 'failed';
      const delay = retryDelayMs ?? Math.min(300_000, 1000 * 2 ** (current.attempts - 1));
      db.prepare(
        `UPDATE ku_jobs SET status=?,updated_at=?,available_at=?,last_error_code=?,
        worker_id=NULL,token=NULL,lease_expires_at=NULL WHERE tenant=? AND id=?`,
      ).run(status, time, time + delay, safeError, enterpriseId, id);
      event(id, 'failed_attempt', { status, error_code: safeError, attempts: current.attempts });
      return decoded(row(id));
    });
  }
  function cancel(id) {
    return transaction(() => {
      const current = row(id);
      if (current.status === 'cancelled') return decoded(current);
      if (!['queued', 'retry_wait', 'running'].includes(current.status))
        throw new KnowledgeError('JOB_NOT_CANCELLABLE', 'Only unfinished jobs can be cancelled');
      db.prepare(
        `UPDATE ku_jobs SET status='cancelled',updated_at=?,worker_id=NULL,token=NULL,
        lease_expires_at=NULL WHERE tenant=? AND id=?`,
      ).run(clock(), enterpriseId, id);
      event(id, 'cancelled');
      return decoded(row(id));
    });
  }
  function retry(id) {
    return transaction(() => {
      const current = row(id);
      if (!['failed', 'cancelled'].includes(current.status))
        throw new KnowledgeError(
          'JOB_NOT_RETRYABLE',
          'Only failed or cancelled jobs can be retried manually',
        );
      const time = clock();
      db.prepare(
        `UPDATE ku_jobs SET status='queued',attempts=0,available_at=?,updated_at=?,
        worker_id=NULL,token=NULL,lease_expires_at=NULL,result=NULL,progress=NULL,last_error_code=NULL
        WHERE tenant=? AND id=?`,
      ).run(time, time, enterpriseId, id);
      event(id, 'retried');
      return decoded(row(id));
    });
  }
  function updateProgress({ id, token, progress } = {}) {
    const serialized = json(progress, 16 * 1024, 'Job progress');
    return transaction(() => {
      assertLease({ id, token });
      db.prepare('UPDATE ku_jobs SET progress=?,updated_at=? WHERE tenant=? AND id=?').run(
        serialized,
        clock(),
        enterpriseId,
        id,
      );
      event(id, 'progress', { progress: JSON.parse(serialized) });
      return decoded(row(id));
    });
  }
  function listJobs({ limit = 100, status } = {}) {
    assertOpen();
    integer(limit, 'limit', 1, 500);
    if (status !== undefined && !STATUSES.has(status)) invalid('Invalid job status');
    const selected =
      status === undefined
        ? db
            .prepare(
              'SELECT * FROM ku_jobs WHERE tenant=? ORDER BY created_at DESC,rowid DESC LIMIT ?',
            )
            .all(enterpriseId, limit)
        : db
            .prepare(
              'SELECT * FROM ku_jobs WHERE tenant=? AND status=? ORDER BY created_at DESC,rowid DESC LIMIT ?',
            )
            .all(enterpriseId, status, limit);
    return selected.map((entry) => decoded(entry));
  }
  function listEvents({ jobId, limit = 100 } = {}) {
    assertOpen();
    integer(limit, 'limit', 1, 500);
    if (jobId !== undefined) row(jobId);
    const events =
      jobId === undefined
        ? db
            .prepare('SELECT * FROM ku_job_events WHERE tenant=? ORDER BY id DESC LIMIT ?')
            .all(enterpriseId, limit)
        : db
            .prepare(
              'SELECT * FROM ku_job_events WHERE tenant=? AND job_id=? ORDER BY id DESC LIMIT ?',
            )
            .all(enterpriseId, jobId, limit);
    return events.reverse().map((entry) => ({
      id: entry.id,
      job_id: entry.job_id,
      type: entry.event_type,
      occurred_at: entry.occurred_at,
      details: JSON.parse(entry.details),
    }));
  }
  function counts() {
    assertOpen();
    const result = Object.fromEntries([...STATUSES].map((status) => [status, 0]));
    for (const entry of db
      .prepare('SELECT status,COUNT(*) AS count FROM ku_jobs WHERE tenant=? GROUP BY status')
      .all(enterpriseId)) {
      result[entry.status] = entry.count;
    }
    return result;
  }
  function putSchedule({ id, kind, args = {}, intervalMs, enabled = true, maxAttempts = 3 } = {}) {
    id = requireText(id, 'schedule id', 200);
    jobKind(kind);
    const serialized = argsJSON(args);
    integer(intervalMs, 'intervalMs', 1000, MAX_INTERVAL);
    integer(maxAttempts, 'maxAttempts', 1, 10);
    if (typeof enabled !== 'boolean') invalid('enabled must be a boolean');
    return transaction(() => {
      const old = db
        .prepare('SELECT * FROM ku_schedules WHERE tenant=? AND id=?')
        .get(enterpriseId, id);
      if (
        old &&
        old.kind === kind &&
        old.args === serialized &&
        old.interval_ms === intervalMs &&
        Boolean(old.enabled) === enabled &&
        old.max_attempts === maxAttempts
      )
        return decodedSchedule(old);
      const time = clock();
      db.prepare(
        `INSERT INTO ku_schedules
        (tenant,id,kind,args,interval_ms,enabled,next_run_at,max_attempts,last_job_id,updated_at,generation)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO UPDATE SET
        kind=excluded.kind,args=excluded.args,interval_ms=excluded.interval_ms,enabled=excluded.enabled,
        next_run_at=excluded.next_run_at,max_attempts=excluded.max_attempts,
        updated_at=excluded.updated_at,generation=excluded.generation`,
      ).run(
        enterpriseId,
        id,
        kind,
        serialized,
        intervalMs,
        Number(enabled),
        enabled ? time : (old?.next_run_at ?? time),
        maxAttempts,
        old?.last_job_id ?? null,
        time,
        randomUUID(),
      );
      return decodedSchedule(
        db.prepare('SELECT * FROM ku_schedules WHERE tenant=? AND id=?').get(enterpriseId, id),
      );
    });
  }
  function listSchedules() {
    assertOpen();
    return db
      .prepare('SELECT * FROM ku_schedules WHERE tenant=? ORDER BY id')
      .all(enterpriseId)
      .map(decodedSchedule);
  }
  function removeSchedule(id) {
    requireText(id, 'schedule id', 200);
    return transaction(() => ({
      removed:
        db.prepare('DELETE FROM ku_schedules WHERE tenant=? AND id=?').run(enterpriseId, id)
          .changes > 0,
    }));
  }
  function enqueueDue({ limit = 20 } = {}) {
    integer(limit, 'limit', 1, 100);
    return transaction(() => {
      const time = clock();
      const due = db
        .prepare(
          `SELECT * FROM ku_schedules WHERE tenant=? AND enabled=1
        AND next_run_at<=? ORDER BY next_run_at,id LIMIT ?`,
        )
        .all(enterpriseId, time, limit);
      const enqueued = [];
      for (const schedule of due) {
        // Coalesce missed ticks and avoid a backlog when a previous tick is slow.
        const outstanding = db
          .prepare(
            `SELECT id FROM ku_jobs WHERE tenant=? AND schedule_id=?
          AND status IN ('queued','running','retry_wait') LIMIT 1`,
          )
          .get(enterpriseId, schedule.id);
        const job = outstanding
          ? null
          : enqueueInternal({
              kind: schedule.kind,
              args: schedule.args,
              idempotencyKey:
                '_schedule:' +
                hash(JSON.stringify([schedule.id, schedule.generation, schedule.next_run_at])),
              maxAttempts: schedule.max_attempts,
              scheduleId: schedule.id,
            });
        db.prepare(
          'UPDATE ku_schedules SET next_run_at=?,last_job_id=?,updated_at=? WHERE tenant=? AND id=?',
        ).run(
          time + schedule.interval_ms,
          job?.id ?? outstanding.id,
          time,
          enterpriseId,
          schedule.id,
        );
        if (job) enqueued.push(job);
      }
      return enqueued;
    });
  }
  return {
    enqueue,
    getJob: (id) => decoded(row(id)),
    listJobs,
    claim,
    renew,
    assertLease,
    complete,
    fail,
    cancel,
    retry,
    updateProgress,
    listEvents,
    counts,
    putSchedule,
    listSchedules,
    removeSchedule,
    enqueueDue,
    close() {
      if (!closed) {
        db.close();
        closed = true;
      }
    },
  };
}
