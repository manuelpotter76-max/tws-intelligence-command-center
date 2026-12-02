import { z } from "zod";

/**
 * Runtime configuration guard.
 *
 * The Command Center must never run with credentials or resources that belong
 * to TampaWebsiteServices.com (ADR-01, DBSEC-01). This module refuses to start
 * when it sees any of them, and it never echoes secret values in errors.
 */

/** Resource identifiers owned by the live website. Never valid here. */
export const WEBSITE_RESOURCE_IDS = [
  "upiviyzekrvwkwsdrunj", // website Supabase project ref
  "tampa-website-services", // website repo / Vercel project name
] as const;

/**
 * Variables the website uses (or that M1 must not hold at runtime).
 * Their presence means the environment was copied or misconfigured.
 */
export const FORBIDDEN_KEYS = [
  "SUPABASE_SERVICE_ROLE_KEY", // runtime never holds service_role (ADR-03)
  "RESEND_API_KEY",
  "LEAD_FROM_EMAIL",
  "LEAD_NOTIFY_EMAIL",
  "ZOHO_CLIENT_ID",
  "ZOHO_CLIENT_SECRET",
  "ZOOM_WEBHOOK_SECRET",
  "PAGESPEED_API_KEY",
  "ANTHROPIC_API_KEY", // no model calls in M1
  "CRON_SECRET",
  "WORKER_DATABASE_URL", // worker-only settings: the web app must never hold them (ADR-0005)
  "AUDIT_MODEL_KEY",
] as const;

const schema = z.object({
  APP_ENV: z.enum(["development", "test", "staging", "production"]),
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20),
});

export type AppEnv = z.infer<typeof schema>;

export class EnvError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment: ${problems.join("; ")}`);
    this.name = "EnvError";
  }
}

export function parseEnv(source: Record<string, string | undefined>): AppEnv {
  const problems: string[] = [];

  for (const key of FORBIDDEN_KEYS) {
    if (source[key] !== undefined && source[key] !== "") {
      problems.push(`${key} must not be set in this application`);
    }
  }

  for (const [key, value] of Object.entries(source)) {
    if (!value) continue;
    for (const id of WEBSITE_RESOURCE_IDS) {
      if (value.includes(id)) {
        problems.push(`${key} references a TampaWebsiteServices.com resource`);
      }
    }
  }

  const result = schema.safeParse(source);
  if (!result.success) {
    for (const issue of result.error.issues) {
      problems.push(`${issue.path.join(".") || "env"} is missing or invalid`);
    }
  }

  if (problems.length > 0 || !result.success) {
    throw new EnvError(problems);
  }
  return result.data;
}

let cached: AppEnv | undefined;

/** Validated env for server code. Throws on first use if misconfigured. */
export function env(): AppEnv {
  cached ??= parseEnv(process.env);
  return cached;
}
