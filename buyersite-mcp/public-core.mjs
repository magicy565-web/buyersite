import { AdapterError, boundedString, canonicalPath, fetchJson, requireThat } from './http.mjs';

const SHA = /^[a-f0-9]{64}$/;
const words = (value) => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const stop = new Set('a an the and or for to of in is are what which how does can could please with be on from this that'.split(' '));
function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new AdapterError('INVALID_PUBLIC_KNOWLEDGE'); }
  requireThat(url.protocol === 'https:' && !url.username && !url.password, 'INVALID_PUBLIC_KNOWLEDGE');
  return url;
}
const str = (value, max = 4000) => boundedString(value, max, 'INVALID_PUBLIC_KNOWLEDGE');
function array(value, max) {
  requireThat(Array.isArray(value) && value.length <= max, 'INVALID_PUBLIC_KNOWLEDGE');
  return value;
}
function optionalText(value, max) {
  return value == null ? null : str(value, max);
}

export function publicConfig(env) {
  const origin = httpsUrl(env.BUYERSITE_ORIGIN);
  requireThat(origin.pathname === '/' && !origin.search && !origin.hash, 'ORIGIN_MUST_BE_HTTPS_ORIGIN');
  return { origin: origin.origin, editionId: boundedString(env.BUYERSITE_EDITION_ID, 120, 'EDITION_ID_REQUIRED') };
}

// Consume only the versioned, public export. Never use private source snapshots.
export function projectKnowledge(raw, config) {
  requireThat(raw?.schema_version === 'buyer-knowledge-v1' &&
    raw.edition_id === config.editionId && raw.publication?.visibility === 'public' &&
    typeof raw.revision === 'string' && SHA.test(raw.revision), 'PUBLIC_EDITION_MISMATCH');
  const origin = httpsUrl(raw.publication.url);
  requireThat(origin.origin === config.origin && origin.pathname === '/' &&
    !origin.search && !origin.hash, 'PUBLIC_EDITION_MISMATCH');
  const evidence = array(raw.evidence, 5000).map((fact) => ({
    evidence_id: str(fact.evidence_id, 120), claim: str(fact.claim, 400),
    value: str(fact.value, 3000), source_url: httpsUrl(fact.source_url).href,
    status: str(fact.status, 80), captured_at: optionalText(fact.captured_at, 80),
    valid_until: optionalText(fact.valid_until, 80),
    verification: fact.verification === 'independently-verified' &&
      fact.status === 'independently-verified' ? 'independently-verified' : 'not-independently-verified',
  }));
  const facts = new Map(evidence.map((fact) => [fact.evidence_id, fact]));
  requireThat(facts.size === evidence.length, 'DUPLICATE_PUBLIC_EVIDENCE');
  const briefs = array(raw.briefs, 500).map((brief) => {
    const page_path = canonicalPath(brief.page_path);
    const url = httpsUrl(brief.url);
    requireThat(url.origin === config.origin && canonicalPath(url.pathname) === page_path &&
      !url.search && !url.hash, 'INVALID_PUBLIC_KNOWLEDGE');
    const evidence_ids = array(brief.evidence_ids, 100).map((id) => str(id, 120));
    requireThat(new Set(evidence_ids).size === evidence_ids.length &&
      evidence_ids.every((id) => facts.has(id)), 'UNKNOWN_PUBLIC_EVIDENCE');
    const questions = array(brief.questions, 100).map((q) => ({
      id: str(q.id, 120), label: str(q.label, 400), prompt: str(q.prompt, 2000),
    }));
    requireThat(new Set(questions.map((q) => q.id)).size === questions.length, 'DUPLICATE_PUBLIC_QUESTION');
    return {
      page_path, url: url.href, title: str(brief.title, 400),
      product_name: brief.product_name === '' || brief.product_name == null ? null : str(brief.product_name, 400),
      summary: str(brief.summary), evidence_ids, questions,
      unconfirmed: array(brief.unconfirmed, 100).map((u) => ({
        id: str(u.id, 120), label: str(u.label, 400), detail: str(u.detail), status: 'unconfirmed',
      })),
      enquiry_url: new URL('/enquiry?from=' + encodeURIComponent(brief.page_path), config.origin).href,
    };
  });
  requireThat(new Set(briefs.map((b) => b.page_path)).size === briefs.length, 'DUPLICATE_PUBLIC_BRIEF');
  const referenced = new Set(briefs.flatMap((b) => b.evidence_ids));
  return { edition_id: raw.edition_id, revision: raw.revision,
    publication: { name: str(raw.publication.name, 400), url: origin.href, visibility: 'public' },
    scope: str(raw.scope), briefs, evidence: evidence.filter((f) => referenced.has(f.evidence_id)) };
}

