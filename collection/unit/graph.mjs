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

const descriptor = (predicate, label, type, fields) => ({
  predicate,
  label,
  subject_type: null,
  object_type: type,
  fields,
  projection: 'whole_field_statement',
});
export const GRAPH_PREDICATES = Object.freeze(
  [
    descriptor('describes_material', '材质说明', 'material', ['product.material']),
    descriptor('describes_process', '工艺说明', 'process', [
      'company.manufacturing_process',
      'product.manufacturing_process',
    ]),
    descriptor('describes_facility', '设施说明', 'facility', ['company.facility']),
    descriptor('reports_certification', '认证声明', 'certification', [
      'company.certification',
      'product.certification',
    ]),
    descriptor('describes_application', '应用说明', 'application', ['product.application']),
    descriptor('describes_capability', '能力与条件说明', 'capability', [
      'company.capability',
      'company.production_capacity',
      'company.quality_control',
      'company.customization',
      'product.customization',
    ]),
    {
      predicate: 'manufactures',
      label: '制造关系（人工确认）',
      object_type: 'product',
      subject_type: 'company',
      subject_field: 'company.manufactured_products',
      object_field: 'product.manufacturer',
      projection: null,
    },
    {
      predicate: 'supplies_product',
      label: '供应关系（人工确认）',
      object_type: 'product',
      subject_type: 'company',
      subject_field: 'company.supplied_products',
      object_field: 'product.supplier',
      projection: null,
    },
  ].map((row) =>
    Object.freeze({ ...row, ...(row.fields ? { fields: Object.freeze(row.fields) } : {}) }),
  ),
);

export const GRAPH_LIMITS = Object.freeze({
  page: 200,
  offset: 5000,
  evidence: 8,
  entities: 50,
  registered_entities: 1000,
  facts_per_entity: 20000,
  scan_edges: 5000,
  snapshots: 100,
});
const definitions = new Map(GRAPH_PREDICATES.map((row) => [row.predicate, row]));
const projectedFields = new Map(
  GRAPH_PREDICATES.flatMap((row) => (row.fields ?? []).map((field) => [field, row])),
);
const primaryTypes = new Set(['company', 'product']);
const descriptorTypes = new Set(
  GRAPH_PREDICATES.filter((row) => row.fields).map((row) => row.object_type),
);
const liveStatuses = new Set(['candidate', 'confirmed']);
const inactiveReasons = new Set([
  'ENTITY_UNAVAILABLE',
  'EVIDENCE_MISSING',
  'EVIDENCE_CHANGED',
  'EVIDENCE_RETIRED',
  'EVIDENCE_STALE',
  'EVIDENCE_NOT_FRESH',
]);
const decode = (row) => (row ? JSON.parse(row.data) : null);
const cleanValue = (value) => value.trim().replace(/\s+/g, ' ');
const sourceKey = (id, revision) => JSON.stringify([id, String(revision)]);
const copy = (value) => structuredClone(value);

