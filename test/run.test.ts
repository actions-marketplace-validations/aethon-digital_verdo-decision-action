import { describe, expect, it, vi } from "vitest";
import { deadlineToHours, InputError, readInputs, type Inputs } from "../src/inputs.js";
import { idempotencyKey, run, type Deps } from "../src/run.js";
import { targetNumber } from "../src/github.js";
import { VerdoClient, VerdoError, type CreateRequest, type Decision } from "../src/verdo.js";

const ENV = { GITHUB_REPOSITORY: "acme/app", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "deploy" };
const BASE: Inputs = {
  apiKey: "vdok_test",
  title: "Ship this release this week?",
  options: ["Ship", "Wait"],
  mode: "wait",
  timeoutMinutes: 60,
  pollSeconds: 30,
  commentOn: "none",
  baseUrl: "https://verdo.test",
};

const decision = (status: string, outcome: string | null = null): Decision => ({
  decision_id: "d1",
  title: BASE.title,
  status,
  outcome,
  url: "https://verdo.test/dashboard/d/d1",
  decided_at: outcome ? "2026-11-29T10:00:00Z" : null,
});

/** A fake world: Verdo answers `statuses` in order to get(); time advances only by sleep(). */
function world(statuses: Decision[], opts: { replayed?: boolean; comment?: boolean } = {}) {
  let clock = 0;
  const outputs: Record<string, string> = {};
  const comments: string[] = [];
  const creates: CreateRequest[] = [];
  const gets = [...statuses];
  const deps: Deps = {
    verdo: {
      create: vi.fn(async (req: CreateRequest) => {
        creates.push(req);
        return { id: "d1", url: "https://verdo.test/dashboard/d/d1", request_fingerprint: "fp", created: !opts.replayed, replayed: Boolean(opts.replayed) };
      }),
      get: vi.fn(async () => (gets.length > 1 ? gets.shift()! : gets[0]!)),
    },
    comment: opts.comment ? async (body) => void comments.push(body) : null,
    setOutput: (k, v) => void (outputs[k] = v),
    info: () => {},
    warning: () => {},
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    env: ENV,
  };
  return { deps, outputs, comments, creates, elapsed: () => clock };
}

describe("run", () => {
  it("create mode opens the decision and returns at once", async () => {
    const w = world([decision("active")]);
    const r = await run({ ...BASE, mode: "create", deadlineHours: 2, channel: "C0123456789" }, w.deps);
    expect(r.ok).toBe(true);
    expect(w.creates).toEqual([
      { title: BASE.title, options: ["Ship", "Wait"], deadline_hours: 2, channel_id: "C0123456789", idempotency_key: idempotencyKey(ENV, BASE.title), source_agent: "github-action" },
    ]);
    expect(w.outputs).toEqual({ "decision-id": "d1", url: "https://verdo.test/dashboard/d/d1", status: "active", outcome: "", settled: "false" });
    expect(w.elapsed()).toBe(0);
  });

  it("wait mode polls until decided and outputs the outcome", async () => {
    const w = world([decision("active"), decision("active"), decision("decided", "Ship")]);
    const r = await run(BASE, w.deps);
    expect(r).toMatchObject({ ok: true, message: "Decided: Ship" });
    expect(w.outputs).toMatchObject({ status: "decided", outcome: "Ship", settled: "true" });
    expect(w.elapsed()).toBe(60_000); // two 30 s polls
  });

  it("wait mode fails on timeout and leaves the decision open", async () => {
    const w = world([decision("active")]);
    const r = await run({ ...BASE, timeoutMinutes: 2 }, w.deps);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Timed out after 2 minutes; the decision is still active and stays open/);
    expect(w.outputs).toMatchObject({ status: "active", settled: "false" });
    expect(w.elapsed()).toBeLessThanOrEqual(120_000);
  });

  it.each(["cancelled", "rejected", "stalled"])("wait mode fails when the decision is %s", async (status) => {
    const w = world([decision("active"), decision(status)], { comment: true });
    const r = await run(BASE, w.deps);
    expect(r.ok).toBe(false);
    expect(r.message).toContain(`ended as "${status}"`);
    expect(w.outputs).toMatchObject({ status, settled: "false" });
    expect(w.comments.at(-1)).toContain(`Verdo decision ${status}`);
  });

  it("an idempotent re-run follows the open decision and posts no second opening comment", async () => {
    const w = world([decision("decided", "Wait")], { replayed: true, comment: true });
    const r = await run(BASE, w.deps);
    expect(r.ok).toBe(true);
    expect(w.comments).toHaveLength(1); // only the outcome
    expect(w.comments[0]).toContain("Outcome: **Wait**");
  });

  it("the idempotency key is the same across attempts of a run, and differs per title and run", () => {
    const k = idempotencyKey(ENV, "Ship?");
    expect(idempotencyKey({ ...ENV, GITHUB_RUN_ATTEMPT: "2" }, "Ship?")).toBe(k);
    expect(idempotencyKey(ENV, "Ship now?")).not.toBe(k);
    expect(idempotencyKey({ ...ENV, GITHUB_RUN_ID: "124" }, "Ship?")).not.toBe(k);
    expect(k.length).toBeLessThanOrEqual(128);
  });

  it("posts the link when opened and the outcome when decided", async () => {
    const w = world([decision("active"), decision("decided", "Ship")], { comment: true });
    await run(BASE, w.deps);
    expect(w.comments).toHaveLength(2);
    expect(w.comments[0]).toContain("Team decision opened in Verdo");
    expect(w.comments[0]).toContain("https://verdo.test/dashboard/d/d1");
    expect(w.comments[1]).toContain("Outcome: **Ship**");
  });

  it("a failing comment is a warning, not a failure", async () => {
    const w = world([decision("decided", "Ship")]);
    const warnings: string[] = [];
    w.deps.comment = async () => {
      throw new Error("GitHub answered 403");
    };
    w.deps.warning = (m) => void warnings.push(m);
    const r = await run(BASE, w.deps);
    expect(r.ok).toBe(true);
    expect(warnings[0]).toMatch(/Could not post the comment: GitHub answered 403/);
  });

  it("decision-id follows an existing decision without creating one", async () => {
    const w = world([decision("decided", "Ship")]);
    const r = await run({ ...BASE, decisionId: "d1", title: "", options: [] }, w.deps);
    expect(r.ok).toBe(true);
    expect(w.creates).toHaveLength(0);
  });

  it("retries transient read errors, but not a 404", async () => {
    const w = world([decision("active")]);
    let n = 0;
    w.deps.verdo.get = vi.fn(async () => {
      n += 1;
      if (n === 1) return decision("active");
      if (n === 2) throw new VerdoError("Verdo API error (503): down", 503, null);
      return decision("decided", "Ship");
    });
    expect((await run(BASE, w.deps)).ok).toBe(true);

    const w2 = world([decision("active")]);
    let m = 0;
    w2.deps.verdo.get = vi.fn(async () => {
      m += 1;
      if (m === 1) return decision("active");
      throw new VerdoError("Verdo has no decision with that ID in this workspace.", 404, null);
    });
    await expect(run(BASE, w2.deps)).rejects.toThrow(/no decision with that ID/);
  });
});

