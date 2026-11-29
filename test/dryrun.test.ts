// Dry run of the BUILT action (dist/index.js) against a local mock of Verdo's API, the way the
// runner starts it: inputs as INPUT_* variables, outputs written to $GITHUB_OUTPUT. Needs
// `npm run build` first; skipped when dist/ is missing.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIST = join(import.meta.dirname, "..", "dist", "index.js");
const requests: { method: string; url: string; key: string | undefined; body: unknown }[] = [];
let server: Server;
let base = "";
let reads = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ method: req.method!, url: req.url!, key: req.headers["x-api-key"] as string | undefined, body: raw ? JSON.parse(raw) : null });
      res.setHeader("Content-Type", "application/json");
      if (req.headers["x-api-key"] !== "vdok_dry") return res.writeHead(401).end(JSON.stringify({ error: "invalid or missing API key" }));
      if (req.method === "POST" && req.url === "/api/zapier/decisions") {
        return res.writeHead(201).end(JSON.stringify({ id: "d-dry", url: `${base}/dashboard/d/d-dry`, request_fingerprint: "fp", created: true, replayed: false }));
      }
      if (req.method === "GET" && req.url === "/api/zapier/decisions/d-dry") {
        reads += 1;
        const decided = reads >= 2;
        return res.writeHead(200).end(
          JSON.stringify({ decision: { decision_id: "d-dry", title: "Deploy?", status: decided ? "decided" : "active", outcome: decided ? "Deploy" : null, url: `${base}/dashboard/d/d-dry`, decided_at: null } }),
        );
      }
      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe.skipIf(!existsSync(DIST))("dist/index.js dry run", () => {
  it("opens a decision, waits, and writes the outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verdo-action-"));
    const out = join(dir, "output");
    writeFileSync(out, "");
    const r = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
      // Asynchronous on purpose: a blocking spawn would stall this process's mock server.
      {
        const child = spawn(process.execPath, [DIST], {
          env: {
            PATH: process.env.PATH,
            GITHUB_OUTPUT: out,
            GITHUB_REPOSITORY: "acme/app",
            GITHUB_RUN_ID: "1",
            GITHUB_JOB: "deploy",
            "INPUT_API-KEY": "vdok_dry",
            INPUT_TITLE: "Deploy?",
            INPUT_OPTIONS: "Deploy\nHold",
            INPUT_MODE: "wait",
            "INPUT_POLL-SECONDS": "15",
            "INPUT_TIMEOUT-MINUTES": "5",
            "INPUT_COMMENT-ON": "none",
            "INPUT_API-URL": base,
          },
        });
        let stdout = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.on("close", (status) => resolve({ status, stdout }));
      }
    });
    const outputs = readFileSync(out, "utf8");
    rmSync(dir, { recursive: true, force: true });

    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("Decided: Deploy");
    // The key's only appearance is the runner's mask command (core.setSecret), which the runner
    // consumes: every later log line that contains the key is printed as ***.
    const lines = r.stdout.split(/\r?\n/);
    expect(lines[0]).toBe("::add-mask::vdok_dry");
    expect(lines.slice(1).join("\n")).not.toContain("vdok_dry");
    // Written on open and again when decided; the runner keeps the last value of each.
    expect(outputs).toMatch(/settled<<\S+\r?\ntrue\r?\n/);
    expect(outputs).toMatch(/outcome<<\S+\r?\nDeploy\r?\n/);
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual(["POST /api/zapier/decisions", "GET /api/zapier/decisions/d-dry", "GET /api/zapier/decisions/d-dry"]);
    expect(requests.every((q) => q.key === "vdok_dry")).toBe(true);
  }, 30_000);
});
