import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { FetchResult } from "@/audit/fetch";
import { fakeProvider, ModelError } from "@/audit/model";
import { parseEnv } from "@/lib/env";
import { choosePages, runAudit, WorkerStop, type Claim, type FollowupInput, type WorkerDb } from "@/worker/audit";
import { runFollowup } from "@/worker/followup";
import { buildPreview } from "@/audit/preview";
import { SAMPLE_SITES } from "@/app/app/reviews/preview/samples";
import { authorized, parseWorkerEnv, tick } from "@/worker/tick";

// M4-6 worker flow with a fake database, fake websites and a fake model. Nothing real is contacted.

const dir = fileURLToPath(new URL("../fixtures/sites/", import.meta.url));
const HOME = "https://www.bayshore-synthetic-plumbing.example.com/";
const SITE: Record<string, string> = {
  [HOME]: "plumbing-home",
  [HOME + "services/"]: "roofing-mailto",
  [HOME + "about"]: "hvac-conflicting-phones",
};
const ok = (url: string, name: string): FetchResult => {
  const body = readFileSync(dir + name + ".html", "utf8");
  return { outcome: "ok", requestedUrl: url, finalUrl: url, fetchedAt: "2026-12-01T17:00:00.000Z", hops: [], httpStatus: 200, contentType: "text/html", bytes: body.length, truncated: false, sha256: "b".repeat(64), body, reason: null };
};
const failed = (url: string, reason: string): FetchResult => ({ outcome: "failed", requestedUrl: url, finalUrl: null, fetchedAt: "2026-12-01T17:00:00.000Z", hops: [], httpStatus: 503, contentType: null, bytes: 0, truncated: false, sha256: null, body: null, reason });
const EMPTY_DRAFT = JSON.stringify({ findings: [], opportunities: [], unknowns: ["Whether calls are answered is unknown."] });

function claim(over: Partial<Claim> = {}): Claim {
  return { tenantId: "t1", taskId: "task-1", fence: "1", kind: "w01_review", payload: { mode: "L01", url: HOME, max_pages: 3 }, reservedCents: 100, ...over };
}

function fakeDb(over: Partial<WorkerDb> = {}) {
  const log: string[] = [];
  const pages: FetchResult[] = [];
  const usage: number[] = [];
  let draft: { outcome: string; content: Record<string, unknown> } | null = null;
  let remaining = 100;
  const db: WorkerDb = {
    async savePage(_c, p) {
      log.push(`page ${p.requestedUrl} ${p.outcome}`);
      pages.push(p);
      return true;
    },
    async methods() {
      log.push("methods");
      return { refs: [{ entryId: "TWS-DT-074", status: "provisional_framework", excerpt: "Conversion path review" }], snapshotId: "snap-1" };
    },
    async recordUsage(_c, cents) {
      usage.push(cents);
      remaining -= cents;
      return remaining;
    },
    async saveDraft(_c, outcome, content) {
      log.push(`draft ${outcome}`);
      draft = { outcome, content: content as Record<string, unknown> };
      return true;
    },
    async complete(_c, status) {
      log.push(`complete ${status}`);
    },
    async followupInput() {
      log.push("followup input");
      return null;
    },
    async saveFollowup(_c, outcome, content) {
      log.push(`followup saved ${outcome}`);
      draft = { outcome, content: content as Record<string, unknown> };
      return true;
    },
    ...over,
  };
  return { db, log, pages, usage, get draft() { return draft; } };
}

const site = (robots: string | null = null, overrides: Record<string, FetchResult> = {}) => {
  const fetched: string[] = [];
  return {
    fetched,
    fetchPage: async (u: string) => {
      fetched.push(u);
      return overrides[u] ?? (SITE[u] ? ok(u, SITE[u]!) : failed(u, "HTTP 404"));
    },
    fetchRobots: async (o: string) =>
      robots === null ? failed(o + "/robots.txt", "HTTP 404") : { ...ok(o + "/robots.txt", "plumbing-home"), contentType: "text/plain", body: robots },
  };
};

