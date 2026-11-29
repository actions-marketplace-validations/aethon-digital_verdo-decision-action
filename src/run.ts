// The action's behaviour, with every side effect injected (Verdo, GitHub comments, outputs,
// sleep, clock) so it is tested without the network. The action never decides: it creates or
// reads a decision and waits for people to decide it in Verdo.

import { createHash } from "node:crypto";
import type { Inputs } from "./inputs.js";
import type { CreateRequest, CreateResponse, Decision } from "./verdo.js";
import { VerdoError } from "./verdo.js";

export const SETTLED = ["decided", "implemented"] as const;
/** Ends without an outcome the workflow can act on. */
export const ENDED = ["cancelled", "rejected", "stalled", "superseded", "reversed"] as const;
export const MAX_POLL_ERRORS = 5;

export interface Deps {
  verdo: { create(req: CreateRequest): Promise<CreateResponse>; get(id: string): Promise<Decision> };
  /** Posts a comment on the PR or issue; null when comment-on is none or there is nothing to comment on. */
  comment: ((body: string) => Promise<void>) | null;
  setOutput(name: string, value: string): void;
  info(msg: string): void;
  warning(msg: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  env: Record<string, string | undefined>;
}

export interface Result {
  ok: boolean;
  message: string;
  decision?: Decision;
}

/**
 * Same key for every attempt of one workflow run and job, so "Re-run jobs" after a wait timed out
 * re-attaches to the decision that is still open instead of opening a second one. (Verdo replays
 * a key only while its decision is draft or active; once decided, the key is free again.)
 */
export function idempotencyKey(env: Record<string, string | undefined>, title: string): string {
  const hash = createHash("sha256").update(title).digest("hex").slice(0, 16);
  return ["gha", env.GITHUB_REPOSITORY ?? "local", env.GITHUB_RUN_ID ?? "0", env.GITHUB_JOB ?? "job", hash].join(":").slice(0, 128);
}

function setOutputs(deps: Deps, d: Decision): void {
  deps.setOutput("decision-id", d.decision_id);
  deps.setOutput("url", d.url);
  deps.setOutput("status", d.status);
  deps.setOutput("outcome", d.outcome ?? "");
  deps.setOutput("settled", String((SETTLED as readonly string[]).includes(d.status)));
}

async function safeComment(deps: Deps, body: string): Promise<void> {
  if (!deps.comment) return;
  try {
    await deps.comment(body);
  } catch (e) {
    deps.warning(`Could not post the comment: ${e instanceof Error ? e.message : String(e)}. Give the job "permissions: pull-requests: write" (PR) or "issues: write" (issue).`);
  }
}

export async function run(inputs: Inputs, deps: Deps): Promise<Result> {
  // 1. The decision: an existing one, or a new one.
  let id: string;
  if (inputs.decisionId) {
    id = inputs.decisionId;
    deps.info(`Following existing Verdo decision ${id}.`);
  } else {
    const created = await deps.verdo.create({
      title: inputs.title,
      options: inputs.options,
      ...(inputs.deadlineHours !== undefined ? { deadline_hours: inputs.deadlineHours } : {}),
      ...(inputs.channel ? { channel_id: inputs.channel } : {}),
      idempotency_key: idempotencyKey(deps.env, inputs.title),
      source_agent: "github-action",
    });
    id = created.id;
    if (created.replayed) {
      deps.info(`This run already opened decision ${id}; following it instead of opening another.`);
    } else {
      deps.info(`Opened Verdo decision ${id}: ${created.url}`);
      await safeComment(deps, `🗳️ **Team decision opened in Verdo:** ${inputs.title}\n\nDecide here: ${created.url}\n\nThis workflow ${inputs.mode === "wait" ? "is waiting for the outcome" : "will not wait for the outcome"}.`);
    }
  }

  let decision = await deps.verdo.get(id);
  setOutputs(deps, decision);
  if (inputs.mode === "create") {
    return { ok: true, message: `Decision ${id} is ${decision.status}: ${decision.url}`, decision };
  }

  // 2. Wait: poll until people decide, it ends another way, or the timeout.
  const deadline = deps.now() + inputs.timeoutMinutes * 60_000;
  let errors = 0;
  for (;;) {
    if ((SETTLED as readonly string[]).includes(decision.status)) {
      setOutputs(deps, decision);
      await safeComment(deps, `✅ **Verdo decision settled:** ${decision.title}\n\nOutcome: **${decision.outcome ?? "(none recorded)"}**\n\n${decision.url}`);
      return { ok: true, message: `Decided: ${decision.outcome ?? "(no outcome recorded)"}`, decision };
    }
    if ((ENDED as readonly string[]).includes(decision.status)) {
      setOutputs(deps, decision);
      await safeComment(deps, `⛔ **Verdo decision ${decision.status}:** ${decision.title}\n\n${decision.url}`);
      return { ok: false, message: `The decision ended as "${decision.status}" without an outcome to act on: ${decision.url}`, decision };
    }
    if (deps.now() + inputs.pollSeconds * 1000 > deadline) {
      setOutputs(deps, decision);
      return {
        ok: false,
        message: `Timed out after ${inputs.timeoutMinutes} minutes; the decision is still ${decision.status} and stays open in Verdo: ${decision.url}. Re-running this job follows the same decision while it is open, or pass decision-id: ${id}.`,
        decision,
      };
    }
    await deps.sleep(inputs.pollSeconds * 1000);
    try {
      decision = await deps.verdo.get(id);
      errors = 0;
    } catch (e) {
      // A key or ID problem won't fix itself; a 5xx or network error might.
      if (e instanceof VerdoError && e.status < 500 && e.status !== 429) throw e;
      errors += 1;
      deps.warning(`Could not read the decision (${errors}/${MAX_POLL_ERRORS}): ${e instanceof Error ? e.message : String(e)}`);
      if (errors >= MAX_POLL_ERRORS) throw e;
    }
  }
}
