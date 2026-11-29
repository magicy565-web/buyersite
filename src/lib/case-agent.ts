// Types and same-origin client for the buyer agent. The Worker rebuilds every response, so
// these shapes match what the browser can actually receive.

export const UNITS = ['m', 'yd', 'kg', 'pcs', 'units', 'sets', 'rolls', 'sqm'] as const;

export type AgentFields = {
  quantity: number;
  unit: string;
  destination: string;
  application: string | null;
  sample_request: boolean;
};

export type DraftStatus = 'open' | 'confirming' | 'confirmed' | 'superseded' | 'expired';
export type CaseStatus = 'created' | 'under_review' | 'sent' | 'quote_requested' | 'quote_received' | 'no_match' | 'declined' | 'closed';

export type AgentDraft = {
  id: string;
  revision: number;
  status: DraftStatus;
  expires_at: string;
  case_id: string | null;
  page_path: string;
  product: { name: string; title: string };
  fields: AgentFields;
  open_questions: { id: string; label: string }[];
};

export type AgentQuote = {
  id: string;
  supplier_name: string;
  currency: string;
  unit_price: string;
  moq: number;
  lead_time_days: number;
  trade_term: string;
  valid_until: string;
  is_expired: boolean;
  payment_terms: string | null;
  notes: string | null;
  submitted_at: string;
};

export type AgentCase = {
  id: string;
  status: CaseStatus;
  created_at: string;
  product: { name: string; title: string };
  fields: AgentFields;
  outreach: 'manual' | 'email';
  requests: { id: string; supplier_name: string; status: string; deadline: string }[];
  quotes: AgentQuote[];
};

export type ServerMessage = {
  id: number;
  role: 'user' | 'assistant';
  kind: 'text' | 'clarify' | 'draft' | 'case';
  text: string;
  draft_id: string | null;
  case_id: string | null;
};

export type AgentState = {
  messages: ServerMessage[];
  drafts: Record<string, AgentDraft>;
  cases: Record<string, AgentCase>;
};

export type ChatReply = {
  answer: string;
  session_id: string;
  draft?: AgentDraft;
  clarify?: { field: 'quantity' | 'destination' };
  capabilities: { model: boolean; drafts: boolean; cases: boolean };
};

export type ConfirmReply = { case: AgentCase; draft: AgentDraft; replay: boolean };

export type DraftEditFields = Partial<{ quantity: number; unit: string; application: string; destination: string; sample_request: boolean }>;

export class AgentApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function agentRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; session?: string | null; key?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const { method = 'GET', body, session, key, signal } = options;
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(session ? { 'X-Buyer-Session': session } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AgentApiError(0, 'NETWORK', '');
  }
  let data: unknown = null;
  try { data = await response.json(); } catch { /* A non-JSON body is treated as a failure below. */ }
  if (!response.ok) {
    const failure = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new AgentApiError(response.status, failure?.code ?? 'UNKNOWN', failure?.message ?? '');
  }
  return data as T;
}

const storageKey = (siteSlug: string) => `buyersite-agent-session:${siteSlug}`;

export const agentSession = {
  read(siteSlug: string): string | null {
    try { return sessionStorage.getItem(storageKey(siteSlug)); } catch { return null; }
  },
  write(siteSlug: string, id: string) {
    try { sessionStorage.setItem(storageKey(siteSlug), id); } catch { /* The conversation still works until refresh. */ }
  },
  clear(siteSlug: string) {
    try { sessionStorage.removeItem(storageKey(siteSlug)); } catch { /* Nothing stored. */ }
  },
};

export const pathKey = (path: string) => path.replace(/\/+$/, '') || '/';