describe("choosing pages", () => {
  it("prefers contact and service pages on the same site, skips files and other sites", () => {
    const home = new URL(HOME);
    const links = [
      { kind: "internal", resolved: HOME + "blog/post-1" },
      { kind: "external", resolved: "https://social.example.org/x" },
      { kind: "internal", resolved: HOME + "brochure.pdf" },
      { kind: "internal", resolved: HOME + "contact" },
      { kind: "internal", resolved: HOME },
      { kind: "internal", resolved: HOME + "contact" },
      { kind: "tel", resolved: "tel:+18135550142" },
      { kind: "internal", resolved: "http://www.bayshore-synthetic-plumbing.example.com/services/" }, // downgrade to http
    ];
    expect(choosePages(home, links, 2)).toEqual([HOME + "contact", HOME + "blog/post-1"]);
    expect(choosePages(home, links, 0)).toEqual([]);
  });
});

describe("runAudit", () => {
  it("W01-01: reads the homepage and two linked pages, drafts, and hands off to review", async () => {
    const f = fakeDb();
    const s = site();
    const p = fakeProvider([{ text: EMPTY_DRAFT, inputTokens: 10_000, outputTokens: 2_000 }]);
    const r = await runAudit(claim(), { db: f.db, ...s, provider: p });
    expect(r).toEqual({ status: "review", outcome: "full", pages: 3, cents: 4, draft: "drafted" });
    expect(s.fetched).toEqual([HOME, HOME + "services/", HOME + "about"]);
    expect(f.log).toEqual([`page ${HOME} ok`, `page ${HOME}services/ ok`, `page ${HOME}about ok`, "methods", "draft full", "complete review"]);
    expect(f.usage).toEqual([0, 4]);
    const content = f.draft!.content;
    expect(content.mode).toBe("L01");
    expect((content.observations as unknown[]).length).toBeGreaterThan(10);
    expect(content.limitations).toContain("Internal first-pass review. Not reviewed yet. Not for sending to anyone.");
    expect(p.requests[0]!.user).toContain("TWS-DT-074");
  });

  it("respects robots.txt: a disallowed page is recorded as blocked and never fetched", async () => {
    const f = fakeDb();
    const s = site("User-agent: *\nDisallow: /services/\n");
    const r = await runAudit(claim(), { db: f.db, ...s, provider: fakeProvider([{ text: EMPTY_DRAFT }]) });
    expect(s.fetched).not.toContain(HOME + "services/");
    expect(f.pages.find((p) => p.requestedUrl === HOME + "services/")).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("robots.txt") });
    expect(r).toMatchObject({ status: "review", outcome: "partial" });
  });

  it("W01-04: if the homepage cannot be read, the report is 'blocked' and no AI call is made", async () => {
    const f = fakeDb();
    const p = fakeProvider([{ text: EMPTY_DRAFT }]);
    const r = await runAudit(claim(), { db: f.db, ...site(null, { [HOME]: failed(HOME, "time limit reached") }), provider: p });
    expect(r).toMatchObject({ status: "review", outcome: "blocked", pages: 1 });
    expect(p.requests).toHaveLength(0);
    expect(f.log).not.toContain("methods");
    expect(f.usage).toEqual([]);
  });

  it("an AI failure still saves the evidence, marked partial, with the reason", async () => {
    const f = fakeDb();
    const r = await runAudit(claim(), { db: f.db, ...site(), provider: fakeProvider([new ModelError("model provider returned HTTP 529", 529, true)]) });
    expect(r).toMatchObject({ status: "review", outcome: "partial", draft: "provider_error" });
    expect(f.draft!.content.draft).toBeNull();
    expect(JSON.stringify(f.draft!.content.limitations)).toContain("HTTP 529");
  });

  it("W01-07: when the requester loses access, the worker stops at once", async () => {
    let calls = 0;
    const f = fakeDb({ savePage: async () => ++calls < 2 });
    const r = await runAudit(claim(), { db: f.db, ...site(), provider: fakeProvider([{ text: EMPTY_DRAFT }]) });
    expect(r).toEqual({ status: "stopped", why: "revoked" });
    expect(f.log).not.toContain("draft full");
  });

  it("W01-08: a cancel during the run ends it as canceled", async () => {
    const f = fakeDb({
      recordUsage: async () => {
        throw new WorkerStop("canceled");
      },
    });
    const r = await runAudit(claim(), { db: f.db, ...site(), provider: fakeProvider([{ text: EMPTY_DRAFT }]) });
    expect(r).toEqual({ status: "stopped", why: "canceled" });
    expect(f.log).toContain("complete canceled");
  });

  it("AUD-M04-16: a refused charge stops everything; nothing more is saved", async () => {
    let n = 0;
    const f = fakeDb({ recordUsage: async () => (n++ === 0 ? 100 : -1) });
    const r = await runAudit(claim(), { db: f.db, ...site(), provider: fakeProvider([{ text: EMPTY_DRAFT }]) });
    expect(r).toEqual({ status: "stopped", why: "budget" });
    expect(f.log.filter((l) => l.startsWith("draft") || l.startsWith("complete"))).toEqual([]);
  });

  it("a stale lease stops without writing", async () => {
    const f = fakeDb({
      methods: async () => {
        throw new WorkerStop("stale");
      },
    });
    const r = await runAudit(claim(), { db: f.db, ...site(), provider: fakeProvider([{ text: EMPTY_DRAFT }]) });
    expect(r).toEqual({ status: "stopped", why: "stale" });
    expect(f.log).not.toContain("complete canceled");
  });

  it("refuses TampaWebsiteServices.com and unsupported modes without fetching anything", async () => {
    for (const payload of [{ mode: "L01", url: "https://tampawebsiteservices.com/" }, { mode: "L02", url: HOME }]) {
      const f = fakeDb();
      const s = site();
      const r = await runAudit(claim({ payload }), { db: f.db, ...s, provider: fakeProvider([]) });
      expect(r.status).toBe("failed");
      expect(s.fetched).toEqual([]);
      expect(f.log).toEqual(["complete failed"]);
    }
  });
});

