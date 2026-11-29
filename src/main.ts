// Entry point: wires the real inputs, Verdo, GitHub and outputs into run().

import * as core from "@actions/core";
import { commenter, readEvent, targetNumber } from "./github.js";
import { InputError, readInputs } from "./inputs.js";
import { run } from "./run.js";
import { VerdoClient, type FetchLike } from "./verdo.js";

const fetchImpl: FetchLike = (url, init) => fetch(url, init);

async function main(): Promise<void> {
  try {
    const apiKey = core.getInput("api-key");
    if (apiKey) core.setSecret(apiKey); // masked in every log line from here on
    const inputs = readInputs((name) => core.getInput(name), new Date());

    let comment: ((body: string) => Promise<void>) | null = null;
    if (inputs.commentOn !== "none") {
      const n = targetNumber(inputs.commentOn, readEvent(process.env.GITHUB_EVENT_PATH));
      const token = core.getInput("github-token");
      if (n === null) core.warning(`comment-on is ${inputs.commentOn}, but this ${process.env.GITHUB_EVENT_NAME ?? "event"} has no ${inputs.commentOn === "pr" ? "pull request" : "issue"}. No comments will be posted.`);
      else if (!token) core.warning("comment-on needs github-token (default: the workflow's GITHUB_TOKEN). No comments will be posted.");
      else
        comment = commenter({
          token,
          apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
          repository: process.env.GITHUB_REPOSITORY ?? "",
          number: n,
          fetchImpl,
        });
    }

    const result = await run(inputs, {
      verdo: new VerdoClient(inputs.apiKey, inputs.baseUrl, fetchImpl),
      comment,
      setOutput: core.setOutput,
      info: core.info,
      warning: core.warning,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      env: process.env,
    });
    if (result.ok) core.info(result.message);
    else core.setFailed(result.message);
  } catch (e) {
    core.setFailed(e instanceof InputError ? `Invalid input: ${e.message}` : e instanceof Error ? e.message : String(e));
  }
}

void main();
