// Input parsing, pure: every rule the action enforces before it calls Verdo.

export type Mode = "create" | "wait";
export type CommentOn = "none" | "pr" | "issue";

export interface Inputs {
  apiKey: string;
  title: string;
  options: string[];
  deadlineHours?: number;
  channel?: string;
  mode: Mode;
  timeoutMinutes: number;
  pollSeconds: number;
  decisionId?: string;
  commentOn: CommentOn;
  baseUrl: string;
}

export const MIN_POLL_SECONDS = 15;
export const MAX_DEADLINE_HOURS = 720;

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** "2h", "90m", "1d", "1h30m", or an ISO 8601 time → whole hours from now (rounded up, 1..720). */
export function deadlineToHours(raw: string, now: Date): number {
  const value = raw.trim();
  let ms: number;
  const duration = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/i.exec(value);
  if (duration && value !== "") {
    const [, d, h, m] = duration;
    ms = ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m ?? 0)) * 60_000;
  } else {
    const at = Date.parse(value);
    if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(at)) {
      throw new InputError(`deadline must be a duration such as 2h, 90m or 1d, or an ISO 8601 time such as 2026-12-01T17:00:00Z. Got "${raw}".`);
    }
    ms = at - now.getTime();
  }
  if (ms <= 0) throw new InputError(`deadline must be in the future. Got "${raw}".`);
  const hours = Math.ceil(ms / 3_600_000);
  if (hours > MAX_DEADLINE_HOURS) throw new InputError(`deadline must be at most ${MAX_DEADLINE_HOURS} hours (30 days) away. Got "${raw}".`);
  return hours;
}

export function parseOptions(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function intInput(name: string, raw: string, fallback: number, min: number): number {
  if (raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new InputError(`${name} must be a whole number of at least ${min}. Got "${raw}".`);
  return n;
}

/** get(name) returns the raw input ("" when unset), as @actions/core getInput does. */
export function readInputs(get: (name: string) => string, now: Date): Inputs {
  const apiKey = get("api-key").trim();
  if (!apiKey) throw new InputError("api-key is required. Pass it from a secret: api-key: ${{ secrets.VERDO_API_KEY }}");

  const mode = (get("mode").trim() || "wait") as Mode;
  if (mode !== "create" && mode !== "wait") throw new InputError(`mode must be create or wait. Got "${mode}".`);
  const commentOn = (get("comment-on").trim() || "none") as CommentOn;
  if (!["none", "pr", "issue"].includes(commentOn)) throw new InputError(`comment-on must be none, pr or issue. Got "${commentOn}".`);

  const decisionId = get("decision-id").trim() || undefined;
  const title = get("title").trim();
  const options = parseOptions(get("options"));
  if (!decisionId) {
    if (!title) throw new InputError("title is required (or pass decision-id to follow an existing decision).");
    if (title.length > 140) throw new InputError(`title must be at most 140 characters (it has ${title.length}).`);
    if (options.length < 2 || options.length > 10) throw new InputError(`options must list 2 to 10 answers, one per line (got ${options.length}).`);
  }

  const deadlineRaw = get("deadline").trim();
  const channel = get("channel").trim() || undefined;
  if (channel && !/^[CG][A-Z0-9]{6,20}$/.test(channel)) {
    throw new InputError(`channel must be a Slack channel ID such as C0123456789 (in Slack: channel name > View channel details). Got "${channel}".`);
  }

  return {
    apiKey,
    title,
    options,
    deadlineHours: deadlineRaw ? deadlineToHours(deadlineRaw, now) : undefined,
    channel,
    mode,
    timeoutMinutes: intInput("timeout-minutes", get("timeout-minutes"), 60, 1),
    pollSeconds: intInput("poll-seconds", get("poll-seconds"), 30, MIN_POLL_SECONDS),
    decisionId,
    commentOn,
    baseUrl: (get("api-url").trim() || "https://verdo.ink").replace(/\/+$/, ""),
  };
}