describe("worker settings and entry point", () => {
  const good = {
    WORKER_DATABASE_URL: "postgresql://audit_worker.qsrhjmutyhxjhejvcgqj:pw-not-real@aws-0-us-east-1.pooler.supabase.com:5432/postgres",
    AUDIT_MODEL_KEY: "sk-test-0000000000000000000000000000",
    CRON_SECRET: "c".repeat(40),
  };

  it("accepts only the audit_worker login and refuses website settings, never echoing values", () => {
    expect(parseWorkerEnv(good).ok).toBe(true);
    const bad = parseWorkerEnv({
      ...good,
      WORKER_DATABASE_URL: "postgresql://postgres.qsrhjmutyhxjhejvcgqj:secret-pw@host:5432/postgres",
      ANTHROPIC_API_KEY: "sk-website-key-0000000000",
      OTHER: "https://upiviyzekrvwkwsdrunj.supabase.co",
      CRON_SECRET: "short",
    });
    expect(bad.ok).toBe(false);
    const text = JSON.stringify(bad);
    expect(text).toContain("audit_worker login");
    expect(text).toContain("ANTHROPIC_API_KEY must not be set");
    expect(text).toContain("OTHER points at a TampaWebsiteServices.com resource");
    expect(text).toContain("CRON_SECRET");
    expect(text).not.toContain("secret-pw");
    expect(text).not.toContain("sk-website-key");
    expect(parseWorkerEnv({ ...good, WORKER_DATABASE_CA: "not a cert" }).ok).toBe(false);
  });

  it("the web app refuses to start with worker settings", () => {
    const web = { APP_ENV: "test", NEXT_PUBLIC_SUPABASE_URL: "https://qsrhjmutyhxjhejvcgqj.supabase.co", NEXT_PUBLIC_SUPABASE_ANON_KEY: "a".repeat(40) };
    expect(() => parseEnv({ ...web, AUDIT_MODEL_KEY: "x".repeat(30) })).toThrow("AUDIT_MODEL_KEY must not be set");
    expect(() => parseEnv({ ...web, WORKER_DATABASE_URL: "postgresql://x" })).toThrow("WORKER_DATABASE_URL must not be set");
  });

  it("logs which setting is wrong by name only, never its value", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secretUrl = "postgresql://postgres.qsrhjmutyhxjhejvcgqj:very-secret-pw@host:5432/postgres";
    expect((await tick("x", { ...good, WORKER_DATABASE_URL: secretUrl, AUDIT_MODEL_KEY: "short-key" })).http).toBe(503);
    const logged = spy.mock.calls.flat().join(" ");
    spy.mockRestore();
    expect(logged).toContain("WORKER_DATABASE_URL must use the audit_worker login");
    expect(logged).toContain("AUDIT_MODEL_KEY is missing");
    expect(logged).not.toContain("very-secret-pw");
    expect(logged).not.toContain("short-key");
  });

  it("checks the cron secret exactly", () => {
    expect(authorized(`Bearer ${good.CRON_SECRET}`, good.CRON_SECRET)).toBe(true);
    expect(authorized(`Bearer ${good.CRON_SECRET}x`, good.CRON_SECRET)).toBe(false);
    expect(authorized(null, good.CRON_SECRET)).toBe(false);
  });

  it("does not touch the database when misconfigured or unauthorized; claims nothing when the queue is empty", async () => {
    let connects = 0;
    const connect = async () => {
      connects++;
      return { query: (async () => ({ rows: [] })) as never, end: async () => undefined };
    };
    expect((await tick(`Bearer ${good.CRON_SECRET}`, {}, { connect })).http).toBe(503);
    expect((await tick("Bearer wrong", good, { connect })).http).toBe(401);
    expect(connects).toBe(0);
    expect(await tick(`Bearer ${good.CRON_SECRET}`, good, { connect, provider: fakeProvider([]) })).toEqual({ http: 200, body: { claimed: false } });
    expect(connects).toBe(1);
  });
});