function sync(value, name) {
  if (value && typeof value.then === 'function')
    throw new KnowledgeError('ASYNC_GRAPH_CALLBACK', `${name} must complete synchronously`);
  return value;
}
function bounded(value, name, max, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new KnowledgeError(
      'INVALID_GRAPH_QUERY',
      `${name} must be an integer from ${min} to ${max}`,
    );
  return value;
}
function boolean(value, name) {
  if (typeof value !== 'boolean')
    throw new KnowledgeError('INVALID_GRAPH_QUERY', `${name} must be boolean`);
  return value;
}
function entityNode(entity) {
  return { ...entity, key: entityKey(entity), kind: 'entity' };
}
function statementNode(type, label) {
  const value = requireText(label, 'object.label', 2000);
  const id = stableId(type, value);
  return { type, id, label: value, key: `${type}:${id}`, kind: 'statement' };
}
function factVersion(fact) {
  return stableId(fact.id, fact.entity_key, fact.field, fact.value, fact.evidence);
}
function mentions(value, entity) {
  return [entity.id, entity.label].some((name) => {
    if (/^[A-Za-z0-9_-]+$/.test(name)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`).test(value);
    }
    return value.includes(name);
  });
}

/** A tenant-bound graph projection and reviewed relationship ledger; core facts remain authoritative. */
export function openKnowledgeGraph({
  databasePath,
  enterpriseId,
  actorId,
  writeGuard = () => {},
  resolveEntity,
  getKnowledge,
  listEntities,
  now = Date.now,
}) {
  requireText(databasePath, 'databasePath', 4096);
  requireText(enterpriseId, 'enterpriseId', 200);
  requireText(actorId, 'actorId', 200);
  for (const [name, callback] of Object.entries({
    writeGuard,
    resolveEntity,
    getKnowledge,
    listEntities,
    now,
  }))
    if (typeof callback !== 'function')
      throw new KnowledgeError('INVALID_GRAPH_CALLBACK', `${name} must be a synchronous function`);
  function guard() {
    if (sync(writeGuard(), 'writeGuard') === false)
      throw new KnowledgeError(
        'WRITE_GUARD_REJECTED',
        'This execution no longer owns the write lease',
      );
  }
  function timestamp() {
    const value = sync(now(), 'now');
    if (!Number.isFinite(value))
      throw new KnowledgeError('INVALID_CLOCK', 'now must return milliseconds');
    return new Date(value).toISOString();
  }
  guard();
  if (databasePath !== ':memory:')
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databasePath);
  if (databasePath !== ':memory:') chmodSync(databasePath, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS kg_relations (
      tenant TEXT NOT NULL, id TEXT NOT NULL, subject_key TEXT NOT NULL,
      object_key TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(tenant,id)
    );
    CREATE INDEX IF NOT EXISTS kg_relations_subject ON kg_relations(tenant,subject_key);
    CREATE INDEX IF NOT EXISTS kg_relations_object ON kg_relations(tenant,object_key);
    CREATE TABLE IF NOT EXISTS kg_receipts (
      tenant TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, edge_id TEXT NOT NULL,
      PRIMARY KEY(tenant,id)
    );
    CREATE TABLE IF NOT EXISTS kg_events (
      tenant TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,id)
    );
  `);

  function transaction(fn, validate = () => {}) {
    guard();
    db.exec('BEGIN IMMEDIATE');
    try {
      guard();
      const result = sync(fn(), 'graph transaction');
      guard();
      sync(validate(), 'graph validation');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function canonical(input) {
    const expected =
      typeof input === 'string' ? requireText(input, 'entity', 220) : entityKey(input);
    const value = sync(resolveEntity(input), 'resolveEntity');
    if (!value)
      throw new KnowledgeError('ENTITY_NOT_FOUND', 'Select a registered company or product');
    const entity = normalizeEntity(value);
    if (entityKey(entity) !== expected || entity.id === '__intake__')
      throw new KnowledgeError(
        'GRAPH_ENTITY_MISMATCH',
        'The resolver must return the requested registered entity',
      );
    return entity;
  }
  function reader({ boundedRead = false } = {}) {
    const cache = new Map();
    return {
      get(entity) {
        const key = entityKey(entity);
        if (!cache.has(key)) {
          if (boundedRead && cache.size >= GRAPH_LIMITS.snapshots)
            throw new KnowledgeError('GRAPH_SCAN_LIMIT', 'Narrow the graph query to one entity');
          const registered = canonical(entity);
          const knowledge = sync(getKnowledge(registered), 'getKnowledge');
          if (
            !knowledge ||
            entityKey(knowledge.entity) !== key ||
            !Array.isArray(knowledge.facts) ||
            knowledge.facts.length > GRAPH_LIMITS.facts_per_entity ||
            !Array.isArray(knowledge.sources) ||
            knowledge.sources.length > GRAPH_LIMITS.facts_per_entity
          )
            throw new KnowledgeError(
              'INVALID_GRAPH_SNAPSHOT',
              'Return bounded, entity-scoped core facts and sources',
            );
          const facts = new Map();
          const values = new Map();
          for (const fact of knowledge.facts) {
            if (fact.entity_key !== key)
              throw new KnowledgeError(
                'GRAPH_ENTITY_MISMATCH',
                'Core evidence must belong to the requested entity',
              );
            requireText(fact.id, 'fact.id', 200);
            requireText(fact.field, 'fact.field', 100);
            requireText(fact.value, 'fact.value', 2000);
            if (
              !fact.field.startsWith(`${entity.type}.`) ||
              !Array.isArray(fact.evidence) ||
              fact.evidence.length < 1 ||
              fact.evidence.length > GRAPH_LIMITS.evidence ||
              facts.has(fact.id)
            )
              throw new KnowledgeError(
                'INVALID_GRAPH_SNAPSHOT',
                'Core facts need unique IDs and bounded evidence',
              );
            facts.set(fact.id, copy(fact));
            if (!fact.stale && liveStatuses.has(fact.status)) {
              if (!values.has(fact.field)) values.set(fact.field, new Set());
              values.get(fact.field).add(cleanValue(fact.value));
            }
          }
          const sources = new Map(
            knowledge.sources.map((source) => [
              sourceKey(source.source_id, source.revision),
              copy(source),
            ]),
          );
          cache.set(key, {
            entity: registered,
            facts,
            sources,
            disputed: new Set(
              [...values].filter(([, found]) => found.size > 1).map(([field]) => field),
            ),
            freshness: knowledge.freshness?.status ?? null,
          });
        }
        return cache.get(key);
      },
    };
  }
  function savedEvidence(entity, fact) {
    return {
      entity,
      fact_id: fact.id,
      field: fact.field,
      value: fact.value,
      fact_version: factVersion(fact),
      source_evidence: copy(fact.evidence),
    };
  }
  function evidenceState(saved, context) {
    let snapshot;
    try {
      snapshot = context.get(saved.entity);
    } catch (error) {
      if (error.code === 'ENTITY_NOT_FOUND')
        return {
          blocked: ['ENTITY_UNAVAILABLE'],
          evidence: { ...saved, source_evidence: [] },
          source_versions: [],
        };
      throw error;
    }
    const fact = snapshot.facts.get(saved.fact_id);
    if (!fact)
      return {
        blocked: ['EVIDENCE_MISSING'],
        evidence: { ...saved, entity: snapshot.entity, source_evidence: [] },
        source_versions: [],
      };
    const blocked = [];
    if (factVersion(fact) !== saved.fact_version) blocked.push('EVIDENCE_CHANGED');
    if (!liveStatuses.has(fact.status)) blocked.push('EVIDENCE_RETIRED');
    else if (fact.status !== 'confirmed') blocked.push('EVIDENCE_UNCONFIRMED');
    if (snapshot.disputed.has(fact.field)) blocked.push('EVIDENCE_CONFLICT');
    const references = [];
    const source_versions = [];
    for (const ref of saved.source_evidence) {
      const source = snapshot.sources.get(sourceKey(ref.source_id, ref.source_revision));
      const current =
        source?.active === true &&
        source.lifecycle === 'current' &&
        source.is_current_version !== false &&
        source.review_state !== 'rejected' &&
        source.sha256 === ref.sha256 &&
        source.enterprise_id === enterpriseId;
      source_versions.push({
        source_id: ref.source_id,
        revision: String(ref.source_revision),
        sha256: ref.sha256,
        generation: source?.generation ?? null,
        lifecycle: source?.lifecycle ?? 'missing',
        active: current,
      });
      if (current) references.push(copy(ref));
    }
    if (fact.stale || !references.length) blocked.push('EVIDENCE_STALE');
    if (
      saved.source_evidence.some((ref) => ref.source_id.startsWith('library:')) &&
      snapshot.freshness !== 'ready'
    )
      blocked.push('EVIDENCE_NOT_FRESH');
    return {
      blocked,
      evidence: { ...saved, entity: snapshot.entity, source_evidence: references },
      source_versions,
      fact_status: fact.status,
      freshness: snapshot.freshness,
    };
  }
  function decorate(row, context, history = false) {
    const states = row.evidence.map((ref) => evidenceState(ref, context));
    const blocked = new Set(states.flatMap((state) => state.blocked));
    function currentNode(node) {
      if (node.kind !== 'entity') return node;
      try {
        return entityNode(canonical(node));
      } catch (error) {
        if (error.code === 'ENTITY_NOT_FOUND') blocked.add('ENTITY_UNAVAILABLE');
        else throw error;
        return node;
      }
    }
    const subject = currentNode(row.subject);
    const object = currentNode(row.object);
    const result = {
      ...row,
      subject,
      object,
      evidence: states.map((state) => state.evidence),
      source_versions: [
        ...new Map(
          states
            .flatMap((state) => state.source_versions)
            .map((source) => [sourceKey(source.source_id, source.revision), source]),
        ).values(),
      ],
      blocked_reasons: [...blocked].sort(),
      stale: [...blocked].some((reason) => inactiveReasons.has(reason)),
      usable: row.status === 'confirmed' && blocked.size === 0,
      ...(history ? { evidence_snapshot: copy(row.evidence) } : {}),
      ...(history && row.origin !== 'derived'
        ? { endpoint_snapshot: { subject: copy(row.subject), object: copy(row.object) } }
        : {}),
    };
    return {
      ...result,
      version: stableId(
        result,
        states.map(({ fact_status, freshness }) => ({ fact_status, freshness })),
      ),
    };
  }
  function assertCurrent(edge, confirmed = false) {
    if (edge.stale || (confirmed && edge.blocked_reasons.length))
      throw new KnowledgeError(
        'GRAPH_EVIDENCE_UNAVAILABLE',
        `Resolve current evidence before review: ${edge.blocked_reasons.join(', ')}`,
      );
  }
  function get(id) {
    const row = decode(
      db.prepare('SELECT data FROM kg_relations WHERE tenant=? AND id=?').get(enterpriseId, id),
    );
    if (!row)
      throw new KnowledgeError(
        'GRAPH_RELATION_NOT_FOUND',
        'Relationship not found in this enterprise',
      );
    return row;
  }
  function event(action, row, reason) {
    const value = {
      id: randomUUID(),
      action,
      actor_id: actorId,
      created_at: timestamp(),
      edge_id: row.id,
      revision: row.revision,
      status: row.status,
      reason,
      evidence_versions: row.evidence.map(({ entity, fact_id, fact_version }) => ({
        entity_key: entityKey(entity),
        fact_id,
        fact_version,
      })),
    };
    db.prepare('INSERT INTO kg_events VALUES (?,?,?)').run(
      enterpriseId,
      value.id,
      JSON.stringify(value),
    );
  }
  function receipt(requestId, digest) {
    if (!requestId) return null;
    const previous = db
      .prepare('SELECT digest,edge_id FROM kg_receipts WHERE tenant=? AND id=?')
      .get(enterpriseId, requestId);
    if (!previous) return null;
    if (previous.digest !== digest)
      throw new KnowledgeError(
        'REQUEST_ID_CONFLICT',
        'This request_id was already used for a different graph operation',
      );
    return get(previous.edge_id);
  }
  function save(row, requestId, digest) {
    db.prepare('INSERT OR REPLACE INTO kg_relations VALUES (?,?,?,?,?,?)').run(
      enterpriseId,
      row.id,
      row.subject.key,
      row.object.key,
      row.status,
      JSON.stringify(row),
    );
    if (requestId)
      db.prepare('INSERT OR IGNORE INTO kg_receipts VALUES (?,?,?,?)').run(
        enterpriseId,
        requestId,
        digest,
        row.id,
      );
  }
  function supported(row, definition) {
    for (const ref of row.evidence) {
      if (definition.fields) {
        if (
          entityKey(ref.entity) !== row.subject.key ||
          !definition.fields.includes(ref.field) ||
          ref.value !== row.object.label
        )
          throw new KnowledgeError(
            'GRAPH_UNSUPPORTED_RELATION',
            'A descriptor must preserve the complete supporting field value',
          );
      } else {
        const subjectEvidence =
          entityKey(ref.entity) === row.subject.key && ref.field === definition.subject_field;
        const objectEvidence =
          entityKey(ref.entity) === row.object.key && ref.field === definition.object_field;
        if (
          (!subjectEvidence && !objectEvidence) ||
          !mentions(ref.value, subjectEvidence ? row.object : row.subject)
        )
          throw new KnowledgeError(
            'GRAPH_UNSUPPORTED_RELATION',
            'Company/product links need an explicit relationship field naming the other endpoint',
          );
      }
    }
  }

  function propose({
    subject: inputSubject,
    predicate,
    object: inputObject,
    evidence,
    reason,
    origin = 'human',
    request_id,
  } = {}) {
    const subject = entityNode(canonical(inputSubject));
    const definition = definitions.get(requireText(predicate, 'predicate', 100));
    if (!definition)
      throw new KnowledgeError('INVALID_GRAPH_PREDICATE', 'Select a supported graph predicate');
    const object = primaryTypes.has(inputObject?.type)
      ? entityNode(canonical(inputObject))
      : descriptorTypes.has(inputObject?.type)
        ? statementNode(inputObject.type, inputObject.label)
        : null;
    if (
      !object ||
      object.type !== definition.object_type ||
      (definition.subject_type && subject.type !== definition.subject_type) ||
      (definition.fields &&
        !definition.fields.some((field) => field.startsWith(`${subject.type}.`)))
    )
      throw new KnowledgeError(
        'INVALID_GRAPH_ENDPOINTS',
        'The endpoints do not match this predicate',
      );
    if (!Array.isArray(evidence) || !evidence.length || evidence.length > GRAPH_LIMITS.evidence)
      throw new KnowledgeError(
        'GRAPH_EVIDENCE_REQUIRED',
        'Provide one to eight scoped core fact references',
      );
    const refs = evidence
      .map((ref) => ({
        entity: canonical(ref?.entity),
        fact_id: requireText(ref?.fact_id, 'fact_id', 200),
      }))
      .sort((a, b) =>
        `${entityKey(a.entity)}:${a.fact_id}`.localeCompare(`${entityKey(b.entity)}:${b.fact_id}`),
      );
    if (new Set(refs.map((ref) => `${entityKey(ref.entity)}:${ref.fact_id}`)).size !== refs.length)
      throw new KnowledgeError('GRAPH_EVIDENCE_REQUIRED', 'Evidence references must be unique');
    const explanation = requireText(reason, 'reason', 2000);
    if (!['human', 'model'].includes(origin))
      throw new KnowledgeError('INVALID_GRAPH_ORIGIN', 'Origin must be human or model');
    const requestId = request_id === undefined ? null : requireText(request_id, 'request_id', 200);
    const digest = stableId(
      'propose',
      subject.key,
      predicate,
      object.key,
      refs.map((ref) => ({ entity_key: entityKey(ref.entity), fact_id: ref.fact_id })),
      explanation,
      origin,
    );
    let check;
    return transaction(
      () => {
        const previous = receipt(requestId, digest);
        if (previous) return decorate(previous, reader());
        const context = reader();
        const row = {
          id: randomUUID(),
          revision: 1,
          subject,
          predicate,
          object,
          evidence: refs.map((ref) => {
            const fact = context.get(ref.entity).facts.get(ref.fact_id);
            if (!fact)
              throw new KnowledgeError(
                'GRAPH_EVIDENCE_NOT_FOUND',
                'Evidence fact not found in the selected entity',
              );
            return savedEvidence(ref.entity, fact);
          }),
          status: 'candidate',
          origin,
          projection: null,
          reason: explanation,
          created_at: timestamp(),
          created_by: actorId,
        };
        supported(row, definition);
        row.statements = [...new Set(row.evidence.map((ref) => ref.value))];
        const result = decorate(row, context);
        assertCurrent(result);
        save(row, requestId, digest);
        event('graph.proposed', row, explanation);
        check = () => {
          const current = decorate(row, reader());
          assertCurrent(current);
          if (current.version !== result.version)
            throw new KnowledgeError(
              'GRAPH_EVIDENCE_CHANGED',
              'Evidence changed before the relationship was saved',
            );
        };
        return result;
      },
      () => check?.(),
    );
  }

  function review({ id, action, reason, request_id } = {}) {
    const edgeId = requireText(id, 'id', 200);
    if (!['confirm', 'reject', 'withdraw'].includes(action))
      throw new KnowledgeError('INVALID_GRAPH_REVIEW', 'Use confirm, reject or withdraw');
    const explanation = requireText(reason, 'reason', 2000);
    const requestId = request_id === undefined ? null : requireText(request_id, 'request_id', 200);
    const digest = stableId('review', edgeId, action, explanation);
    let check;
    return transaction(
      () => {
        const previous = receipt(requestId, digest);
        if (previous) return decorate(previous, reader());
        const row = get(edgeId);
        const status = { confirm: 'confirmed', reject: 'rejected', withdraw: 'withdrawn' }[action];
        if (
          row.status !== status &&
          !(row.status === 'candidate' || (row.status === 'confirmed' && action === 'withdraw'))
        )
          throw new KnowledgeError(
            'GRAPH_REVIEW_CONFLICT',
            'Closed relationships cannot be restored; propose a new relationship',
          );
        const context = reader();
        if (action === 'confirm') assertCurrent(decorate(row, context), true);
        const changed = row.status !== status;
        const reviewed = changed
          ? {
              ...row,
              status,
              revision: row.revision + 1,
              reviewed_at: timestamp(),
              reviewed_by: actorId,
              review_reason: explanation,
            }
          : row;
        save(reviewed, requestId, digest);
        if (changed) event(`graph.${action}`, reviewed, explanation);
        const result = decorate(reviewed, context);
        if (action === 'confirm')
          check = () => {
            const current = decorate(reviewed, reader());
            assertCurrent(current, true);
            if (current.version !== result.version)
              throw new KnowledgeError(
                'GRAPH_EVIDENCE_CHANGED',
                'Evidence changed before human review was saved',
              );
          };
        return result;
      },
      () => check?.(),
    );
  }

  function projected(entity, fact, definition) {
    return {
      id: `derived:${stableId(enterpriseId, entityKey(entity), fact.id, definition.predicate)}`,
      revision: 1,
      subject: entityNode(entity),
      predicate: definition.predicate,
      object: statementNode(definition.object_type, fact.value),
      evidence: [savedEvidence(entity, fact)],
      statements: [fact.value],
      status: fact.status,
      origin: 'derived',
      projection: 'whole_field_statement',
      created_at: fact.created_at,
      reviewed_at: fact.reviewed_at,
      reviewed_by: fact.reviewed_by,
    };
  }

  function read({
    entity: input,
    includeCandidates = false,
    includeHistory = false,
    limit = 100,
    offset = 0,
    entity_offset = 0,
  } = {}) {
    bounded(limit, 'limit', GRAPH_LIMITS.page, 1);
    bounded(offset, 'offset', GRAPH_LIMITS.offset);
    bounded(entity_offset, 'entity_offset', GRAPH_LIMITS.registered_entities);
    boolean(includeCandidates, 'includeCandidates');
    boolean(includeHistory, 'includeHistory');
    if (input && entity_offset)
      throw new KnowledgeError(
        'INVALID_GRAPH_QUERY',
        'entity_offset applies only to a global query',
      );
    const registered = input ? [canonical(input)] : sync(listEntities(), 'listEntities');
    if (!Array.isArray(registered) || registered.length > GRAPH_LIMITS.registered_entities)
      throw new KnowledgeError('INVALID_GRAPH_SNAPSHOT', 'Return at most 1000 registered entities');
    const sorted = registered
      .map((item) => canonical(item))
      .sort((a, b) => entityKey(a).localeCompare(entityKey(b)));
    if (new Set(sorted.map(entityKey)).size !== sorted.length)
      throw new KnowledgeError('INVALID_GRAPH_SNAPSHOT', 'Registered entities must be unique');
    const selected = sorted.slice(entity_offset, entity_offset + GRAPH_LIMITS.entities);
    const keys = selected.map(entityKey);
    const context = reader({ boundedRead: true });
    const rows = [];
    let scanTruncated = false;
    const include = (edge) =>
      includeHistory ||
      edge.usable ||
      (includeCandidates &&
        edge.origin !== 'derived' &&
        edge.status === 'candidate' &&
        !edge.stale);
    outer: for (const target of selected) {
      const snapshot = context.get(target);
      for (const fact of snapshot.facts.values()) {
        const definition = projectedFields.get(fact.field);
        if (!definition || (fact.status !== 'confirmed' && !(includeHistory && fact.reviewed_at)))
          continue;
        if (rows.length >= GRAPH_LIMITS.scan_edges) {
          scanTruncated = true;
          break outer;
        }
        const edge = decorate(projected(target, fact, definition), context, includeHistory);
        if (include(edge)) rows.push(edge);
      }
    }
    if (keys.length && !scanTruncated) {
      const placeholders = keys.map(() => '?').join(',');
      const stored = db
        .prepare(
          `SELECT data FROM kg_relations WHERE tenant=? AND
        (subject_key IN (${placeholders}) OR object_key IN (${placeholders})) ORDER BY id LIMIT ?`,
        )
        .all(enterpriseId, ...keys, ...keys, GRAPH_LIMITS.scan_edges + 1);
      if (stored.length > GRAPH_LIMITS.scan_edges) scanTruncated = true;
      for (const raw of stored.slice(0, GRAPH_LIMITS.scan_edges)) {
        if (rows.length >= GRAPH_LIMITS.scan_edges) {
          scanTruncated = true;
          break;
        }
        let edge;
        try {
          edge = decorate(decode(raw), context, includeHistory);
        } catch (error) {
          if (error.code !== 'GRAPH_SCAN_LIMIT') throw error;
          scanTruncated = true;
          break;
        }
        if (include(edge)) rows.push(edge);
      }
    }
    rows.sort((a, b) => a.id.localeCompare(b.id));
    const edges = rows.slice(offset, offset + limit);
    const nodes = [
      ...new Map(
        edges.flatMap((edge) => [edge.subject, edge.object]).map((node) => [node.key, node]),
      ).values(),
    ];
    const hasMoreEntities = !input && entity_offset + selected.length < sorted.length;
    const scope = {
      entity: input ? keys[0] : null,
      entity_offset,
      entities_scanned: selected.length,
    };
    const payload = {
      schema_version: '1.0',
      scope,
      nodes,
      edges,
      total: rows.length,
      limit,
      offset,
      has_more: offset + edges.length < rows.length,
      next_offset: offset + edges.length < rows.length ? offset + edges.length : null,
      truncated: scanTruncated || hasMoreEntities,
      scan_truncated: scanTruncated,
      next_entity_offset: hasMoreEntities ? entity_offset + selected.length : null,
    };
    return {
      ...payload,
      version: stableId(
        scope,
        includeCandidates,
        includeHistory,
        rows.map((row) => [row.id, row.version]),
        {
          truncated: payload.truncated,
          scan_truncated: payload.scan_truncated,
          next_entity_offset: payload.next_entity_offset,
        },
      ),
      generated_at: timestamp(),
    };
  }
  function audit({ limit = 100, offset = 0 } = {}) {
    bounded(limit, 'limit', GRAPH_LIMITS.page, 1);
    bounded(offset, 'offset', GRAPH_LIMITS.offset);
    const events = db
      .prepare('SELECT data FROM kg_events WHERE tenant=? ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(enterpriseId, limit + 1, offset)
      .map(decode);
    return { events: events.slice(0, limit), limit, offset, has_more: events.length > limit };
  }
  return { propose, review, read, audit, close: () => db.close() };
}
