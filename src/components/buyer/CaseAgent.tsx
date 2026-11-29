import { useCallback, useEffect, useId, useReducer, useRef, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import { agent as copy } from '../../i18n/agent';
import { conversion } from '../../i18n/conversion';
import { sourcing as desk } from '../../i18n/sourcing';
import type { BuyerBrief } from '../../lib/buyer-brief';
import {
  AgentApiError, agentRequest, agentSession, pathKey,
  type AgentCase, type AgentDraft, type AgentState, type ChatReply, type ConfirmReply, type DraftEditFields,
} from '../../lib/case-agent';
import { CaseCard, DraftCard, Icon } from './CaseAgentCards';

type Item =
  | { id: string; role: 'user' | 'assistant'; kind: 'text' | 'clarify'; text: string }
  | { id: string; role: 'assistant'; kind: 'draft'; text: string; draftId: string }
  | { id: string; role: 'assistant'; kind: 'case'; text: string; caseId: string }
  | { id: string; role: 'assistant'; kind: 'notice'; text: string; retry?: string };

type State = { items: Item[]; drafts: Record<string, AgentDraft>; cases: Record<string, AgentCase> };
type Action =
  | { type: 'hydrate'; state: AgentState }
  | { type: 'reset' }
  | { type: 'user'; id: string; text: string }
  | { type: 'reply'; id: string; reply: ChatReply }
  | { type: 'notice'; id: string; text: string; retry?: string }
  | { type: 'dropNotices' }
  | { type: 'draft'; draft: AgentDraft }
  | { type: 'case'; case: AgentCase }
  | { type: 'confirmed'; id: string; case: AgentCase; draft: AgentDraft };

const empty: State = { items: [], drafts: {}, cases: {} };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'hydrate': {
      const items: Item[] = [];
      for (const message of action.state.messages) {
        const id = 'server-' + message.id;
        if (message.kind === 'draft' && message.draft_id && action.state.drafts[message.draft_id]) items.push({ id, role: 'assistant', kind: 'draft', text: message.text, draftId: message.draft_id });
        else if (message.kind === 'case' && message.case_id && action.state.cases[message.case_id]) items.push({ id, role: 'assistant', kind: 'case', text: message.text, caseId: message.case_id });
        else if (message.kind === 'text' || message.kind === 'clarify') items.push({ id, role: message.role, kind: message.kind, text: message.text });
      }
      return { items, drafts: action.state.drafts, cases: action.state.cases };
    }
    case 'reset': return empty;
    case 'user': return { ...state, items: [...state.items, { id: action.id, role: 'user', kind: 'text', text: action.text }] };
    case 'notice': return { ...state, items: [...state.items, { id: action.id, role: 'assistant', kind: 'notice', text: action.text, retry: action.retry }] };
    case 'dropNotices': return { ...state, items: state.items.filter((item) => item.kind !== 'notice') };
    case 'reply': {
      const { reply } = action;
      if (reply.draft) {
        const drafts = Object.fromEntries(Object.entries(state.drafts).map(([key, value]) => [key, value.status === 'open' && key !== reply.draft!.id ? { ...value, status: 'superseded' as const } : value]));
        drafts[reply.draft.id] = reply.draft;
        const exists = state.items.some((item) => item.kind === 'draft' && item.draftId === reply.draft!.id);
        return { ...state, drafts, items: exists ? state.items : [...state.items, { id: action.id, role: 'assistant', kind: 'draft', text: reply.answer, draftId: reply.draft.id }] };
      }
      return { ...state, items: [...state.items, { id: action.id, role: 'assistant', kind: reply.clarify ? 'clarify' : 'text', text: reply.answer }] };
    }
    case 'draft': return { ...state, drafts: { ...state.drafts, [action.draft.id]: action.draft } };
    case 'case': return { ...state, cases: { ...state.cases, [action.case.id]: action.case } };
    case 'confirmed': {
      const exists = state.items.some((item) => item.kind === 'case' && item.caseId === action.case.id);
      return {
        drafts: { ...state.drafts, [action.draft.id]: action.draft },
        cases: { ...state.cases, [action.case.id]: action.case },
        items: exists ? state.items : [...state.items, { id: action.id, role: 'assistant', kind: 'case', text: '', caseId: action.case.id }],
      };
    }
  }
}

