import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  KnowledgeError,
  entityKey,
  normalizeEntity,
  requireText,
  stableId,
} from '../agent/contracts.mjs';

export const INTAKE_ENTITY = Object.freeze({
  type: 'company',
  id: '__intake__',
  label: '待归类资料',
});
const json = (row) => (row ? JSON.parse(row.data) : null);
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);

/** Private unit metadata. Every lookup is bound to the configured enterprise. */
export function openUnitState({ databasePath, enterpriseId, actorId, writeGuard = () => {} }) {
  requireText(databasePath, 'databasePath', 4096);
  requireText(enterpriseId, 'enterpriseId', 200);
  requireText(actorId, 'actorId', 200);
  if (databasePath !== ':memory:')
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ':memory:') chmodSync(databasePath, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS ku_entities (tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_catalog (tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_bindings (tenant TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL, entity_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,source_id,revision,entity_key));
    CREATE TABLE IF NOT EXISTS ku_classifications (tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_messages (tenant TEXT NOT NULL, id TEXT NOT NULL, entity_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_receipts (tenant TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_meta (tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE IF NOT EXISTS ku_events (tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id));
  `);
  let nested = false;
  function transaction(fn) {
    if (nested) {
      guard();
      return fn();
    }
    db.exec('BEGIN IMMEDIATE');
    nested = true;
    try {
      guard();
      const result = fn();
      if (result && typeof result.then === 'function')
        throw new TypeError('Unit transactions must be synchronous');
      guard();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      nested = false;
    }
  }
  function guard() {
    if (writeGuard() === false)
      throw new KnowledgeError(
        'WRITE_GUARD_REJECTED',
        'This execution no longer owns the write lease',
      );
  }
  function event(action, details) {
    const value = {
      id: randomUUID(),
      action,
      actor_id: actorId,
      created_at: new Date().toISOString(),
      ...details,
    };
    db.prepare('INSERT INTO ku_events VALUES (?,?,?)').run(
      enterpriseId,
      value.id,
      JSON.stringify(value),
    );
  }
  function putEntity({ entity: input, aliases = [] }) {
    const entity = normalizeEntity(input);
    if (entity.id === INTAKE_ENTITY.id)
      throw new KnowledgeError('RESERVED_ENTITY', 'The intake entity is internal');
    if (!Array.isArray(aliases) || aliases.length > 30)
      throw new KnowledgeError('INVALID_ALIASES', 'Use at most 30 aliases');
    const values = [...new Set(aliases.map((alias) => requireText(alias, 'alias', 200)))];
    return transaction(() => {
      const existing = getEntity(entityKey(entity));
      const value = {
        ...entity,
        aliases: values,
        created_at: existing?.created_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      db.prepare('INSERT OR REPLACE INTO ku_entities VALUES (?,?,?)').run(
        enterpriseId,
        entityKey(entity),
        JSON.stringify(value),
      );
      event('entity.saved', { entity_key: entityKey(entity) });
      return value;
    });
  }
  function getEntity(key) {
    return json(
      db.prepare('SELECT data FROM ku_entities WHERE tenant=? AND id=?').get(enterpriseId, key),
    );
  }
  const listEntities = () =>
    db
      .prepare('SELECT data FROM ku_entities WHERE tenant=? ORDER BY id')
      .all(enterpriseId)
      .map(json);
  function saveCatalog(document) {
    if (!record(document))
      throw new KnowledgeError('INVALID_CATALOG', 'A source descriptor is required');
    const id = requireText(document.source_id, 'source_id', 256);
    return transaction(() => {
      const old = catalog(id);
      const value = {
        ...old,
        ...document,
        discovered_at: old?.discovered_at ?? new Date().toISOString(),
        checked_at: new Date().toISOString(),
      };
      db.prepare('INSERT OR REPLACE INTO ku_catalog VALUES (?,?,?)').run(
        enterpriseId,
        id,
        JSON.stringify(value),
      );
      return value;
    });
  }
  const catalog = (sourceId) =>
    json(
      db.prepare('SELECT data FROM ku_catalog WHERE tenant=? AND id=?').get(enterpriseId, sourceId),
    );
  const listCatalog = () =>
    db
      .prepare('SELECT data FROM ku_catalog WHERE tenant=? ORDER BY rowid DESC')
      .all(enterpriseId)
      .map(json);
  function bind({ source_id, revision, entity: input, method = 'human', evidence = [] }) {
    const entity = normalizeEntity(input);
    requireText(source_id, 'source_id', 256);
    requireText(String(revision), 'revision', 128);
    if (!getEntity(entityKey(entity)))
      throw new KnowledgeError('ENTITY_NOT_FOUND', 'Register this entity before association');
    const value = {
      source_id,
      revision: String(revision),
      entity,
      method,
      evidence,
      actor_id: actorId,
      created_at: new Date().toISOString(),
    };
    return transaction(() => {
      db.prepare('INSERT OR REPLACE INTO ku_bindings VALUES (?,?,?,?,?)').run(
        enterpriseId,
        source_id,
        String(revision),
        entityKey(entity),
        JSON.stringify(value),
      );
      event('source.assigned', {
        source_id,
        revision: String(revision),
        entity_key: entityKey(entity),
        method,
      });
      return value;
    });
  }
  function bindings(sourceId, revision) {
    const values = db
      .prepare('SELECT data FROM ku_bindings WHERE tenant=? ORDER BY rowid')
      .all(enterpriseId)
      .map(json);
    return values.filter(
      (row) =>
        (!sourceId || row.source_id === sourceId) &&
        (revision == null || row.revision === String(revision)),
    );
  }
  function saveClassification(input) {
    const id = stableId(input.source_id, String(input.revision), 'classification');
    return transaction(() => {
      const previous = classification(id);
      const value = {
        ...input,
        id,
        status: input.status ?? 'pending',
        created_at: previous?.created_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      db.prepare('INSERT OR REPLACE INTO ku_classifications VALUES (?,?,?)').run(
        enterpriseId,
        id,
        JSON.stringify(value),
      );
      return value;
    });
  }
  const classification = (id) =>
    json(
      db
        .prepare('SELECT data FROM ku_classifications WHERE tenant=? AND id=?')
        .get(enterpriseId, id),
    );
  const listClassifications = () =>
    db
      .prepare('SELECT data FROM ku_classifications WHERE tenant=? ORDER BY rowid DESC')
      .all(enterpriseId)
      .map(json);
  function message({ entity, role, text, question_id, id = randomUUID(), kind = 'conversation' }) {
    requireText(text, 'message', 8000);
    if (!['assistant', 'user'].includes(role))
      throw new KnowledgeError('INVALID_ROLE', 'Invalid conversation role');
    return transaction(() => {
      const value = {
        id,
        entity_key: entityKey(entity),
        role,
        text,
        question_id,
        kind,
        actor_id: actorId,
        created_at: new Date().toISOString(),
      };
      db.prepare('INSERT OR IGNORE INTO ku_messages VALUES (?,?,?,?)').run(
        enterpriseId,
        id,
        entityKey(entity),
        JSON.stringify(value),
      );
      return json(
        db.prepare('SELECT data FROM ku_messages WHERE tenant=? AND id=?').get(enterpriseId, id),
      );
    });
  }
  const messages = (entity, limit = 200) =>
    db
      .prepare(
        'SELECT data FROM ku_messages WHERE tenant=? AND entity_key=? ORDER BY rowid DESC LIMIT ?',
      )
      .all(enterpriseId, entityKey(entity), Math.min(Math.max(limit, 1), 500))
      .map(json)
      .reverse();
  function receipt(id, digest) {
    const previous = db
      .prepare('SELECT digest,data FROM ku_receipts WHERE tenant=? AND id=?')
      .get(enterpriseId, id);
    if (previous && previous.digest !== digest)
      throw new KnowledgeError(
        'REQUEST_CONFLICT',
        'This request ID was used with different content',
      );
    return json(previous);
  }
  function saveReceipt(id, digest, data) {
    return transaction(() => {
      const previous = receipt(id, digest);
      if (previous && !previous.pending) return previous;
      db.prepare(
        'INSERT INTO ku_receipts VALUES (?,?,?,?) ON CONFLICT(tenant,id) DO UPDATE SET data=excluded.data',
      ).run(enterpriseId, id, digest, JSON.stringify(data));
      return data;
    });
  }
  function reserveReceipt(id, digest) {
    return transaction(() => {
      const previous = receipt(id, digest);
      if (previous) return previous;
      db.prepare('INSERT INTO ku_receipts VALUES (?,?,?,?)').run(
        enterpriseId,
        id,
        digest,
        JSON.stringify({ pending: true }),
      );
      return { pending: true };
    });
  }
  const meta = (key) =>
    json(db.prepare('SELECT data FROM ku_meta WHERE tenant=? AND id=?').get(enterpriseId, key));
  const setMeta = (key, value) =>
    transaction(() => {
      db.prepare('INSERT OR REPLACE INTO ku_meta VALUES (?,?,?)').run(
        enterpriseId,
        key,
        JSON.stringify(value),
      );
      return value;
    });
  return {
    transaction,
    putEntity,
    getEntity,
    listEntities,
    saveCatalog,
    catalog,
    listCatalog,
    bind,
    bindings,
    saveClassification,
    classification,
    listClassifications,
    message,
    messages,
    receipt,
    reserveReceipt,
    saveReceipt,
    meta,
    setMeta,
    audit: () =>
      db
        .prepare('SELECT data FROM ku_events WHERE tenant=? ORDER BY rowid DESC LIMIT 1000')
        .all(enterpriseId)
        .map(json),
    close: () => db.close(),
  };
}