describe("L02 update with owner answers (ADR-0006)", () => {
  const base = buildPreview("plumbing-home", SAMPLE_SITES["plumbing-home"]!.html).content;
  const input = (over: Partial<FollowupInput> = {}): FollowupInput => ({
    parentTask: "task-1",
    baseVersion: 1,
    baseOutcome: "full",
    content: base,
    answers: [{ id: "A-01", question: "Whether calls are answered during business hours is unknown.", answer: "Calls go to the office until 5pm, then to a cell phone." }],
    ...over,
  });
  const fu = (over: Partial<Claim> = {}) => claim({ kind: "w01_followup", payload: {}, ...over });
  const reply = JSON.stringify({
    findings: [{ id: "F-01", claim: "The owner says calls go to the office until 5pm, then to a cell phone.", class: "reported", evidence: ["A-01"], confidence: "medium", rationale: "Owner answer.", alternatives: [], knowledge_refs: [] }],
    opportunities: [],
    unknowns: [],
  });

  it("drafts from the stored evidence plus the answers, saves the next version, and never reads the website", async () => {
    const f = fakeDb({ followupInput: async () => input() });
    const s = site();
    const p = fakeProvider([{ text: reply, inputTokens: 10_000, outputTokens: 2_000 }]);
    const r = await runFollowup(fu(), { db: f.db, ...s, provider: p });
    expect(r).toMatchObject({ status: "review", outcome: "full", cents: 4, draft: "drafted" });
    expect(s.fetched).toEqual([]);
    expect(p.requests[0]!.user).toContain("<owner_answers>");
    expect(p.requests[0]!.user).toContain("Calls go to the office until 5pm");
    expect(f.log.slice(-2)).toEqual(["followup saved full", "complete completed"]);
    const c = f.draft!.content as { answers: unknown[]; based_on_version: number; limitations: string[]; draft: { findings: unknown[] } };
    expect(c.answers).toHaveLength(1);
    expect(c.based_on_version).toBe(1);
    expect(c.limitations[0]).toContain("not verified facts");
    expect(c.draft.findings).toHaveLength(1);
  });

  it("a failed AI update saves nothing and leaves the review as it was", async () => {
    const f = fakeDb({ followupInput: async () => input() });
    const r = await runFollowup(fu(), { db: f.db, ...site(), provider: fakeProvider([new ModelError("model provider returned HTTP 529", 529, true)]) });
    expect(r.status).toBe("failed");
    expect(f.log).not.toContain("followup saved full");
    expect(f.log).toContain("complete failed");
  });

  it("stops if the requester lost access, and refuses when there are no answers", async () => {
    const gone = fakeDb({ followupInput: async () => null });
    expect(await runFollowup(fu(), { db: gone.db, ...site(), provider: fakeProvider([]) })).toEqual({ status: "stopped", why: "revoked" });
    const none = fakeDb({ followupInput: async () => input({ answers: [] }) });
    expect(await runFollowup(fu(), { db: none.db, ...site(), provider: fakeProvider([]) })).toEqual({ status: "failed", reason: "no answers to use" });
  });
});
