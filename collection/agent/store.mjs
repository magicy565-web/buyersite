import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { KnowledgeError, entityKey, requireText, stableId, validateAsset } from './contracts.mjs';

const decode = (row) => (row ? JSON.parse(row.data) : null);
const sameValue = (left, right) =>
  left.trim().replace(/\s+/g, ' ') === right.trim().replace(/\s+/g, ' ');

// The host, not a request payload, supplies the authenticated enterprise and actor.
export function openKnowledgeStore({ path, enterpriseId, actorId, writeGuard }) {
  if (writeGuard !== undefined && typeof writeGuard !== 'function')
    throw new KnowledgeError('INVALID_WRITE_GUARD', 'writeGuard must be a synchronous function');
  function assertWrite() {
    const allowed = writeGuard?.();
    if (allowed && typeof allowed.then === 'function')
      throw new KnowledgeError('INVALID_WRITE_GUARD', 'writeGuard must complete synchronously');
    if (allowed === false)
      throw new KnowledgeError('WRITE_GUARD_REJECTED', 'The caller no longer owns this operation');
  }
  assertWrite();
  requireText(enterpriseId, 'enterpriseId', 200);
  requireText(actorId, 'actorId', 200);
  requireText(path, 'database path', 4096);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS ki_sources (
      tenant TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL,
      digest TEXT NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY (tenant,id,revision)
    );
    CREATE TABLE IF NOT EXISTS ki_links (
      tenant TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL,
      entity_key TEXT NOT NULL, entity TEXT NOT NULL,
      PRIMARY KEY (tenant,source_id,revision,entity_key)
    );
    CREATE TABLE IF NOT EXISTS ki_parses (
      tenant TEXT NOT NULL, id TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL,
      created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_facts (
      tenant TEXT NOT NULL, id TEXT NOT NULL, entity_key TEXT NOT NULL,
      field TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_analyses (
      tenant TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL,
      entity_key TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,source_id,revision,entity_key)
    );
    CREATE TABLE IF NOT EXISTS ki_corrections (
      tenant TEXT NOT NULL, id TEXT NOT NULL, entity_key TEXT NOT NULL,
      created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_deferrals (
      tenant TEXT NOT NULL, entity_key TEXT NOT NULL, field TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,entity_key,field)
    );
    CREATE TABLE IF NOT EXISTS ki_supplements (
      tenant TEXT NOT NULL, entity_key TEXT NOT NULL, source_id TEXT NOT NULL,
      revision TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,entity_key,source_id,revision)
    );
    CREATE TABLE IF NOT EXISTS ki_events (
      tenant TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_source_policies (
      tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_library_observations (
      tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (tenant,id)
    );
    CREATE TABLE IF NOT EXISTS ki_library_status (
      tenant TEXT NOT NULL PRIMARY KEY, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ki_facts_entity ON ki_facts(tenant,entity_key);
    CREATE INDEX IF NOT EXISTS ki_parses_source ON ki_parses(tenant,source_id,revision);
  `);
  let inTransaction = false;
  function transaction(fn) {
    assertWrite();
    if (inTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    try {
      assertWrite();
      const value = fn();
      if (value && typeof value.then === 'function')
        throw new KnowledgeError('ASYNC_TRANSACTION', 'Database transactions must be synchronous');
      assertWrite();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      inTransaction = false;
    }
  }
  function event(action, details) {
    const data = {
      id: randomUUID(),
      action,
      actor_id: actorId,
      occurred_at: new Date().toISOString(),
      ...details,
    };
    db.prepare('INSERT INTO ki_events VALUES (?,?,?,?)').run(
      enterpriseId,
      data.id,
      data.occurred_at,
      JSON.stringify(data),
    );
  }
  function source(sourceId, revision, { includeBytes = false } = {}) {
    const row = db
      .prepare('SELECT data,bytes,active FROM ki_sources WHERE tenant=? AND id=? AND revision=?')
      .get(enterpriseId, sourceId, String(revision));
    if (!row)
      throw new KnowledgeError('SOURCE_NOT_FOUND', 'Source version not found in this enterprise');
    return {
      ...sourceMetadata(row),
      ...(includeBytes ? { bytes: Buffer.from(row.bytes) } : {}),
    };
  }
  function assertLink(sourceId, revision, entity) {
    if (
      !db
        .prepare(
          'SELECT 1 FROM ki_links WHERE tenant=? AND source_id=? AND revision=? AND entity_key=?',
        )
        .get(enterpriseId, sourceId, String(revision), entityKey(entity))
    ) {
      throw new KnowledgeError(
        'SOURCE_ENTITY_MISMATCH',
        'Source has not been assigned to this entity',
      );
    }
  }
  function sourceMetadata(row) {
    const data = decode(row);
    return {
      ...data,
      active: Boolean(row.active),
      lifecycle: data.lifecycle ?? (row.active ? 'current' : 'superseded'),
      generation: data.generation ?? 0,
      lifecycle_reason: data.lifecycle_reason ?? null,
      last_verified_at: data.last_verified_at ?? null,
    };
  }
  function assertCurrent(sourceId, revision, generation) {
    const current = source(sourceId, revision);
    if (!current.active)
      throw new KnowledgeError('STALE_SOURCE', 'The source is not current and available');
    if (generation !== undefined && current.generation !== generation)
      throw new KnowledgeError(
        'SOURCE_STATE_CHANGED',
        'The source lifecycle changed during processing',
      );
    return current;
  }
  function updateLifecycle(sourceId, revision, lifecycle, reason) {
    const previous = source(sourceId, revision);
    // Explicit operator retirement is durable across automatic reconciliation.
    if (previous.lifecycle === 'retired' && lifecycle !== 'retired') return previous;
    const active = lifecycle === 'current';
    if (previous.lifecycle === lifecycle && previous.active === active) return previous;
    const data = {
      ...previous,
      lifecycle,
      lifecycle_reason: reason,
      lifecycle_changed_at: new Date().toISOString(),
      generation: previous.generation + 1,
    };
    delete data.active;
    db.prepare('UPDATE ki_sources SET active=?,data=? WHERE tenant=? AND id=? AND revision=?').run(
      Number(active),
      JSON.stringify(data),
      enterpriseId,
      sourceId,
      String(revision),
    );
    event('source.' + lifecycle, { source_id: sourceId, revision: String(revision), reason });
    return source(sourceId, revision);
  }
  function libraryStatus() {
    return decode(
      db.prepare('SELECT data FROM ki_library_status WHERE tenant=?').get(enterpriseId),
    );
  }
  function updateLibraryStatus(status, fingerprint = null) {
    const previous = libraryStatus();
    if (status === 'listed' && previous?.status === status && previous.fingerprint === fingerprint)
      return;
    db.prepare('INSERT OR REPLACE INTO ki_library_status VALUES (?,?)').run(
      enterpriseId,
      JSON.stringify({ status, fingerprint, generation: (previous?.generation ?? 0) + 1 }),
    );
  }
  function sourceCheckpoint(sourceId) {
    const rows = db
      .prepare('SELECT data,active FROM ki_sources WHERE tenant=? AND id=? ORDER BY revision')
      .all(enterpriseId, sourceId)
      .map(sourceMetadata);
    return stableId(
      rows.map((item) => [item.revision, item.generation, item.active]),
      libraryStatus()?.generation ?? 0,
    );
  }
  function putSource(input, { authorizedRead = false, expectedCheckpoint } = {}) {
    const asset = validateAsset(input, enterpriseId);
    return transaction(() => {
      if (
        expectedCheckpoint !== undefined &&
        expectedCheckpoint !== sourceCheckpoint(asset.source_id)
      )
        throw new KnowledgeError(
          'SOURCE_STATE_CHANGED',
          'Source access or lifecycle changed during the library read',
        );
      const versions = db
        .prepare('SELECT data,active FROM ki_sources WHERE tenant=? AND id=?')
        .all(enterpriseId, asset.source_id)
        .map(sourceMetadata);
      // A delayed read of an old numeric revision cannot undo a newer import.
      if (
        /^[0-9]+$/.test(asset.revision) &&
        versions.some(
          (item) =>
            /^[0-9]+$/.test(item.revision) && BigInt(item.revision) > BigInt(asset.revision),
        )
      )
        asset.is_current_version = false;
      const observation = decode(
        db
          .prepare('SELECT data FROM ki_library_observations WHERE tenant=? AND id=?')
          .get(enterpriseId, asset.source_id),
      );
      if (
        observation &&
        /^[0-9]+$/.test(asset.revision) &&
        BigInt(observation.revision) > BigInt(asset.revision)
      )
        asset.is_current_version = false;
      const previous = versions.find((item) => item.revision === asset.revision);
      if (previous && previous.sha256 !== asset.sha256)
        throw new KnowledgeError(
          'SOURCE_VERSION_CONFLICT',
          'The same immutable source version has different bytes',
        );
      if (
        previous &&
        stableId(previous.document_origin ?? null) !== stableId(asset.document_origin ?? null)
      )
        throw new KnowledgeError(
          'SOURCE_ORIGIN_CONFLICT',
          'The original document provenance of an immutable source cannot change',
        );
      const policy = decode(
        db
          .prepare('SELECT data FROM ki_source_policies WHERE tenant=? AND id=?')
          .get(enterpriseId, asset.source_id),
      );
      let lifecycle =
        policy?.retired || previous?.lifecycle === 'retired'
          ? 'retired'
          : !asset.is_current_version
            ? 'superseded'
            : asset.review_state === 'rejected'
              ? 'rejected'
              : 'current';
      // A cached/local reimport cannot restore a source whose remote access became unknown.
      if (previous && !previous.active && lifecycle === 'current' && !authorizedRead)
        lifecycle = previous.lifecycle;
      if (lifecycle === 'current') {
        for (const item of versions.filter(
          (item) => item.active && item.revision !== asset.revision,
        ))
          updateLifecycle(
            item.source_id,
            item.revision,
            'superseded',
            'A newer current source revision was imported',
          );
      }
      const now = new Date().toISOString();
      if (!previous) {
        const metadata = {
          ...asset,
          lifecycle,
          generation: 1,
          lifecycle_reason: lifecycle === 'retired' ? policy.reason : null,
          acquired_at: now,
          last_verified_at: authorizedRead ? now : null,
          ...(authorizedRead &&
          observation?.revision === asset.revision &&
          asset.document_revision === undefined
            ? { document_revision: observation.document_revision }
            : {}),
        };
        delete metadata.bytes;
        delete metadata.entity;
        db.prepare('INSERT INTO ki_sources VALUES (?,?,?,?,?,?,?)').run(
          enterpriseId,
          asset.source_id,
          asset.revision,
          asset.sha256,
          Number(lifecycle === 'current'),
          JSON.stringify(metadata),
          asset.bytes,
        );
        event('source.received', {
          source_id: asset.source_id,
          revision: asset.revision,
          sha256: asset.sha256,
          lifecycle,
        });
      } else {
        const changed = lifecycle !== previous.lifecycle;
        const metadata = {
          ...previous,
          lifecycle,
          is_current_version: asset.is_current_version,
          generation: previous.generation + Number(changed),
          lifecycle_reason: changed
            ? lifecycle === 'current'
              ? 'Authorized source reread succeeded'
              : 'Source no longer current or usable'
            : previous.lifecycle_reason,
          ...(changed ? { lifecycle_changed_at: now } : {}),
          ...(authorizedRead
            ? {
                last_verified_at: now,
                review_state: asset.review_state,
                document_revision:
                  asset.document_revision ??
                  (observation?.revision === asset.revision
                    ? observation.document_revision
                    : previous.document_revision),
              }
            : {}),
        };
        delete metadata.active;
        db.prepare(
          'UPDATE ki_sources SET active=?,data=? WHERE tenant=? AND id=? AND revision=?',
        ).run(
          Number(lifecycle === 'current'),
          JSON.stringify(metadata),
          enterpriseId,
          asset.source_id,
          asset.revision,
        );
        if (changed)
          event('source.' + lifecycle, {
            source_id: asset.source_id,
            revision: asset.revision,
            reason: metadata.lifecycle_reason,
          });
      }
      db.prepare('INSERT OR IGNORE INTO ki_links VALUES (?,?,?,?,?)').run(
        enterpriseId,
        asset.source_id,
        asset.revision,
        entityKey(asset.entity),
        JSON.stringify(asset.entity),
      );
      return {
        ...source(asset.source_id, asset.revision),
        entity: asset.entity,
        duplicate: Boolean(previous),
      };
    });
  }
  function assignSource({ source_id, revision, entity }) {
    assertCurrent(source_id, revision);
    const key = entityKey(entity);
    const existing = db
      .prepare(
        'SELECT 1 FROM ki_links WHERE tenant=? AND source_id=? AND revision=? AND entity_key=?',
      )
      .get(enterpriseId, source_id, String(revision), key);
    db.prepare('INSERT OR IGNORE INTO ki_links VALUES (?,?,?,?,?)').run(
      enterpriseId,
      source_id,
      String(revision),
      key,
      JSON.stringify(entity),
    );
    if (!existing)
      event('source.assigned', { source_id, revision: String(revision), entity_key: key });
    return { ...source(source_id, revision), entity };
  }
  function retireSource({ source_id, revision, reason }) {
    requireText(source_id, 'source_id', 256);
    requireText(reason, 'retirement reason', 2000);
    const rows = db
      .prepare('SELECT data,active FROM ki_sources WHERE tenant=? AND id=?')
      .all(enterpriseId, source_id)
      .map(sourceMetadata)
      .filter((item) => revision === undefined || item.revision === String(revision));
    if (!rows.length)
      throw new KnowledgeError('SOURCE_NOT_FOUND', 'Source version not found in this enterprise');
    if (revision === undefined) {
      db.prepare('INSERT OR REPLACE INTO ki_source_policies VALUES (?,?,?)').run(
        enterpriseId,
        source_id,
        JSON.stringify({
          retired: true,
          reason,
          actor_id: actorId,
          created_at: new Date().toISOString(),
        }),
      );
    }
    const sources = rows.map((item) =>
      updateLifecycle(source_id, item.revision, 'retired', reason),
    );
    return { sources, count: sources.length };
  }
  function suspendLibrarySources({ reason }) {
    requireText(reason, 'suspension reason', 2000);
    updateLibraryStatus('suspended');
    const rows = db
      .prepare(
        "SELECT data,active FROM ki_sources WHERE tenant=? AND id LIKE 'library:%' AND active=1",
      )
      .all(enterpriseId)
      .map(sourceMetadata);
    const sources = rows.map((item) =>
      updateLifecycle(item.source_id, item.revision, 'suspended', reason),
    );
    return { sources, count: sources.length };
  }
  function reconcileLibrarySources({ documents }) {
    if (!Array.isArray(documents) || documents.length > 10_000)
      throw new KnowledgeError(
        'INVALID_LIBRARY_SNAPSHOT',
        'A complete bounded authenticated library listing is required',
      );
    const snapshot = new Map();
    for (const document of documents) {
      if (!document || document.enterprise_id !== enterpriseId)
        throw new KnowledgeError(
          'TENANT_MISMATCH',
          'Library snapshot belongs to another enterprise',
        );
      if (
        typeof document.document_id !== 'string' ||
        !document.document_id ||
        document.source_id !== 'library:' + document.document_id ||
        snapshot.has(document.source_id) ||
        typeof document.revision !== 'string' ||
        !/^[1-9][0-9]*$/.test(document.revision) ||
        !Number.isSafeInteger(Number(document.revision)) ||
        !Number.isSafeInteger(document.document_revision) ||
        document.document_revision < 1 ||
        (document.review_state != null &&
          !['verified', 'unreviewed', 'rejected'].includes(document.review_state))
      )
        throw new KnowledgeError(
          'INVALID_LIBRARY_SNAPSHOT',
          'Invalid or duplicate library version metadata',
        );
      snapshot.set(document.source_id, document);
    }
    const rows = db
      .prepare("SELECT data,active FROM ki_sources WHERE tenant=? AND id LIKE 'library:%'")
      .all(enterpriseId)
      .map(sourceMetadata);
    // Reject out-of-order observations before changing any source.
    for (const document of snapshot.values()) {
      const previous = decode(
        db
          .prepare('SELECT data FROM ki_library_observations WHERE tenant=? AND id=?')
          .get(enterpriseId, document.source_id),
      );
      if (
        (previous && previous.document_revision > document.document_revision) ||
        rows.some(
          (item) =>
            item.source_id === document.source_id &&
            /^[1-9][0-9]*$/.test(item.revision) &&
            BigInt(item.revision) > BigInt(document.revision),
        )
      )
        throw new KnowledgeError(
          'LIBRARY_SOURCE_CHANGED',
          'The library snapshot is older than locally known source state',
        );
    }
    updateLibraryStatus(
      'listed',
      stableId(
        [...snapshot.values()]
          .map((document) => [
            document.source_id,
            document.revision,
            document.document_revision,
            document.review_state ?? null,
          ])
          .sort((left, right) => left[0].localeCompare(right[0])),
      ),
    );
    const invalidated = [];
    for (const item of rows) {
      if (['retired', 'superseded'].includes(item.lifecycle)) continue;
      const document = snapshot.get(item.source_id);
      let lifecycle;
      let reason;
      if (!document) {
        lifecycle = 'withdrawn';
        reason = 'Source absent from a complete authenticated library snapshot';
      } else if (document.revision !== item.revision) {
        lifecycle = 'superseded';
        reason = 'The library reports a newer current version';
      } else if (document.review_state === 'rejected') {
        lifecycle = 'rejected';
        reason = 'The library rejected this source';
      } else if (
        item.document_revision !== document.document_revision ||
        (document.review_state != null && item.review_state !== document.review_state)
      ) {
        lifecycle = 'pending_refresh';
        reason = 'Library metadata changed; an authorized reread is required';
      }
      if (lifecycle && lifecycle !== item.lifecycle)
        invalidated.push(updateLifecycle(item.source_id, item.revision, lifecycle, reason));
    }
    for (const document of snapshot.values()) {
      const data = {
        revision: document.revision,
        document_revision: document.document_revision,
        review_state: document.review_state ?? null,
        observed_at: new Date().toISOString(),
      };
      db.prepare('INSERT OR REPLACE INTO ki_library_observations VALUES (?,?,?)').run(
        enterpriseId,
        document.source_id,
        JSON.stringify(data),
      );
    }
    return { invalidated, observed: snapshot.size };
  }
  function listEntities() {
    const rows = db
      .prepare('SELECT entity_key,entity FROM ki_links WHERE tenant=? ORDER BY rowid')
      .all(enterpriseId);
    return [...new Map(rows.map((row) => [row.entity_key, JSON.parse(row.entity)])).values()];
  }
  function listSources(entity) {
    return db
      .prepare(
        `SELECT s.data,s.active FROM ki_sources s JOIN ki_links l
      ON s.tenant=l.tenant AND s.id=l.source_id AND s.revision=l.revision
      WHERE l.tenant=? AND l.entity_key=? ORDER BY s.rowid`,
      )
      .all(enterpriseId, entityKey(entity))
      .map(sourceMetadata);
  }
  function saveParse(sourceId, revision, parsed) {
    assertCurrent(sourceId, revision);
    if (
      !parsed ||
      !['ready', 'partial', 'needs_processor', 'failed'].includes(parsed.status) ||
      !Array.isArray(parsed.segments) ||
      parsed.segments.length > 10000
    ) {
      throw new KnowledgeError('INVALID_PARSE', 'Invalid parser result');
    }
    const ids = new Set();
    let length = 0;
    for (const segment of parsed.segments) {
      requireText(segment.id, 'segment.id', 128);
      if (
        ids.has(segment.id) ||
        typeof segment.text !== 'string' ||
        !segment.locator ||
        typeof segment.method !== 'string'
      ) {
        throw new KnowledgeError(
          'INVALID_PARSE',
          'Segments must have unique IDs, text, locations and extraction methods',
        );
      }
      ids.add(segment.id);
      for (const character of segment.text) {
        if (character) length++;
      }
    }
    if (length > 250000)
      throw new KnowledgeError('PARSE_TOO_LARGE', 'Extracted text exceeds 250,000 characters');
    const data = { ...parsed, id: randomUUID(), created_at: new Date().toISOString() };
    db.prepare('INSERT INTO ki_parses VALUES (?,?,?,?,?,?)').run(
      enterpriseId,
      data.id,
      sourceId,
      String(revision),
      data.created_at,
      JSON.stringify(data),
    );
    event('source.parsed', {
      source_id: sourceId,
      revision: String(revision),
      parse_id: data.id,
      status: data.status,
    });
    return data;
  }
  function latestParse(sourceId, revision) {
    return decode(
      db
        .prepare(
          'SELECT data FROM ki_parses WHERE tenant=? AND source_id=? AND revision=? ORDER BY rowid DESC LIMIT 1',
        )
        .get(enterpriseId, sourceId, String(revision)),
    );
  }
  function isStale(fact) {
    return !fact.evidence.some((ref) =>
      db
        .prepare(
          'SELECT 1 FROM ki_sources WHERE tenant=? AND id=? AND revision=? AND digest=? AND active=1',
        )
        .get(enterpriseId, ref.source_id, ref.source_revision, ref.sha256),
    );
  }
  function getFact(id) {
    const fact = decode(
      db.prepare('SELECT data FROM ki_facts WHERE tenant=? AND id=?').get(enterpriseId, id),
    );
    if (!fact) throw new KnowledgeError('FACT_NOT_FOUND', 'Fact not found in this enterprise');
    return { ...fact, stale: isStale(fact) };
  }
  function listFacts(entity) {
    return db
      .prepare('SELECT data FROM ki_facts WHERE tenant=? AND entity_key=? ORDER BY rowid')
      .all(enterpriseId, entityKey(entity))
      .map((row) => {
        const fact = decode(row);
        return { ...fact, stale: isStale(fact) };
      });
  }
  function saveCandidate(entity, candidate) {
    const key = entityKey(entity);
    // Parse IDs change on retry, but identical evidence and values do not create duplicate facts.
    const identityEvidence = candidate.evidence.map((evidence) => {
      const ref = { ...evidence };
      delete ref.parse_id;
      return ref;
    });
    const id = stableId(enterpriseId, key, candidate.field, candidate.value, identityEvidence);
    const existing = db
      .prepare('SELECT 1 FROM ki_facts WHERE tenant=? AND id=?')
      .get(enterpriseId, id);
    for (const ref of candidate.evidence) {
      const origin = assertCurrent(ref.source_id, ref.source_revision);
      assertLink(ref.source_id, ref.source_revision, entity);
      const parsed = decode(
        db
          .prepare(
            'SELECT data FROM ki_parses WHERE tenant=? AND id=? AND source_id=? AND revision=?',
          )
          .get(enterpriseId, ref.parse_id, ref.source_id, ref.source_revision),
      );
      const segment = parsed?.segments.find((item) => item.id === ref.segment_id);
      if (
        origin.sha256 !== ref.sha256 ||
        !segment ||
        !segment.text.includes(ref.quote) ||
        ref.method !== segment.method
      ) {
        throw new KnowledgeError(
          'INVALID_EVIDENCE',
          'Evidence must resolve to immutable source bytes and a stored parse',
        );
      }
    }
    if (existing) return getFact(id);
    const fact = {
      ...candidate,
      id,
      entity_key: key,
      status: 'candidate',
      created_at: new Date().toISOString(),
    };
    db.prepare('INSERT INTO ki_facts VALUES (?,?,?,?,?,?)').run(
      enterpriseId,
      id,
      key,
      fact.field,
      fact.status,
      JSON.stringify(fact),
    );
    return { ...fact, stale: isStale(fact) };
  }
  function writeFact(fact) {
    const data = { ...fact };
    delete data.stale;
    db.prepare('UPDATE ki_facts SET status=?,data=? WHERE tenant=? AND id=?').run(
      data.status,
      JSON.stringify(data),
      enterpriseId,
      data.id,
    );
  }
  function reviewFact(id, { action, replace = false, reason = '' }) {
    return transaction(() => {
      const fact = getFact(id);
      if (!['confirm', 'reject'].includes(action))
        throw new KnowledgeError('INVALID_REVIEW', 'Review action must be confirm or reject');
      if (fact.stale && action === 'confirm')
        throw new KnowledgeError(
          'STALE_EVIDENCE',
          'Import or provide current evidence before confirming this fact',
        );
      const status = action === 'confirm' ? 'confirmed' : 'rejected';
      if (fact.status === status && !replace) return fact;
      if (fact.status === 'superseded')
        throw new KnowledgeError(
          'SUPERSEDED_FACT',
          'A superseded fact cannot be restored by a repeated review',
        );
      const others = db
        .prepare(
          "SELECT data FROM ki_facts WHERE tenant=? AND entity_key=? AND field=? AND id<>? AND status IN ('candidate','confirmed')",
        )
        .all(enterpriseId, fact.entity_key, fact.field, id)
        .map(decode)
        .filter((item) => !sameValue(item.value, fact.value) && !isStale(item));
      if (fact.status === status && others.length === 0) return fact;
      if (action === 'confirm' && others.some((item) => item.status === 'confirmed') && !replace) {
        throw new KnowledgeError(
          'CONFIRMED_CONFLICT',
          'Resolving a confirmed conflict requires replace:true and a reason',
        );
      }
      if (action === 'confirm' && replace) {
        requireText(reason, 'correction reason', 2000);
        for (const previous of others) {
          writeFact({ ...previous, status: 'superseded', superseded_by: id });
          const correction = {
            id: randomUUID(),
            entity_key: fact.entity_key,
            field: fact.field,
            previous_value: previous.value,
            corrected_value: fact.value,
            reason,
            fact_id: id,
            previous_fact_id: previous.id,
            status: 'confirmed',
            actor_id: actorId,
            created_at: new Date().toISOString(),
          };
          db.prepare('INSERT INTO ki_corrections VALUES (?,?,?,?,?)').run(
            enterpriseId,
            correction.id,
            fact.entity_key,
            correction.created_at,
            JSON.stringify(correction),
          );
        }
      }
      writeFact({
        ...fact,
        status,
        reviewed_at: new Date().toISOString(),
        reviewed_by: actorId,
        review_reason: reason,
      });
      if (action === 'confirm')
        db.prepare('DELETE FROM ki_deferrals WHERE tenant=? AND entity_key=? AND field=?').run(
          enterpriseId,
          fact.entity_key,
          fact.field,
        );
      event(`fact.${action}`, { fact_id: id, replace, reason });
      return getFact(id);
    });
  }
  function saveAnalysis(sourceId, revision, entity, analysis) {
    assertCurrent(sourceId, revision);
    assertLink(sourceId, revision, entity);
    const data = {
      ...analysis,
      source_id: sourceId,
      revision: String(revision),
      entity_key: entityKey(entity),
      analyzed_at: new Date().toISOString(),
    };
    db.prepare('INSERT OR REPLACE INTO ki_analyses VALUES (?,?,?,?,?)').run(
      enterpriseId,
      sourceId,
      String(revision),
      entityKey(entity),
      JSON.stringify(data),
    );
    event('source.analyzed', {
      source_id: sourceId,
      revision: String(revision),
      entity_key: entityKey(entity),
      status: analysis.status,
    });
    return data;
  }
  function getAnalysis(sourceId, revision, entity) {
    assertLink(sourceId, revision, entity);
    return decode(
      db
        .prepare(
          'SELECT data FROM ki_analyses WHERE tenant=? AND source_id=? AND revision=? AND entity_key=?',
        )
        .get(enterpriseId, sourceId, String(revision), entityKey(entity)),
    );
  }
  function listAnalyses(entity) {
    return db
      .prepare(
        `SELECT a.data FROM ki_analyses a JOIN ki_sources s
      ON s.tenant=a.tenant AND s.id=a.source_id AND s.revision=a.revision
      WHERE a.tenant=? AND a.entity_key=? AND s.active=1 ORDER BY a.rowid`,
      )
      .all(enterpriseId, entityKey(entity))
      .map(decode);
  }
  function corrections(entity) {
    // Retired correction targets never keep teaching an obsolete value.
    return db
      .prepare('SELECT data FROM ki_corrections WHERE tenant=? AND entity_key=? ORDER BY rowid')
      .all(enterpriseId, entityKey(entity))
      .map(decode)
      .filter((row) => {
        const target = getFact(row.fact_id);
        const previous = row.previous_fact_id ? getFact(row.previous_fact_id) : null;
        return target.status === 'confirmed' && !target.stale && !previous?.stale;
      });
  }
  function setDeferral(entity, field, reason) {
    requireText(reason, 'deferral reason', 1000);
    const data = { field, reason, actor_id: actorId, created_at: new Date().toISOString() };
    db.prepare('INSERT OR REPLACE INTO ki_deferrals VALUES (?,?,?,?)').run(
      enterpriseId,
      entityKey(entity),
      field,
      JSON.stringify(data),
    );
    event('question.deferred', { entity_key: entityKey(entity), ...data });
    return data;
  }
  function linkSupplement(entity, sourceId, revision, replacementId, replacementRevision, reason) {
    assertLink(sourceId, revision, entity);
    assertLink(replacementId, replacementRevision, entity);
    requireText(reason, 'supplement reason', 2000);
    const data = {
      source_id: sourceId,
      revision: String(revision),
      replacement_source_id: replacementId,
      replacement_revision: String(replacementRevision),
      reason,
      actor_id: actorId,
      created_at: new Date().toISOString(),
    };
    return transaction(() => {
      db.prepare('INSERT OR REPLACE INTO ki_supplements VALUES (?,?,?,?,?)').run(
        enterpriseId,
        entityKey(entity),
        sourceId,
        String(revision),
        JSON.stringify(data),
      );
      event('source.supplemented', { entity_key: entityKey(entity), ...data });
      return data;
    });
  }
  const guarded =
    (operation) =>
    (...args) =>
      transaction(() => operation(...args));
  return {
    enterpriseId,
    actorId,
    transaction,
    assertWrite,
    event: guarded(event),
    putSource: guarded(putSource),
    assignSource: guarded(assignSource),
    retireSource: guarded(retireSource),
    reconcileLibrarySources: guarded(reconcileLibrarySources),
    suspendLibrarySources: guarded(suspendLibrarySources),
    source,
    sourceCheckpoint,
    assertLink,
    assertCurrent,
    listSources,
    listEntities,
    saveParse: guarded(saveParse),
    latestParse,
    saveCandidate: guarded(saveCandidate),
    getFact,
    listFacts,
    reviewFact: guarded(reviewFact),
    saveAnalysis: guarded(saveAnalysis),
    listAnalyses,
    getAnalysis,
    corrections,
    setDeferral: guarded(setDeferral),
    linkSupplement: guarded(linkSupplement),
    supplements: (entity) =>
      db
        .prepare('SELECT data FROM ki_supplements WHERE tenant=? AND entity_key=?')
        .all(enterpriseId, entityKey(entity))
        .map(decode),
    deferrals: (entity) =>
      db
        .prepare('SELECT data FROM ki_deferrals WHERE tenant=? AND entity_key=?')
        .all(enterpriseId, entityKey(entity))
        .map(decode),
    resumeField: guarded((entity, field) => {
      const result = db
        .prepare('DELETE FROM ki_deferrals WHERE tenant=? AND entity_key=? AND field=?')
        .run(enterpriseId, entityKey(entity), field);
      if (result.changes) event('question.resumed', { entity_key: entityKey(entity), field });
      return result;
    }),
    audit: () =>
      db
        .prepare('SELECT data FROM ki_events WHERE tenant=? ORDER BY rowid')
        .all(enterpriseId)
        .map(decode),
    close: () => db.close(),
  };
}