type Props = { siteSlug: string; briefs: BuyerBrief[]; activePath: string; currentPath: string; guideHref: string; onSelectContext: (path: string) => void };
type Busy = 'idle' | 'confirming' | 'saving';

const uid = () => crypto.randomUUID();
const panelIsOpen = () => document.getElementById('buyer-assistant')?.hasAttribute('open') ?? false;

export default function CaseAgent({ siteSlug, briefs, activePath, currentPath, guideHref, onSelectContext }: Props) {
  const [state, dispatch] = useReducer(reducer, empty);
  const [restoring, setRestoring] = useState(false);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<Record<string, Busy>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const session = useRef<string | null>(null);
  const keys = useRef(new Map<string, string>());
  const inFlight = useRef(new Set<string>());
  const transcript = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerId = useId();
  const selectId = useId();
  const brief = briefs.find((item) => pathKey(item.page_path) === pathKey(activePath)) ?? null;
  const pagePath = brief?.page_path ?? '/';

  const setDraftBusy = (id: string, value: Busy) => setBusy((current) => ({ ...current, [id]: value }));
  const setDraftError = (id: string, message: string | null) => setErrors((current) => {
    const next = { ...current };
    if (message) next[id] = message; else delete next[id];
    return next;
  });

  const expire = useCallback(() => {
    session.current = null;
    agentSession.clear(siteSlug);
    dispatch({ type: 'reset' });
    dispatch({ type: 'notice', id: uid(), text: copy.errorExpired });
  }, [siteSlug]);

  const syncFromServer = useCallback(async () => {
    if (!session.current) return;
    try { dispatch({ type: 'hydrate', state: await agentRequest<AgentState>('/api/buyer/agent/state', { session: session.current }) }); }
    catch (error) { if (error instanceof AgentApiError && error.status === 401) expire(); }
  }, [expire]);

  useEffect(() => {
    const id = agentSession.read(siteSlug);
    if (panelIsOpen()) composer.current?.focus();
    if (!id) return;
    session.current = id;
    setRestoring(true);
    const controller = new AbortController();
    agentRequest<AgentState>('/api/buyer/agent/state', { session: id, signal: controller.signal })
      .then((restored) => dispatch({ type: 'hydrate', state: restored }))
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof AgentApiError && error.status === 401) { session.current = null; agentSession.clear(siteSlug); }
      })
      .finally(() => { if (!controller.signal.aborted) setRestoring(false); });
    return () => controller.abort();
  }, [siteSlug]);

  useEffect(() => {
    const element = transcript.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [state.items.length, sending, restoring]);

  const waiting = Object.values(state.cases).filter((item) => ['created', 'under_review', 'sent', 'quote_requested'].includes(item.status)).map((item) => item.id).join(',');
  useEffect(() => {
    if (!waiting) return;
    let running = false;
    const check = async () => {
      if (running || document.hidden || !panelIsOpen() || !session.current) return;
      running = true;
      try {
        for (const id of waiting.split(',')) {
          setRefreshing(id);
          try { dispatch({ type: 'case', case: (await agentRequest<{ case: AgentCase }>(`/api/buyer/agent/cases/${id}`, { session: session.current })).case }); }
          catch (error) { if (error instanceof AgentApiError && error.status === 401) { expire(); return; } }
        }
      } finally { running = false; setRefreshing(null); }
    };
    const timer = window.setInterval(check, 20_000);
    document.addEventListener('visibilitychange', check);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [waiting, expire]);

  async function attempt(message: string, echo: boolean, retried: boolean): Promise<void> {
    if (echo) dispatch({ type: 'user', id: uid(), text: message });
    try {
      const reply = await agentRequest<ChatReply>('/api/buyer/assistant', {
        method: 'POST', session: session.current,
        body: { message, page_path: pagePath, locale: document.documentElement.lang || 'en' },
      });
      session.current = reply.session_id;
      agentSession.write(siteSlug, reply.session_id);
      dispatch({ type: 'reply', id: uid(), reply });
    } catch (error) {
      if (error instanceof AgentApiError && error.status === 401 && !retried) { expire(); return attempt(message, true, true); }
      const known = error instanceof AgentApiError && (error.status === 429 || error.code === 'SOURCING_NOT_CONFIGURED') && error.message;
      dispatch({ type: 'notice', id: uid(), text: known || copy.errorSend, retry: message });
    }
  }

  async function send(message: string, echo = true) {
    const trimmed = message.trim();
    if (!trimmed || sending) return;
    dispatch({ type: 'dropNotices' });
    setSending(true);
    try { await attempt(trimmed, echo, false); } finally { setSending(false); }
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = text;
    if (!message.trim() || sending) return;
    setText('');
    void send(message);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter confirms a CJK composition; Safari reports that final keydown as keyCode 229.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  async function failedDraftCall(draft: AgentDraft, error: unknown, fallback: string) {
    if (error instanceof AgentApiError && error.status === 401) { expire(); return; }
    const refused = error instanceof AgentApiError && [404, 409, 410, 422].includes(error.status) && error.message;
    setDraftError(draft.id, refused || fallback);
    if (error instanceof AgentApiError && [404, 409, 410].includes(error.status)) await syncFromServer();
  }

  async function confirm(draft: AgentDraft) {
    if (inFlight.current.has(draft.id)) return;
    inFlight.current.add(draft.id);
    const keyName = `${draft.id}:${draft.revision}`;
    const key = keys.current.get(keyName) ?? uid();
    keys.current.set(keyName, key);
    setDraftBusy(draft.id, 'confirming');
    setDraftError(draft.id, null);
    try {
      const result = await agentRequest<ConfirmReply>(`/api/buyer/agent/drafts/${draft.id}/confirm`, {
        method: 'POST', session: session.current, key, body: { revision: draft.revision },
      });
      dispatch({ type: 'confirmed', id: uid(), case: result.case, draft: result.draft });
    } catch (error) { await failedDraftCall(draft, error, copy.errorConfirm); }
    finally { inFlight.current.delete(draft.id); setDraftBusy(draft.id, 'idle'); }
  }

  async function save(draft: AgentDraft, fields: DraftEditFields): Promise<boolean> {
    setDraftBusy(draft.id, 'saving');
    setDraftError(draft.id, null);
    try {
      const result = await agentRequest<{ draft: AgentDraft }>(`/api/buyer/agent/drafts/${draft.id}`, {
        method: 'PATCH', session: session.current, body: { revision: draft.revision, fields },
      });
      dispatch({ type: 'draft', draft: result.draft });
      return true;
    } catch (error) { await failedDraftCall(draft, error, copy.errorEdit); return false; }
    finally { setDraftBusy(draft.id, 'idle'); }
  }

  const drafts = Object.values(state.drafts);
  const latestCase = Object.values(state.cases).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const hasOpenDraft = drafts.some((item) => item.status === 'open');
  const caseStatusLabels: Record<AgentCase['status'], string> = {
    created: copy.statusCreated,
    under_review: copy.statusUnderReview,
    sent: copy.statusSent,
    quote_requested: copy.statusQuoteRequested,
    quote_received: copy.statusQuoteReceived,
    no_match: copy.statusNoMatch,
    declined: copy.statusDeclined,
    closed: copy.statusClosed,
  };
  const status = hasOpenDraft ? { label: copy.statusDraft, key: 'draft' }
    : latestCase ? { label: caseStatusLabels[latestCase.status], key: latestCase.status }
      : { label: copy.statusNone, key: 'none' };
  const isThisPage = brief ? pathKey(brief.page_path) === pathKey(currentPath) : false;

  return (
    <div className="case-agent" data-agent-state={status.key}>
      <p className="ca-status" role="status" data-agent-status={status.key}>{status.label}</p>
      <div className="ca-transcript" ref={transcript} role="log" aria-live="polite" aria-label={copy.title} tabIndex={0}>
        {restoring && <p className="ca-muted" role="status">{copy.restoring}</p>}
        {!restoring && state.items.length === 0 && (
          <div className="ca-empty">
            <p className="ca-empty-title">{copy.emptyTitle}</p>
            <p>{copy.emptyBody}</p>
            {brief && <button type="button" className="ca-starter" onClick={() => { setText(copy.starter); composer.current?.focus(); }}>
              <span>{copy.starter}</span><span className="ca-starter-label">{copy.starterLabel}</span>
            </button>}
          </div>
        )}
        {state.items.map((item) => {
          if (item.kind === 'draft') {
            const draft = state.drafts[item.draftId];
            return (
              <article key={item.id} className="ca-message" data-role="assistant">
                <p className="ca-who">{copy.agent}</p>
                <p>{item.text}</p>
                {draft && <DraftCard draft={draft} busy={busy[draft.id] ?? 'idle'} error={errors[draft.id] ?? null} onConfirm={() => void confirm(draft)} onSave={(fields) => save(draft, fields)} />}
                {draft?.status === 'open' && <p className="ca-note">{copy.draftNext}</p>}
              </article>
            );
          }
          if (item.kind === 'case') {
            const found = state.cases[item.caseId];
            return found ? <article key={item.id} className="ca-message" data-role="assistant"><p className="ca-who">{copy.agent}</p><CaseCard item={found} refreshing={refreshing === found.id} /></article> : null;
          }
          if (item.kind === 'notice') {
            return (
              <article key={item.id} className="ca-message" data-role="assistant">
                <p className="ca-error" role="alert">{item.text}</p>
                {item.retry && <button type="button" className="ca-secondary" onClick={() => void send(item.retry!, false)} disabled={sending}>{copy.retry}</button>}
              </article>
            );
          }
          return (
            <article key={item.id} className="ca-message" data-role={item.role}>
              <p className="ca-who">{item.role === 'user' ? copy.you : copy.agent}</p>
              <p className="ca-text">{item.text}</p>
            </article>
          );
        })}
        {sending && <p className="ca-muted" role="status">{copy.thinking}</p>}
      </div>
      <details className="ca-context">
        <summary>
          <Icon name="file" />
          <span>{brief ? `${isThisPage ? copy.contextThisPage : desk.context} · ${brief.title}` : copy.contextAll}</span>
        </summary>
        <div className="ca-context-body">
          {briefs.length > 0 && <>
            <label htmlFor={selectId}>{copy.contextChange}</label>
            <select id={selectId} className="ca-input" value={brief?.page_path ?? ''} onChange={(event) => onSelectContext(event.target.value)}>
              <option value="">{desk.allSources}</option>
              {briefs.map((item) => <option key={item.page_path} value={item.page_path}>{item.title}</option>)}
            </select>
          </>}
          {brief ? <>
            <p className="ca-note">{copy.contextHint}</p>
            <p className="ca-label">{copy.contextOpen}</p>
            <ul className="ca-list">{brief.unconfirmed.map((condition) => <li key={condition.id}>{condition.label}</li>)}</ul>
          </> : <p className="ca-note">{copy.contextNone}</p>}
          <nav className="ca-links" aria-label="Sourcing resources">
            <a href="/sources">{desk.sources}</a>
            <a href={guideHref}>{conversion.guide}</a>
            <a href={brief ? '/enquiry?from=' + encodeURIComponent(brief.page_path) : '/enquiry'}>{conversion.enquiry}</a>
          </nav>
        </div>
      </details>
      <form className="ca-composer" onSubmit={submit}>
        <label htmlFor={composerId} className="sr-only">{copy.composerLabel}</label>
        <textarea id={composerId} ref={composer} className="ca-field" rows={1} maxLength={2000} value={text} placeholder={copy.composerPlaceholder}
          onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} />
        <button type="submit" className="ca-send" aria-label={copy.send} disabled={sending || !text.trim()}><Icon name="send" /></button>
      </form>
    </div>
  );
}