describe("inputs", () => {
  const now = new Date("2026-11-29T10:00:00Z");
  const get = (over: Record<string, string>) => (name: string) => ({ "api-key": "vdok_x", title: "Ship?", options: "Ship\nWait\n", ...over })[name] ?? "";

  it("reads defaults", () => {
    expect(readInputs(get({}), now)).toMatchObject({ mode: "wait", timeoutMinutes: 60, pollSeconds: 30, commentOn: "none", options: ["Ship", "Wait"], baseUrl: "https://verdo.ink" });
  });

  it.each([
    [{ "api-key": "" }, /api-key is required/],
    [{ title: "" }, /title is required/],
    [{ options: "Only one" }, /2 to 10 answers/],
    [{ "poll-seconds": "5" }, /at least 15/],
    [{ mode: "fast" }, /mode must be create or wait/],
    [{ "comment-on": "slack" }, /comment-on must be none, pr or issue/],
    [{ channel: "general" }, /Slack channel ID/],
    [{ deadline: "soon" }, /deadline must be a duration/],
  ])("rejects %o", (over, msg) => {
    expect(() => readInputs(get(over), now)).toThrow(msg);
    expect(() => readInputs(get(over), now)).toThrow(InputError);
  });

  it("converts deadlines to whole hours", () => {
    expect(deadlineToHours("2h", now)).toBe(2);
    expect(deadlineToHours("90m", now)).toBe(2);
    expect(deadlineToHours("1d", now)).toBe(24);
    expect(deadlineToHours("1h30m", now)).toBe(2);
    expect(deadlineToHours("2026-11-29T15:30:00Z", now)).toBe(6);
    expect(() => deadlineToHours("2026-11-28T00:00:00Z", now)).toThrow(/future/);
    expect(() => deadlineToHours("31d", now)).toThrow(/at most 720/);
  });

  it("finds the PR or issue to comment on", () => {
    expect(targetNumber("pr", { pull_request: { number: 7 } })).toBe(7);
    expect(targetNumber("pr", { issue: { number: 8, pull_request: {} } })).toBe(8);
    expect(targetNumber("pr", { issue: { number: 9 } })).toBeNull();
    expect(targetNumber("issue", { issue: { number: 9 } })).toBe(9);
    expect(targetNumber("issue", {})).toBeNull();
  });
});

describe("VerdoClient", () => {
  it("sends the key as X-Api-Key and never puts it in an error", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const client = new VerdoClient("vdok_secret", "https://verdo.test", async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { status: 401, text: async () => JSON.stringify({ error: "invalid or missing API key" }) };
    });
    const err = await client.get("d1").catch((e: unknown) => e as VerdoError);
    expect(seen[0]).toMatchObject({ url: "https://verdo.test/api/zapier/decisions/d1", headers: { "X-Api-Key": "vdok_secret" } });
    expect(err).toBeInstanceOf(VerdoError);
    expect((err as VerdoError).message).toMatch(/rejected the API key/);
    expect((err as VerdoError).message).not.toContain("vdok_secret");
  });
});