export function createPublicTools(config, fetchFn = fetch) {
  const knowledge = async () => projectKnowledge(
    await fetchJson(config.origin + '/buyer-data.json', {}, fetchFn), config);
  const envelope = (k) => ({ edition_id: k.edition_id, knowledge_revision: k.revision });
  const select = (k, path) => {
    const b = k.briefs.find((b) => b.page_path === canonicalPath(path));
    requireThat(b, 'PUBLIC_BRIEF_NOT_FOUND');
    return b;
  };
  const detail = (k, b) => ({ ...b, evidence: k.evidence.filter((f) => b.evidence_ids.includes(f.evidence_id)) });
  return {
    async get_site_profile() {
      const k = await knowledge();
      return { ...envelope(k), publication: k.publication, scope: k.scope,
        brief_count: k.briefs.length, evidence_count: k.evidence.length, inference_performed: false };
    },
    async list_buyer_readings({ offset = 0, limit = 20 } = {}) {
      requireThat(Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) &&
        limit >= 1 && limit <= 50, 'INVALID_PAGINATION');
      const k = await knowledge();
      return { ...envelope(k), total: k.briefs.length, readings: k.briefs.slice(offset, offset + limit)
        .map(({ page_path, url, title, product_name, summary }) => ({ page_path, url, title, product_name, summary })),
        next_offset: offset + limit < k.briefs.length ? offset + limit : null };
    },
    async search_public_evidence({ query, page_path, limit = 5 }) {
      const terms = [...new Set(words(boundedString(query, 200)).filter((w) => !stop.has(w)))].slice(0, 30);
      requireThat(Number.isInteger(limit) && limit >= 1 && limit <= 20, 'INVALID_LIMIT');
      const k = await knowledge();
      const briefs = page_path ? [select(k, page_path)] : k.briefs;
      const facts = new Map(k.evidence.map((f) => [f.evidence_id, f]));
      const results = [];
      for (const b of briefs) for (const id of b.evidence_ids) {
        const f = facts.get(id);
        const score = terms.reduce((sum, term) => sum +
          (words(f.claim).includes(term) ? 5 : 0) +
          (words(f.value).includes(term) ? 3 : 0) +
          (words(b.title).includes(term) ? 1 : 0), 0);
        if (score > 0) results.push({ score, ...f, page_path: b.page_path, article_url: b.url });
      }
      results.sort((a, b) => b.score - a.score || a.evidence_id.localeCompare(b.evidence_id) ||
        a.page_path.localeCompare(b.page_path));
      return { ...envelope(k), results: results.slice(0, limit), inference_performed: false };
    },
    async get_buyer_brief({ page_path }) {
      const k = await knowledge();
      return { ...envelope(k), brief: detail(k, select(k, page_path)), inference_performed: false };
    },
    async prepare_enquiry_draft({ page_path, question_ids = [], quantity, application, delivery }) {
      const k = await knowledge(), b = select(k, page_path);
      requireThat(Array.isArray(question_ids) && question_ids.length <= 30 &&
        new Set(question_ids).size === question_ids.length &&
        question_ids.every((id) => b.questions.some((q) => q.id === id)), 'UNKNOWN_PUBLIC_QUESTION');
      const requirements = {};
      for (const [key, value] of Object.entries({ quantity, application, delivery })) {
        if (value !== undefined) requirements[key] = boundedString(value, 500);
      }
      return { ...envelope(k), status: 'UNSENT_DRAFT', supplier_sent: false,
        page_path: b.page_path, enquiry_url: b.enquiry_url, title: b.title, requirements,
        questions: b.questions.filter((q) => question_ids.includes(q.id)),
        unconfirmed: b.unconfirmed, evidence: detail(k, b).evidence,
        next_step: 'Review the draft and explicitly submit it in the Buyer Site enquiry form. No receipt or supplier contact exists yet.' };
    },
  };
}
