import { useId, useState, type ReactNode, type SubmitEvent } from 'react';
import { agent as copy } from '../../i18n/agent';
import { UNITS, type AgentCase, type AgentDraft, type DraftEditFields } from '../../lib/case-agent';

type IconName = 'layers' | 'pin' | 'box' | 'file' | 'close' | 'send' | 'check';
const paths: Record<IconName, ReactNode> = {
  layers: <><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" /><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" /><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" /></>,
  pin: <><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" /><circle cx="12" cy="10" r="3" /></>,
  box: <><path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" /><path d="M12 22V12" /><path d="m3.29 7 8.71 5 8.71-5" /><path d="m7.5 4.27 9 5.15" /></>,
  file: <><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" /><path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" /></>,
  close: <path d="M18 6 6 18M6 6l12 12" />,
  send: <><path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" /><path d="m21.854 2.147-10.94 10.939" /></>,
  check: <path d="M20 6 9 17l-5-5" />,
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ca-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {paths[name]}
    </svg>
  );
}

type DraftBusy = 'idle' | 'confirming' | 'saving';

function EditForm({ draft, busy, error, onSave, onCancel }: { draft: AgentDraft; busy: boolean; error: string | null; onSave: (fields: DraftEditFields) => void; onCancel: () => void }) {
  const id = useId();
  const [quantity, setQuantity] = useState(String(draft.fields.quantity));
  const [unit, setUnit] = useState(draft.fields.unit);
  const [application, setApplication] = useState(draft.fields.application ?? '');
  const [destination, setDestination] = useState(draft.fields.destination);
  const [sample, setSample] = useState(draft.fields.sample_request);
  const [problem, setProblem] = useState('');
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const amount = Number(quantity);
    if (!Number.isFinite(amount) || amount <= 0) { setProblem(copy.fieldQuantityError); return; }
    if (!destination.trim()) { setProblem(copy.fieldDestinationError); return; }
    setProblem('');
    onSave({ quantity: amount, unit, application: application.trim(), destination: destination.trim(), sample_request: sample });
  }
  return (
    <form className="ca-edit" onSubmit={submit} noValidate>
      <div className="ca-edit-pair">
        <label htmlFor={id + 'q'}>{copy.fieldQuantity}
          <input id={id + 'q'} className="ca-input" type="number" inputMode="decimal" min="0" step="any" value={quantity} onChange={(event) => setQuantity(event.target.value)} aria-invalid={Boolean(problem) && !(Number(quantity) > 0)} />
        </label>
        <label htmlFor={id + 'u'}>{copy.fieldUnit}
          <select id={id + 'u'} className="ca-input" value={unit} onChange={(event) => setUnit(event.target.value)}>
            {(UNITS.includes(unit as (typeof UNITS)[number]) ? UNITS : [...UNITS, unit]).map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
      </div>
      <label htmlFor={id + 'a'}>{copy.fieldApplication}
        <input id={id + 'a'} className="ca-input" maxLength={200} value={application} onChange={(event) => setApplication(event.target.value)} />
      </label>
      <label htmlFor={id + 'd'}>{copy.fieldDestination}
        <input id={id + 'd'} className="ca-input" maxLength={120} value={destination} onChange={(event) => setDestination(event.target.value)} aria-invalid={Boolean(problem) && !destination.trim()} />
      </label>
      <label className="ca-check" htmlFor={id + 's'}>
        <input id={id + 's'} type="checkbox" checked={sample} onChange={(event) => setSample(event.target.checked)} />
        <span>{copy.fieldSample}</span>
      </label>
      {(problem || error) && <p className="ca-error" role="alert">{problem || error}</p>}
      <div className="ca-actions">
        <button type="submit" className="ca-primary" disabled={busy}>{busy ? copy.draftSaving : copy.draftSave}</button>
        <button type="button" className="ca-secondary" onClick={onCancel} disabled={busy}>{copy.draftCancel}</button>
      </div>
    </form>
  );
}

