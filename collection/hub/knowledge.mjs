// Live, confirmed-only knowledge retrieval. No cache of evidence or generated facts.
const key = (e) => `${e.type}:${e.id}`;
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
export const entityKey = (v) => {
  if (typeof v !== 'string' || !/^(company|product):[^\r\n]{1,200}$/.test(v))
    fail('INVALID_ENTITY');
  return v;
};
export function text(v, max = 500) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail('INVALID_TEXT');
  return v.trim();
}
export function integer(v, min, max) {
  if (!Number.isSafeInteger(v) || v < min || v > max) fail('INVALID_LIMIT');
  return v;
}
const concepts = [
  ['material', 'materials', '材质', '材料', '原材料'],
  ['certification', 'certificate', '认证', '证书'],
  ['lead time', 'delivery', '交期', '交货周期'],
  ['application', 'usage', '用途', '应用', '场景'],
  ['customization', 'custom', '定制', '客制'],
  ['capacity', '产能', '生产能力'],
  ['minimum order', 'moq', '起订量'],
  ['model', '型号'],
  ['size', 'dimensions', '尺寸', '规格'],
];
function terms(s) {
  s = s.normalize('NFKC').toLowerCase();
  const out = new Set(s.match(/[a-z0-9]+|\p{Script=Han}/gu) ?? []);
  for (const h of s.match(/\p{Script=Han}+/gu) ?? [])
    for (let i = 0; i + 1 < h.length; i++) out.add(h.slice(i, i + 2));
  for (let i = 0; i < concepts.length; i++)
    if (concepts[i].some((v) => s.includes(v))) out.add(`concept:${i}`);
  return out;
}
function lexical(q, d) {
  let n = 0;
  for (const t of q) if (d.has(t)) n += t.startsWith('concept:') ? 3 : t.length > 1 ? 2 : 0.5;
  return n;
}
function cosine(a, b) {
  if (
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    a.length !== b.length ||
    !a.length ||
    a.length > 4096 ||
    [...a, ...b].some((v) => !Number.isFinite(v))
  )
    fail('INVALID_EMBEDDING');
  let x = 0,
    y = 0,
    z = 0;
  for (let i = 0; i < a.length; i++) {
    x += a[i] * b[i];
    y += a[i] ** 2;
    z += b[i] ** 2;
  }
  return y && z ? x / Math.sqrt(y * z) : 0;
}
export function createKnowledgeHub({ unit, embed, maxEntities = 20, maxFacts = 128 }) {
  integer(maxEntities, 1, 100);
  integer(maxFacts, 1, 256);
  function scope(entities) {
    if (
      entities !== undefined &&
      (!Array.isArray(entities) || !entities.length || entities.length > maxEntities)
    )
      fail('INVALID_SCOPE');
    const available = unit.entities();
    const registered = new Set(available.map(key));
    const selected =
      entities === undefined
        ? [...registered].sort().slice(0, maxEntities)
        : [...new Set(entities.map(entityKey))];
    if (selected.some((e) => !registered.has(e))) fail('UNKNOWN_ENTITY');
    return {
      selected,
      omitted_entities: entities === undefined ? registered.size - selected.length : 0,
    };
  }
  function snapshot(e) {
    const s = unit.consumerKnowledge(entityKey(e));
    if (
      s?.schema_version !== '1.0' ||
      key(s.entity) !== e ||
      typeof s.version !== 'string' ||
      !Array.isArray(s.facts)
    )
      fail('INVALID_EXPORT');
    return s;
  }
  function verified(snapshots) {
    for (const s of snapshots)
      if (snapshot(key(s.entity)).version !== s.version) fail('KNOWLEDGE_CHANGED_RETRY');
  }
  const evidenceRows = (s) =>
    s.facts
      .filter(
        (f) =>
          typeof f.field === 'string' &&
          typeof f.value === 'string' &&
          typeof f.id === 'string' &&
          Array.isArray(f.evidence) &&
          f.evidence.length,
      )
      .map((f) => ({
        entity: key(s.entity),
        label: s.entity.label,
        knowledge_version: s.version,
        fact_id: f.id,
        field: f.field,
        value: f.value,
        evidence: f.evidence,
      }));
  async function search({ query, entities, limit = 10 } = {}) {
    query = text(query);
    integer(limit, 1, 30);
    const selected = scope(entities);
    const snapshots = selected.selected.map(snapshot);
    const q = terms(query);
    const all = snapshots
      .flatMap(evidenceRows)
      .map((row) => {
        const content = `${row.label} ${row.entity} ${row.field} ${row.value}`;
        return { row, content, lexical: lexical(q, terms(content)) };
      })
      .sort((a, b) => b.lexical - a.lexical || a.row.fact_id.localeCompare(b.row.fact_id));
    const bounded = all.slice(0, maxFacts);
    let mode = 'lexical_concepts';
    let embedding_status = 'not_configured';
    if (embed && bounded.length) {
      const vectors = await embed([query, ...bounded.map((r) => r.content.slice(0, 1500))]);
      if (!Array.isArray(vectors) || vectors.length !== bounded.length + 1)
        fail('INVALID_EMBEDDING');
      bounded.forEach((r, i) => {
        r.semantic = cosine(vectors[0], vectors[i + 1]);
      });
      mode = 'hybrid';
      embedding_status = 'used';
    }
    verified(snapshots);
    const hits = bounded
      .filter((r) => r.lexical > 0 || (r.semantic ?? 0) >= 0.45)
      .map((r) => ({
        ...r.row,
        lexical_score: r.lexical,
        semantic_score: r.semantic ?? null,
        score: r.lexical / (1 + r.lexical) + Math.max(0, r.semantic ?? 0),
      }))
      .sort((a, b) => b.score - a.score || a.fact_id.localeCompare(b.fact_id));
    return {
      mode,
      embedding_status,
      ...selected,
      omitted_facts: Math.max(0, all.length - bounded.length),
      incomplete_entities: snapshots.filter((s) => !s.ready).map((s) => key(s.entity)),
      hits: hits.slice(0, limit),
      more_hits: hits.length > limit,
      verified_at: new Date().toISOString(),
    };
  }
  async function ask(args) {
    const result = await search(args);
    // Extractive RAG: search hits are evidence, not an invented conclusion or a yes/no answer.
    return {
      ...result,
      status: result.hits.length ? 'evidence_found' : 'insufficient_evidence',
      answer_type: 'extractive_evidence',
      statements: result.hits.map(
        ({ entity, field, value, fact_id, knowledge_version, evidence }) => ({
          entity,
          field,
          value,
          citation: { fact_id, knowledge_version, evidence },
        }),
      ),
      limitation:
        'Retrieved statements are not proof of the question premise or a complete answer. Missing evidence is not a negative fact.',
    };
  }
  function profile({ entity } = {}) {
    scope([entity]);
    const s = snapshot(entity);
    const facts = evidenceRows(s);
    const graph = unit.graph.read({ entity, limit: 100 });
    const edges = (graph.edges ?? []).filter(
      (r) => r.usable === true && Array.isArray(r.evidence) && r.evidence.length,
    );
    verified([s]);
    const recheck = unit.graph.read({ entity, limit: 100 });
    if (
      JSON.stringify(edges.map((r) => [r.id, r.version])) !==
      JSON.stringify(
        (recheck.edges ?? [])
          .filter((r) => r.usable === true && Array.isArray(r.evidence) && r.evidence.length)
          .map((r) => [r.id, r.version]),
      )
    )
      fail('KNOWLEDGE_CHANGED_RETRY');
    return {
      entity: s.entity,
      version: s.version,
      ready: s.ready,
      completeness: s.completeness,
      open_questions: s.open_questions,
      blocked_reasons: s.blocked_reasons,
      disputed_fields: s.disputed_fields,
      facts: facts.slice(0, 100),
      omitted_facts: Math.max(0, facts.length - 100),
      relationships: edges,
      relationships_limited: Boolean(
        graph.has_more ||
        graph.truncated ||
        graph.pagination?.has_more ||
        graph.pagination?.truncated,
      ),
    };
  }
  function compare({ entities, field } = {}) {
    field = text(field, 200);
    const selected = scope(entities);
    if (entities === undefined || selected.selected.length < 2) fail('INVALID_COMPARISON_SCOPE');
    const snapshots = selected.selected.map(snapshot);
    const rows = snapshots.map((s) => ({
      entity: key(s.entity),
      version: s.version,
      facts: evidenceRows(s).filter((r) => r.field === field),
    }));
    verified(snapshots);
    return {
      field,
      rows,
      status: rows.every((r) => r.facts.length === 1)
        ? 'comparable_statements'
        : 'insufficient_evidence',
      rule: 'Exact field comparison only; preserve qualifications and units. No inferred equivalence or ranking.',
    };
  }
  function trace({ from, via, to } = {}) {
    // Real graph paths commonly end at a whole-field statement, for example
    // company -> product -> material. Use the exact node key from a profile;
    // never create a descriptor or split its qualifications to answer a query.
    const statementTarget =
      typeof to === 'string' &&
      /^(material|process|facility|certification|application|capability):[a-f0-9]{32}$/.test(to);
    const entityScope = statementTarget ? [from, via] : [from, via, to];
    const selected = scope(entityScope);
    if (selected.selected.length !== entityScope.length) fail('INVALID_TRACE_SCOPE');
    const snapshots = entityScope.map(snapshot);
    const read = (a, b, kind = 'entity') => {
      const graph = unit.graph.read({ entity: a, limit: 100 });
      return {
        version: graph.version,
        truncated: Boolean(graph.has_more || graph.truncated),
        edges: (graph.edges ?? []).filter(
          (r) =>
            r.usable === true &&
            r.subject?.kind === 'entity' &&
            r.subject.key === a &&
            r.object?.kind === kind &&
            r.object.key === b &&
            Array.isArray(r.evidence) &&
            r.evidence.length,
        ),
      };
    };
    const first = read(from, via),
      second = read(via, to, statementTarget ? 'statement' : 'entity');
    verified(snapshots);
    if (
      JSON.stringify(first) !== JSON.stringify(read(from, via)) ||
      JSON.stringify(second) !==
        JSON.stringify(read(via, to, statementTarget ? 'statement' : 'entity'))
    )
      fail('KNOWLEDGE_CHANGED_RETRY');
    return {
      status:
        first.edges.length && second.edges.length ? 'supported_path' : 'insufficient_evidence',
      from,
      via,
      to,
      first,
      second,
      rule: 'Two explicit confirmed edges are a trace, not a new transitive fact; preserve every statement, condition and source.',
    };
  }
  return { search, ask, profile, compare, trace, scope };
}
