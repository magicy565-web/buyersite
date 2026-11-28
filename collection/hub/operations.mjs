import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  chmodSync,
  rmSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  constants,
  statSync,
  openSync,
  readSync,
  closeSync,
  existsSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { entityKey, text, integer } from './knowledge.mjs';
const hash = (s) => createHash('sha256').update(s).digest('hex');
function fileHash(path) {
  const fd = openSync(path, 'r');
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let n;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0)
      digest.update(buffer.subarray(0, n));
    return digest.digest('hex');
  } finally {
    closeSync(fd);
  }
}
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const day = (now) => new Date(now()).toISOString().slice(0, 10);

// Same private database as the knowledge unit; no copied facts in the demand queue.
export function openHubOperations({
  databasePath,
  enterpriseId,
  actorId,
  unit,
  jobs,
  dailyLearn = 5,
  dailyEmbed = 20,
  now = Date.now,
}) {
  text(enterpriseId, 200);
  text(actorId, 200);
  integer(dailyLearn, 0, 100);
  integer(dailyEmbed, 0, 1000);
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ':memory:') chmodSync(databasePath, 0o600);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS kh_demands(tenant TEXT NOT NULL,id TEXT NOT NULL,actor TEXT NOT NULL,entity TEXT NOT NULL,field TEXT NOT NULL,question TEXT NOT NULL,priority INTEGER NOT NULL,status TEXT NOT NULL,job_key TEXT,job_id TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(tenant,id));
    CREATE INDEX IF NOT EXISTS kh_pending ON kh_demands(tenant,status,priority,created);
    CREATE TABLE IF NOT EXISTS kh_dispatch(tenant TEXT NOT NULL,day TEXT NOT NULL,entity TEXT NOT NULL,job_key TEXT NOT NULL,PRIMARY KEY(tenant,day,entity));
    CREATE TABLE IF NOT EXISTS kh_budget(tenant TEXT NOT NULL,day TEXT NOT NULL,kind TEXT NOT NULL,count INTEGER NOT NULL,PRIMARY KEY(tenant,day,kind));`);
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  const get = (id) =>
    db.prepare('SELECT * FROM kh_demands WHERE tenant=? AND id=?').get(enterpriseId, id);
  const publicRow = (row) => {
    if (!row) fail('DEMAND_NOT_FOUND');
    const data = { ...row };
    delete data.tenant;
    delete data.actor;
    delete data.job_key;
    return data;
  };
  function request({ request_id, entity, field, question, priority = 5 } = {}) {
    request_id = text(request_id, 150);
    entity = entityKey(entity);
    field = text(field, 200);
    question = text(question, 1000);
    integer(priority, 1, 10);
    if (
      !/^(company|product)\.[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(field) ||
      !field.startsWith(entity.split(':')[0] + '.')
    )
      fail('INVALID_FIELD');
    if (!unit.entities().some((e) => `${e.type}:${e.id}` === entity)) fail('UNKNOWN_ENTITY');
    const id = hash(JSON.stringify([enterpriseId, actorId, request_id]));
    return tx(() => {
      const old = get(id);
      if (old) {
        if (
          old.entity !== entity ||
          old.field !== field ||
          old.question !== question ||
          old.priority !== priority
        )
          fail('REQUEST_ID_CONFLICT');
        return publicRow(old);
      }
      if (
        db.prepare('SELECT COUNT(*) AS n FROM kh_demands WHERE tenant=?').get(enterpriseId).n >=
        10000
      )
        fail('DEMAND_CAPACITY');
      db.prepare("INSERT INTO kh_demands VALUES(?,?,?,?,?,?,?,'pending',NULL,NULL,?,?)").run(
        enterpriseId,
        id,
        actorId,
        entity,
        field,
        question,
        priority,
        now(),
        now(),
      );
      return publicRow(get(id));
    });
  }
  function status({ id } = {}) {
    const row = get(text(id, 64));
    if (!row || row.actor !== actorId) fail('DEMAND_NOT_FOUND');
    return { ...publicRow(row), current_evidence_available: hasField(row) };
  }
  function list() {
    return db
      .prepare(
        'SELECT * FROM kh_demands WHERE tenant=? AND actor=? ORDER BY created DESC,id LIMIT 100',
      )
      .all(enterpriseId, actorId)
      .map(publicRow);
  }
  const budget = (kind, date) =>
    db
      .prepare('SELECT count FROM kh_budget WHERE tenant=? AND day=? AND kind=?')
      .get(enterpriseId, date, kind)?.count ?? 0;
  function reserve(kind, cap, date) {
    if (budget(kind, date) >= cap) return false;
    db.prepare(
      'INSERT INTO kh_budget VALUES(?,?,?,1) ON CONFLICT(tenant,day,kind) DO UPDATE SET count=count+1',
    ).run(enterpriseId, date, kind);
    return true;
  }
  function reserveEmbedding() {
    return tx(() => {
      if (!reserve('embedding_attempt', dailyEmbed, day(now))) fail('EMBEDDING_BUDGET_EXHAUSTED');
    });
  }
  function setStatus(id, status, jobKey = null, jobId = null) {
    db.prepare(
      'UPDATE kh_demands SET status=?,job_key=?,job_id=?,updated=? WHERE tenant=? AND id=?',
    ).run(status, jobKey, jobId, now(), enterpriseId, id);
  }
  function hasField(row) {
    const s = unit.consumerKnowledge(row.entity);
    return s.facts.some(
      (f) => f.field === row.field && Array.isArray(f.evidence) && f.evidence.length,
    );
  }
  // Host opt-in, deterministic gap discovery; never invent a question or auto-confirm a fact.
  function discover({ limit = 10 } = {}) {
    integer(limit, 1, 20);
    const candidates = unit
      .entities()
      .slice(0, 20)
      .flatMap((e) => {
        const entity = `${e.type}:${e.id}`;
        return unit
          .questions(entity, { limit: 10 })
          .questions.filter(
            (q) =>
              q.reason === 'missing' &&
              typeof q.field === 'string' &&
              q.field.startsWith(e.type + '.') &&
              typeof q.question === 'string' &&
              q.question.length <= 1000,
          )
          .map((q) => ({
            entity,
            field: q.field,
            question: q.question,
            priority: Math.max(1, Math.min(10, Math.ceil((q.priority || 0) / 10))),
            request_id: `auto:${hash(JSON.stringify([entity, q.id, q.field, q.question, q.priority]))}`,
          }));
      })
      .sort((a, b) => b.priority - a.priority || a.request_id.localeCompare(b.request_id));
    // Repeated planning must progress past the first page of existing demands.
    // request() remains the transactional idempotency boundary if another planner
    // creates one between this bounded scan and the write.
    const unseen = [],
      existing = [];
    for (const candidate of candidates) {
      const id = hash(JSON.stringify([enterpriseId, actorId, candidate.request_id]));
      (get(id) ? existing : unseen).push(candidate);
    }
    return [...unseen, ...existing].slice(0, limit).map(request);
  }
  // Bounded deterministic decisions: never execute the requesting Agent's text as a command.
  function tick({ limit = 10 } = {}) {
    integer(limit, 1, 50);
    const admissionRows = db
      .prepare(
        "SELECT * FROM kh_demands WHERE tenant=? AND status IN ('reserved','pending') ORDER BY CASE status WHEN 'reserved' THEN 0 ELSE 1 END,priority DESC,created,id LIMIT ?",
      )
      .all(enterpriseId, limit);
    // Budget-blocked pending work must not hide already dispatched completions.
    // Polling has its own bounded phase and rotates still-running jobs.
    const dispatchedRows = db
      .prepare(
        "SELECT * FROM kh_demands WHERE tenant=? AND status='dispatched' ORDER BY updated,id LIMIT ?",
      )
      .all(enterpriseId, limit);
    const rows = [...admissionRows, ...dispatchedRows];
    const decisions = [];
    for (const initial of rows) {
      try {
        const available = hasField(initial);
        const row = tx(() => {
          const current = get(initial.id);
          if (available && ['pending', 'dispatched'].includes(current.status)) {
            setStatus(current.id, 'evidence_available', current.job_key, current.job_id);
            return get(current.id);
          }
          if (current.status !== 'pending') return current;
          const date = day(now);
          let slot = db
            .prepare('SELECT job_key FROM kh_dispatch WHERE tenant=? AND day=? AND entity=?')
            .get(enterpriseId, date, current.entity);
          if (!slot) {
            if (!reserve('learn_dispatch', dailyLearn, date)) return current;
            slot = {
              job_key: `hub:learn:${hash(JSON.stringify([enterpriseId, date, current.entity]))}`,
            };
            db.prepare('INSERT INTO kh_dispatch VALUES(?,?,?,?)').run(
              enterpriseId,
              date,
              current.entity,
              slot.job_key,
            );
          }
          setStatus(current.id, 'reserved', slot.job_key);
          return get(current.id);
        });
        if (row.status === 'reserved') {
          // The stable job key makes a crash between enqueue and receipt safe to replay.
          const job = jobs.enqueue({
            kind: 'learn',
            args: { entity: row.entity },
            idempotencyKey: row.job_key,
          });
          tx(() => {
            if (get(row.id).status === 'reserved')
              setStatus(row.id, 'dispatched', row.job_key, job.id);
          });
        } else if (row.status === 'dispatched') {
          const job = jobs.getJob(row.job_id);
          if (!job || ['succeeded', 'failed', 'cancelled'].includes(job.status))
            tx(() => {
              if (get(row.id).status === 'dispatched')
                setStatus(row.id, 'needs_review', row.job_key, row.job_id);
            });
          else
            tx(() => {
              if (get(row.id).status === 'dispatched')
                setStatus(row.id, 'dispatched', row.job_key, row.job_id);
            });
        }
        decisions.push({ id: row.id, status: get(row.id).status });
      } catch {
        decisions.push({ id: initial.id, status: 'retry_later' });
      }
    }
    // A later review may satisfy a demand; never call a model just to poll it.
    const reviewRows = db
      .prepare(
        "SELECT * FROM kh_demands WHERE tenant=? AND status IN ('needs_review','evidence_available') ORDER BY updated,id LIMIT ?",
      )
      .all(enterpriseId, limit);
    for (const row of reviewRows) {
      try {
        const next = hasField(row) ? 'evidence_available' : 'needs_review';
        tx(() => {
          if (get(row.id).status === row.status) setStatus(row.id, next, row.job_key, row.job_id);
        });
      } catch {
        /* retry on next tick */
      }
    }
    return { decisions, budget: metrics().budget };
  }
  function metrics() {
    const date = day(now);
    return {
      day: date,
      demands: db
        .prepare('SELECT status,COUNT(*) AS count FROM kh_demands WHERE tenant=? GROUP BY status')
        .all(enterpriseId),
      budget: {
        learn_dispatch: { used: budget('learn_dispatch', date), limit: dailyLearn },
        embedding_attempt: { used: budget('embedding_attempt', date), limit: dailyEmbed },
      },
      provider: unit.diagnostics?.().metrics ?? null,
      note: 'Dispatch/embedding attempt limits are not provider billing caps; existing worker jobs and their model calls are not capped by these limits.',
    };
  }
  return {
    request,
    status,
    list,
    discover,
    tick,
    metrics,
    reserveEmbedding,
    close: () => db.close(),
  };
}

function verifyDB(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      db
        .prepare('PRAGMA quick_check')
        .all()
        .some((r) => Object.values(r)[0] !== 'ok')
    )
      fail('BACKUP_INTEGRITY_FAILED');
  } finally {
    db.close();
  }
}
// Host-only backup and restore-to-new-path. Never overwrite a running database.
export function backupDatabase(databasePath, destination) {
  databasePath = resolve(databasePath);
  destination = resolve(destination);
  if (!statSync(databasePath).isFile()) fail('DATABASE_REQUIRED');
  mkdirSync(destination, { mode: 0o700 });
  const file = join(destination, 'knowledge.sqlite');
  try {
    const db = new DatabaseSync(databasePath);
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.prepare('VACUUM INTO ?').run(file);
    } finally {
      db.close();
    }
    chmodSync(file, 0o600);
    verifyDB(file);
    const manifest = {
      format: 'knowledge-sqlite-v1',
      sha256: fileHash(file),
      bytes: statSync(file).size,
      created_at: new Date().toISOString(),
    };
    writeFileSync(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    return manifest;
  } catch (e) {
    rmSync(destination, { recursive: true, force: true });
    throw e;
  }
}
export function restoreDatabase(backupDir, destination) {
  const source = join(resolve(backupDir), 'knowledge.sqlite');
  destination = resolve(destination);
  const manifest = JSON.parse(readFileSync(join(resolve(backupDir), 'manifest.json'), 'utf8'));
  if (
    manifest.format !== 'knowledge-sqlite-v1' ||
    manifest.sha256 !== fileHash(source) ||
    manifest.bytes !== statSync(source).size
  )
    fail('BACKUP_HASH_MISMATCH');
  verifyDB(source);
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(destination + suffix)))
    fail('RESTORE_DESTINATION_NOT_CLEAN');
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
  try {
    chmodSync(destination, 0o600);
    if (manifest.sha256 !== fileHash(destination)) fail('BACKUP_HASH_MISMATCH');
    verifyDB(destination);
  } catch (e) {
    rmSync(destination, { force: true });
    throw e;
  }
  return { restored: true, destination, sha256: manifest.sha256 };
}