export function DraftCard({ draft, busy, error, onConfirm, onSave }: { draft: AgentDraft; busy: DraftBusy; error: string | null; onConfirm: () => void; onSave: (fields: DraftEditFields) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const titleId = useId();
  const { fields } = draft;
  const settled = draft.status === 'superseded' || draft.status === 'expired' || draft.status === 'confirmed';
  const message = draft.status === 'superseded' ? copy.draftSuperseded : draft.status === 'expired' ? copy.draftExpired : draft.status === 'confirmed' ? copy.draftConfirmed : '';
  return (
    <section className="ca-card ca-draft" aria-labelledby={titleId} data-draft-status={draft.status}>
      <h3 id={titleId}>{copy.draftTitle}</h3>
      <p className="ca-product">{draft.product.name || draft.product.title}</p>
      {editing && draft.status === 'open' ? (
        <EditForm draft={draft} busy={busy === 'saving'} error={error} onCancel={() => setEditing(false)}
          onSave={async (next) => { if (await onSave(next)) setEditing(false); }} />
      ) : (
        <>
          <ul className="ca-rows">
            <li><Icon name="layers" /><span>{`${fields.quantity} ${fields.unit}`}{fields.application ? ` · ${fields.application}` : ''}</span></li>
            <li><Icon name="pin" /><span>{`${copy.draftDeliver} ${fields.destination}`}</span></li>
            {fields.sample_request && <li><Icon name="box" /><span>{copy.draftSample}</span></li>}
          </ul>
          {draft.open_questions.length > 0 && !settled && (
            <div className="ca-open">
              <p className="ca-label">{copy.draftOpen}</p>
              <ul>{draft.open_questions.map((question) => <li key={question.id}>{question.label}</li>)}</ul>
            </div>
          )}
          {message && <p className="ca-settled" role="status">{message}</p>}
          {error && !settled && <p className="ca-error" role="alert">{error}</p>}
          {!settled && (
            <div className="ca-actions">
              <button type="button" className="ca-primary" onClick={onConfirm} disabled={busy !== 'idle' || draft.status !== 'open'}>
                {busy === 'confirming' || draft.status === 'confirming' ? copy.draftConfirming : copy.draftConfirm}
              </button>
              <button type="button" className="ca-secondary" onClick={() => setEditing(true)} disabled={busy !== 'idle' || draft.status !== 'open'}>{copy.draftEdit}</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

const stepsFor = (status: AgentCase['status']) => {
  if (status === 'under_review') return 2;
  if (status === 'sent' || status === 'quote_requested') return 3;
  if (status === 'quote_received') return 4;
  return 1;
};

export function CaseCard({ item, refreshing }: { item: AgentCase; refreshing: boolean }) {
  const titleId = useId();
  const reached = stepsFor(item.status);
  const steps = [copy.stepCreated, copy.stepReview, copy.stepRequested, copy.stepReceived];
  const terminal = item.status === 'no_match' || item.status === 'declined' || item.status === 'closed';
  return (
    <section className="ca-card ca-case" aria-labelledby={titleId} data-case-status={item.status}>
      <h3 id={titleId}>{copy.caseTitle} · {item.product.name || item.product.title}</h3>
      <p className="ca-product">{`${item.fields.quantity} ${item.fields.unit}`} · {copy.draftDeliver} {item.fields.destination}</p>
      {!terminal && <ol className="ca-steps">
        {steps.map((label, index) => {
          const state = item.status === 'quote_received' || index + 1 < reached ? 'done' : index + 1 === reached ? 'current' : 'todo';
          return (
            <li key={label} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="ca-step-mark" aria-hidden="true">{state === 'done' ? <Icon name="check" /> : index + 1}</span>
              <span>{label}</span>
            </li>
          );
        })}
      </ol>}
      {item.status === 'no_match' && <p className="ca-note">{copy.caseNoMatch}</p>}
      {item.status === 'under_review' && <p className="ca-note">{copy.caseUnderReview}</p>}
      {(item.status === 'sent' || item.status === 'quote_requested') && <p className="ca-note">{copy.caseSent}</p>}
      {item.status === 'declined' && <p className="ca-note">{copy.caseDeclined}</p>}
      {item.status === 'closed' && <p className="ca-note">{copy.caseClosed}</p>}
      {item.status === 'created' && <p className="ca-note">{item.outreach === 'email' ? copy.caseEmail : copy.caseManual}</p>}
      {item.requests.length > 0 && (
        <div className="ca-requests">
          <p className="ca-label">{copy.caseRequests}</p>
          <ul>
            {item.requests.map((request) => {
              const received = item.quotes.some((quote) => quote.supplier_name === request.supplier_name) || request.status === 'received';
              return <li key={request.id}><span>{request.supplier_name}</span><span className="ca-muted">{received ? copy.caseReceivedRow : copy.caseWaiting}</span></li>;
            })}
          </ul>
        </div>
      )}
      {refreshing && <p className="ca-muted" role="status">{copy.caseRefreshing}</p>}
      {item.quotes.length > 0 && (
        <div className="ca-quotes">
          <p className="ca-label">{copy.caseQuotes}</p>
          <p className="ca-note">{copy.caseQuotesHint}</p>
          {item.quotes.map((quote) => (
            <dl className="ca-quote" key={quote.id} data-expired={quote.is_expired}>
              <div><dt>{copy.quoteSupplier}</dt><dd>{quote.supplier_name}</dd></div>
              <div><dt>{copy.quotePrice}</dt><dd>{`${quote.currency} ${quote.unit_price} / ${item.fields.unit}`}</dd></div>
              <div><dt>{copy.quoteMoq}</dt><dd>{`${quote.moq} ${item.fields.unit}`}</dd></div>
              <div><dt>{copy.quoteLead}</dt><dd>{copy.days(quote.lead_time_days)}</dd></div>
              <div><dt>{copy.quoteTerm}</dt><dd>{quote.trade_term}</dd></div>
              <div><dt>{copy.quoteValid}</dt><dd>{quote.valid_until.slice(0, 10)}{quote.is_expired && <strong className="ca-expired"> · {copy.quoteExpired}</strong>}</dd></div>
              {quote.payment_terms && <div><dt>{copy.quotePayment}</dt><dd>{quote.payment_terms}</dd></div>}
              {quote.notes && <div><dt>{copy.quoteNotes}</dt><dd>{quote.notes}</dd></div>}
            </dl>
          ))}
        </div>
      )}
    </section>
  );
}
