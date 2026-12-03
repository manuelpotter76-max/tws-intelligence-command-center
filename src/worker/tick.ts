/**
 * M4-6: one scheduled run of the worker. Called by Vercel Cron about once a
 * minute in the separate worker project. Claims at most one audit and runs it.
 *
 * Settings (worker project only; the web app refuses to start with them):
 *   WORKER_DATABASE_URL  connection string for the audit_worker login
 *   AUDIT_MODEL_KEY      the Command Center's own Anthropic key
 *   CRON_SECRET          shared secret Vercel Cron sends as a bearer token
 *   WORKER_DATABASE_CA   optional: Supabase's public CA certificate (PEM). With it the
 *                        database certificate is verified; without it the connection is
 *                        still encrypted but the server's identity is not checked.
 */
import { timingSafeEqual } from "node:crypto";
import pg from "pg";
import { fetchPublicPage, fetchRobotsTxt } from "../audit/fetch";
import { anthropicProvider, type ModelProvider } from "../audit/model";
import { runAudit, type RunResult } from "./audit";
import { runFollowup } from "./followup";
import { claimTask, pgWorkerDb } from "./db";

export const LEASE_SECONDS = 600; // longer than the function's 300-second limit
export const RUN_BUDGET_MS = 240_000;
const WEBSITE_IDS = ["upiviyzekrvwkwsdrunj", "tampa-website-services"];
const WEBSITE_KEYS = ["ANTHROPIC_API_KEY", "SUPABASE_SERVICE_ROLE_KEY", "RESEND_API_KEY", "ZOHO_CLIENT_SECRET", "PAGESPEED_API_KEY"];

export interface WorkerEnv {
  databaseUrl: string;
  modelKey: string;
  cronSecret: string;
  databaseCa: string | null;
}

/** Check settings without ever echoing a value. */
export function parseWorkerEnv(src: Record<string, string | undefined>): { ok: true; env: WorkerEnv } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const url = src.WORKER_DATABASE_URL ?? "";
  const key = src.AUDIT_MODEL_KEY ?? "";
  const secret = src.CRON_SECRET ?? "";
  if (!/^postgres(?:ql)?:\/\//.test(url)) problems.push("WORKER_DATABASE_URL is missing or not a Postgres address");
  else {
    let user = "";
    try {
      user = decodeURIComponent(new URL(url).username);
    } catch {
      problems.push("WORKER_DATABASE_URL cannot be read");
    }
    if (user && !/^audit_worker(?:\.[a-z0-9]{20})?$/.test(user)) problems.push("WORKER_DATABASE_URL must use the audit_worker login, nothing more powerful");
  }
  if (key.length < 20) problems.push("AUDIT_MODEL_KEY is missing");
  if (secret.length < 32) problems.push("CRON_SECRET is missing or shorter than 32 characters");
  const ca = src.WORKER_DATABASE_CA?.trim() || null;
  if (ca && !ca.startsWith("-----BEGIN CERTIFICATE-----")) problems.push("WORKER_DATABASE_CA is not a PEM certificate");
  for (const k of WEBSITE_KEYS) if (src[k]) problems.push(`${k} must not be set in the worker`);
  for (const [k, v] of Object.entries(src)) {
    if (v && WEBSITE_IDS.some((id) => v.includes(id))) problems.push(`${k} points at a TampaWebsiteServices.com resource`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, env: { databaseUrl: url, modelKey: key, cronSecret: secret, databaseCa: ca } };
}

export function authorized(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export type TickResult = { http: number; body: { claimed: boolean; result?: RunResult; error?: string } };

export async function tick(
  authHeader: string | null,
  src: Record<string, string | undefined>,
  seams: { connect?: (url: string) => Promise<{ query: pg.Client["query"]; end(): Promise<void> }>; provider?: ModelProvider } = {},
): Promise<TickResult> {
  const parsed = parseWorkerEnv(src);
  if (!parsed.ok) {
    // Problems name the setting, never its value, so this is safe to log.
    console.error(`tws-audit-worker: not configured: ${parsed.problems.join("; ")}`);
    return { http: 503, body: { claimed: false, error: "worker is not configured" } };
  }
  if (!authorized(authHeader, parsed.env.cronSecret)) {
    console.warn("tws-audit-worker: refused a call without the right cron secret");
    return { http: 401, body: { claimed: false, error: "unauthorized" } };
  }

  const connect =
    seams.connect ??
    (async (url: string) => {
      const ca = parsed.env.databaseCa;
      const ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: false };
      const c = new pg.Client({ connectionString: url.replace(/[?&]sslmode=[^&]*/g, ""), ssl, application_name: "tws-audit-worker" });
      await c.connect();
      return c;
    });
  const client = await connect(parsed.env.databaseUrl);
  try {
    const claim = await claimTask(client, `vercel-${process.env.VERCEL_REGION ?? "local"}-${Date.now()}`, LEASE_SECONDS);
    if (!claim) {
      console.log("tws-audit-worker: queue empty");
      return { http: 200, body: { claimed: false } };
    }
    const provider = seams.provider ?? anthropicProvider({ apiKey: parsed.env.modelKey, timeoutMs: 120_000 });
    const run = claim.kind === "w01_followup" ? runFollowup : runAudit;
    const result = await run(claim, {
      db: pgWorkerDb(client),
      fetchPage: (u) => fetchPublicPage(u),
      fetchRobots: (o) => fetchRobotsTxt(o),
      provider,
      signal: AbortSignal.timeout(RUN_BUDGET_MS),
    });
    console.log(`tws-audit-worker: task ${claim.taskId} -> ${JSON.stringify(result)}`);
    return { http: 200, body: { claimed: true, result } };
  } finally {
    await client.end().catch(() => undefined);
  }
}
