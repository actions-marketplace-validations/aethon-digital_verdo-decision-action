// A PR or issue comment through the GitHub REST API, with the workflow's GITHUB_TOKEN.

import { readFileSync } from "node:fs";
import type { CommentOn } from "./inputs.js";
import type { FetchLike } from "./verdo.js";

/** The PR or issue number for comment-on, from the event payload; null when the event has none. */
export function targetNumber(commentOn: CommentOn, event: Record<string, unknown>): number | null {
  const pr = event.pull_request as { number?: number } | undefined;
  const issue = event.issue as { number?: number; pull_request?: unknown } | undefined;
  if (commentOn === "pr") return pr?.number ?? (issue?.pull_request ? issue.number ?? null : null);
  if (commentOn === "issue") return issue?.number ?? null;
  return null;
}

export function readEvent(path: string | undefined): Record<string, unknown> {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function commenter(opts: { token: string; apiUrl: string; repository: string; number: number; fetchImpl: FetchLike }): (body: string) => Promise<void> {
  return async (body) => {
    const res = await opts.fetchImpl(`${opts.apiUrl}/repos/${opts.repository}/issues/${opts.number}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "verdo-decision-action" },
      body: JSON.stringify({ body }),
    });
    if (res.status !== 201) throw new Error(`GitHub answered ${res.status}`);
  };
}
