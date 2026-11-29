// Verdo REST client for the action: the three routes it uses, with the API key sent as
// X-Api-Key (the header Verdo's API-key auth reads). The key never appears in an error message.

export interface CreateRequest {
  title: string;
  options: string[];
  deadline_hours?: number;
  channel_id?: string;
  idempotency_key: string;
  source_agent: string;
}

export interface CreateResponse {
  id: string;
  url: string;
  request_fingerprint: string | null;
  created: boolean;
  replayed: boolean;
}

/** GET /api/zapier/decisions/{id} → { decision }. Only the fields the action reads. */
export interface Decision {
  decision_id: string;
  title: string;
  status: string; // lifecycle status: draft, active, decided, implemented, stalled, cancelled, rejected, ...
  outcome: string | null;
  url: string;
  decided_at: string | null;
}

export class VerdoError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "VerdoError";
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text(): Promise<string> }>;

export class VerdoClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { "X-Api-Key": this.apiKey, Accept: "application/json", "User-Agent": "verdo-decision-action" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = {};
    }
    if (res.status < 200 || res.status >= 300) {
      const code = typeof data.error === "string" ? data.error : null;
      const detail = typeof data.message === "string" ? data.message : code ?? `HTTP ${res.status}`;
      throw new VerdoError(explain(res.status, detail), res.status, code);
    }
    return { status: res.status, data: data as T };
  }

  async create(req: CreateRequest): Promise<CreateResponse> {
    return (await this.call<CreateResponse>("POST", "/api/zapier/decisions", req)).data;
  }

  async get(id: string): Promise<Decision> {
    const { data } = await this.call<{ decision: Decision }>("GET", `/api/zapier/decisions/${encodeURIComponent(id)}`);
    return data.decision;
  }
}

function explain(status: number, detail: string): string {
  if (status === 401) return "Verdo rejected the API key. Check the VERDO_API_KEY secret: it must be a Verdo API key (vdok_...) that has not been revoked.";
  if (status === 403 && detail === "draft_only_key") return "This Verdo API key is draft-only. Create a full-access key in Verdo: Settings > API keys.";
  if (status === 404) return "Verdo has no decision with that ID in this workspace.";
  if (status === 429) return `Verdo refused the request: ${detail}`;
  return `Verdo API error (${status}): ${detail}`;
}
