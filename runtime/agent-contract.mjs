/**
 * Shapes the sourcing agent may return to the browser. Everything the upstream
 * sends is rebuilt field by field, so an unexpected key (a buyer id, a supplier
 * contact, a quote link) can never pass through the Worker.
 */
export class ContractError extends Error {}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const DRAFT_STATUSES = ['open', 'confirming', 'confirmed', 'superseded', 'expired'];
const CASE_STATUSES = ['created', 'under_review', 'sent', 'quote_requested', 'quote_received', 'no_match', 'declined', 'closed'];

function fail() { throw new ContractError('Unsupported agent response'); }
function object(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value; }
function list(value, max) { if (!Array.isArray(value) || value.length > max) fail(); return value; }
function text(value, max, { nullable = false, allowEmpty = false } = {}) {
  if (value == null && nullable) return null;
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value) || (!allowEmpty && !value.trim())) fail();
  return value;
}
function id(value, { nullable = false } = {}) {
  if (value == null && nullable) return null;
  if (typeof value !== 'string' || !ID.test(value)) fail();
  return value;
}
function count(value, max) { if (!Number.isInteger(value) || value < 0 || value > max) fail(); return value; }
function member(value, allowed) { if (!allowed.includes(value)) fail(); return value; }

function cleanFields(raw) {
  const fields = object(raw);
  if (typeof fields.quantity !== 'number' || !(fields.quantity > 0) || fields.quantity > 1_000_000_000) fail();
  return {
    quantity: fields.quantity,
    unit: text(fields.unit, 10),
    destination: text(fields.destination, 120),
    application: fields.application == null ? null : text(fields.application, 200),
    sample_request: fields.sample_request === true,
  };
}

function cleanProduct(raw) {
  const product = object(raw);
  return { name: text(product.name, 300, { allowEmpty: true }), title: text(product.title, 400) };
}

export function cleanDraft(raw) {
  const draft = object(raw);
  return {
    id: id(draft.id),
    revision: count(draft.revision, 10_000),
    status: member(draft.status, DRAFT_STATUSES),
    expires_at: text(draft.expires_at, 40),
    case_id: id(draft.case_id, { nullable: true }),
    page_path: text(draft.page_path, 240),
    product: cleanProduct(draft.product),
    fields: cleanFields(draft.fields),
    open_questions: list(draft.open_questions, 10).map((item) => ({ id: text(object(item).id, 120), label: text(item.label, 200) })),
  };
}

export function cleanCase(raw) {
  const value = object(raw);
  return {
    id: id(value.id),
    status: member(value.status, CASE_STATUSES),
    created_at: text(value.created_at, 40),
    product: cleanProduct(value.product),
    fields: cleanFields(value.fields),
    outreach: member(value.outreach, ['manual', 'email']),
    requests: list(value.requests, 10).map((item) => ({
      id: id(object(item).id), supplier_name: text(item.supplier_name, 200), status: text(item.status, 40), deadline: text(item.deadline, 40),
    })),
    quotes: list(value.quotes, 20).map((item) => ({
      id: id(object(item).id), supplier_name: text(item.supplier_name, 200), currency: text(item.currency, 8),
      unit_price: text(item.unit_price, 40), moq: count(item.moq, 1_000_000_000), lead_time_days: count(item.lead_time_days, 3_650),
      trade_term: text(item.trade_term, 20), valid_until: text(item.valid_until, 40), is_expired: item.is_expired === true,
      payment_terms: item.payment_terms == null ? null : text(item.payment_terms, 300),
      notes: item.notes == null ? null : text(item.notes, 1_000), submitted_at: text(item.submitted_at, 40),
    })),
  };
}

export function cleanChatExtras(data) {
  const extras = { capabilities: { model: false, drafts: false, cases: false } };
  if (data.capabilities != null) {
    const caps = object(data.capabilities);
    extras.capabilities = { model: caps.model === true, drafts: caps.drafts === true, cases: caps.cases === true };
  }
  if (data.draft != null) extras.draft = cleanDraft(data.draft);
  if (data.clarify != null) extras.clarify = { field: member(object(data.clarify).field, ['quantity', 'destination']) };
  return extras;
}

export function cleanState(data) {
  const state = object(data);
  const drafts = {};
  for (const [key, value] of Object.entries(object(state.drafts))) {
    if (Object.keys(drafts).length >= 50) fail();
    const draft = cleanDraft(value);
    if (draft.id !== key) fail();
    drafts[key] = draft;
  }
  const cases = {};
  for (const [key, value] of Object.entries(object(state.cases))) {
    if (Object.keys(cases).length >= 50) fail();
    const item = cleanCase(value);
    if (item.id !== key) fail();
    cases[key] = item;
  }
  return {
    messages: list(state.messages, 200).map((message) => ({
      id: count(object(message).id, 1_000_000_000),
      role: member(message.role, ['user', 'assistant']),
      kind: member(message.kind, ['text', 'clarify', 'draft', 'case']),
      text: text(message.text, 24_000),
      draft_id: id(message.draft_id, { nullable: true }),
      case_id: id(message.case_id, { nullable: true }),
    })),
    drafts,
    cases,
  };
}
