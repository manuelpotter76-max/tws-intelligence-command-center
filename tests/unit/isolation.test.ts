import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_KEYS, WEBSITE_RESOURCE_IDS } from "@/lib/env";

// DBSEC-01 / ADR-0001: nothing that ships or runs may point at the website.
const SCANNED = ["src", "scripts", "supabase", ".github", "next.config.ts", ".env.example", "package.json"];

// Files allowed to name website resources, only to refuse them.
const GUARDS = new Set([
  "src/lib/env.ts",
  "scripts/migrate.mjs",
  "scripts/backup/dump.sh",
  "scripts/knowledge/stage.ts",
  "src/worker/tick.ts", // the worker's own refusal of website settings
]);

function envWith(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", ...extra } as unknown as NodeJS.ProcessEnv;
}

function files(path: string): string[] {
  const s = statSync(path, { throwIfNoEntry: false });
  if (!s) return [];
  if (s.isFile()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

describe("isolation from TampaWebsiteServices.com (DBSEC-01)", () => {
  const all = SCANNED.flatMap(files);

  it("scans a meaningful set of files", () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it("no shipped file references a website resource, except the guards", () => {
    const offenders = all.filter((f) => {
      if (GUARDS.has(f)) return false;
      const text = readFileSync(f, "utf8");
      return WEBSITE_RESOURCE_IDS.some((id) => text.includes(id));
    });
    expect(offenders).toEqual([]);
  });

  it("each guard really does name the website database so it can refuse it", () => {
    for (const f of GUARDS) {
      expect(readFileSync(f, "utf8")).toContain("upiviyzekrvwkwsdrunj");
    }
  });

  it("the example env file holds no website secret names", () => {
    const text = readFileSync(".env.example", "utf8");
    for (const key of FORBIDDEN_KEYS) expect(text).not.toContain(key);
  });

  it("the migration runner refuses the website database before connecting", () => {
    const r = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
      env: envWith({ DATABASE_URL: "postgres://u:p@db.upiviyzekrvwkwsdrunj.supabase.co:5432/postgres" }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing");
  });

  it("the backup script refuses the website database", () => {
    const r = spawnSync("bash", ["scripts/backup/dump.sh", "/tmp/never-written"], {
      env: envWith({ SOURCE_DB_URL: "postgres://u:p@db.upiviyzekrvwkwsdrunj.supabase.co:5432/postgres" }),
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing");
  });

  it("the backup script refuses any project other than the expected one", () => {
    const r = spawnSync("bash", ["scripts/backup/dump.sh", "/tmp/never-written"], {
      env: envWith({
        SOURCE_DB_URL: "postgres://u:p@db.someotherproject.supabase.co:5432/postgres",
        EXPECT_REF: "qsrhjmutyhxjhejvcgqj",
      }),
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not for project");
  });

  it("the restore drill refuses to restore into a Supabase database", () => {
    const r = spawnSync("bash", ["scripts/backup/restore-drill.sh", "/tmp/none"], {
      env: envWith({ TARGET_DB_URL: "postgres://u:p@db.qsrhjmutyhxjhejvcgqj.supabase.co:5432/postgres" }),
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("throwaway");
  });
});
