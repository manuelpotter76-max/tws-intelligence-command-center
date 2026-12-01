import { describe, expect, it } from "vitest";
import { EnvError, parseEnv } from "@/lib/env";

const valid = {
  APP_ENV: "staging",
  NEXT_PUBLIC_SUPABASE_URL: "https://qsrhjmutyhxjhejvcgqj.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "sb_publishable_example_key_000000",
};

function problemsOf(source: Record<string, string | undefined>): string[] {
  try {
    parseEnv(source);
    return [];
  } catch (e) {
    if (e instanceof EnvError) return e.problems;
    throw e;
  }
}

describe("parseEnv (ADR-01 isolation guard, DBSEC-01)", () => {
  it("accepts a complete Command Center environment", () => {
    expect(parseEnv(valid).APP_ENV).toBe("staging");
  });

  it("rejects the website's Supabase project", () => {
    const problems = problemsOf({
      ...valid,
      NEXT_PUBLIC_SUPABASE_URL: "https://upiviyzekrvwkwsdrunj.supabase.co",
    });
    expect(problems).toContain(
      "NEXT_PUBLIC_SUPABASE_URL references a TampaWebsiteServices.com resource",
    );
  });

  it.each([
    "SUPABASE_SERVICE_ROLE_KEY",
    "RESEND_API_KEY",
    "ZOHO_CLIENT_SECRET",
    "ANTHROPIC_API_KEY",
  ])("refuses to run with %s present", (key) => {
    expect(problemsOf({ ...valid, [key]: "anything" })).toContain(
      `${key} must not be set in this application`,
    );
  });

  it("never includes secret values in the error message", () => {
    const secret = "super-secret-value-123456";
    try {
      parseEnv({ ...valid, RESEND_API_KEY: secret });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });

  it("reports missing required values", () => {
    expect(problemsOf({ APP_ENV: "staging" }).length).toBeGreaterThan(0);
  });
});
