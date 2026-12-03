import type pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { attempt, pool, seed, T1, T2, U } from "./helpers";

// M4-4 audit records, versioned reports and independent review. Synthetic data only.

beforeEach(seed);
afterAll(() => pool.end());

const URL1 = "https://www.bayshore-synthetic.example.com/";
const SHA = "a".repeat(64);
const claims = (sub: string, aal = "aal2") => JSON.stringify({ sub, role: "authenticated", aal });

async function scenario(fn: (s: S) => Promise<void>) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await fn(new S(c));
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

class S {
  c: pg.PoolClient;
  constructor(c: pg.PoolClient) {
    this.c = c;
  }
  async staff(sub: string, aal = "aal2") {
    await this.c.query("reset role");
    await this.c.query("set local role authenticated");
    await this.c.query("select set_config('request.jwt.claims', $1, true)", [claims(sub, aal)]);
  }
  async worker() {
    await this.c.query("reset role");
    await this.c.query("set local role app_worker");
    await this.c.query("select set_config('request.jwt.claims', '', true)");
  }
  async admin() {
    await this.c.query("reset role");
  }
  n = 0;
  async start(by: string = U.analystA, key?: string, maxPages = 3) {
    key ??= `audit-key-${String(++this.n).padStart(4, "0")}`;
    await this.staff(by);
    const r = await this.c.query("select public.start_audit($1, $2, $3, 100, null, $4) id", [T1, URL1, key, maxPages]);
    return r.rows[0].id as string;
  }
  async claim(worker = "w1") {
    await this.worker();
    const r = await this.c.query("select * from worker.claim_task($1, 60)", [worker]);
    return r.rows[0] as { task_id: string; fence: string };
  }
  page(over: Record<string, unknown> = {}) {
    return {
      requested_url: URL1,
      final_url: URL1,
      outcome: "ok",
      http_status: 200,
      content_type: "text/html",
      bytes: 1200,
      truncated: false,
      sha256: SHA,
      extract_version: "aud-extract-1",
      hops: [{ url: URL1, address: "203.0.113.10", status: 200 }],
      fetched_at: "2026-12-01T17:00:00Z",
      ...over,
    };
  }
  async savePage(task: string, fence: string, page: object = this.page()) {
    await this.worker();
    return (await this.c.query("select worker.save_audit_page($1, $2, $3, $4) id", [T1, task, fence, page])).rows[0].id as string | null;
  }
  async draft(task: string, fence: string, outcome = "full") {
    await this.worker();
    return (await this.c.query("select worker.save_audit_draft($1, $2, $3, $4, $5) v", [T1, task, fence, outcome, { observations: [] }])).rows[0].v as
      | number
      | null;
  }
  async toReview(task: string, fence: string) {
    await this.worker();
    await this.c.query("select worker.complete_task($1, $2, $3, 'review')", [T1, task, fence]);
  }
  /** Start, read one page, save a draft and hand it to review. */
  async ready(outcome = "full", by: string = U.analystA) {
    const id = await this.start(by);
    const w = await this.claim();
    await this.savePage(id, w.fence, outcome === "partial" ? this.page({ truncated: true }) : this.page());
    await this.draft(id, w.fence, outcome);
    await this.toReview(id, w.fence);
    return id;
  }
  async task(id: string) {
    await this.admin();
    return (await this.c.query("select * from public.tasks where id = $1", [id])).rows[0];
  }
  async state(id: string, as: string = U.reviewerA) {
    await this.staff(as);
    return (await this.c.query("select * from public.audit_report_state($1, $2)", [T1, id])).rows[0];
  }
  async review(id: string, version: number, decision: string, by: string = U.reviewerA, notes: string | null = "checked") {
    await this.staff(by);
    return attempt(this.c, "select public.review_audit_report($1, $2, $3, $4, $5)", [T1, id, version, decision, notes]);
  }
  async revise(id: string, base: number, by: string = U.analystA, outcome = "full") {
    await this.staff(by);
    const r = await this.c.query("select public.revise_audit_report($1, $2, $3, $4, $5, 'Fixed a wording error') v", [
      T1,
      id,
      base,
      outcome,
      { observations: [{ id: "E-01" }] },
    ]);
    return r.rows[0].v as number;
  }
}

describe("starting an audit", () => {
  it("analysts start L01 audits; the same key returns the same audit", () =>
    scenario(async (s) => {
      const a = await s.start(U.analystA, "same-key-0001");
      const b = await s.start(U.analystA, "same-key-0001");
      expect(b).toBe(a);
      const t = await s.task(a);
      expect(t.kind).toBe("w01_review");
      expect(t.payload).toEqual({ mode: "L01", url: URL1, prospect_id: null, max_pages: 3 });
    }));

  it("refuses TampaWebsiteServices.com, private or test hosts, IP addresses and odd ports (AUD-M04-02/03)", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const bad = [
        "https://tampawebsiteservices.com/",
        "https://WWW.TampaWebsiteServices.com/audit",
        "https://free.tampawebsiteservices.com/",
        "https://tampawebsiteservices.com./",
        "http://localhost/",
        "http://printer.local/",
        "http://site.test/",
        "http://10.0.0.5/",
        "https://example.com:8443/",
        "https://user:pw@example.com/",
        "ftp://example.com/",
        "intranet",
      ];
      for (const [k, url] of bad.entries()) {
        expect(await attempt(s.c, "select public.start_audit($1, $2, $3, 100)", [T1, url, `bad-key-${k}0000`]), url).toBe("22023");
      }
      expect(await attempt(s.c, "select public.start_audit($1, $2, 'pages-key-01', 100, null, 11)", [T1, URL1])).toBe("22023");
    }));

  it("reviewers, other workspaces and anonymous callers cannot start audits", () =>
    scenario(async (s) => {
      for (const u of [U.reviewerA, U.ownerB, U.outsider, U.revokedA]) {
        await s.staff(u);
        expect(await attempt(s.c, "select public.start_audit($1, $2, 'nope-key-01', 100)", [T1, URL1]), u).toBe("42501");
      }
      await s.admin();
      await s.c.query("set local role anon");
      expect(await attempt(s.c, "select public.start_audit($1, $2, 'nope-key-02', 100)", [T1, URL1])).toBe("42501");
    }));
});

describe("worker writes (AUD-M04-16, W01-07/08)", () => {
  it("saves pages and a first draft, then hands the audit to review", () =>
    scenario(async (s) => {
      const id = await s.ready();
      expect((await s.task(id)).status).toBe("review");
      const st = await s.state(id);
      expect(st).toMatchObject({ latest_version: 1, latest_outcome: "full", decision: null, approved: false });
    }));

  it("a worker whose lease was taken over cannot write anything", () =>
    scenario(async (s) => {
      const id = await s.start();
      const w1 = await s.claim("w1");
      await s.admin();
      await s.c.query("update public.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [id]);
      const w2 = await s.claim("w2");
      expect(Number(w2.fence)).toBeGreaterThan(Number(w1.fence));
      await s.worker();
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, $3, $4)", [T1, id, w1.fence, s.page()])).toBe("40001");
      expect(await attempt(s.c, "select worker.save_audit_draft($1, $2, $3, 'blocked', '{\"observations\": []}')", [T1, id, w1.fence])).toBe("40001");
      expect(await s.savePage(id, w2.fence)).not.toBeNull();
    }));

  it("a canceled audit gets no more writes", () =>
    scenario(async (s) => {
      const id = await s.start();
      const w = await s.claim();
      await s.staff(U.analystA);
      await s.c.query("select public.cancel_task($1, $2)", [T1, id]);
      await s.worker();
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, $3, $4)", [T1, id, w.fence, s.page()])).toBe("57014");
    }));

  it("if the requester loses access mid-run, the audit is blocked and its money released", () =>
    scenario(async (s) => {
      const id = await s.start();
      const w = await s.claim();
      await s.admin();
      await s.c.query("update public.memberships set status = 'revoked' where tenant_id = $1 and user_id = $2", [T1, U.analystA]);
      expect(await s.savePage(id, w.fence)).toBeNull();
      const t = await s.task(id);
      expect(t.status).toBe("blocked");
      expect(t.block_reason).toBe("requester access revoked");
      expect(t.reserved_cents).toBe(t.spent_cents);
      expect((await s.c.query("select count(*)::int n from public.audit_pages where task_id = $1", [id])).rows[0].n).toBe(0);
    }));

  it("page limit, refused addresses and one draft per audit", () =>
    scenario(async (s) => {
      const id = await s.start(U.analystA, "limit-key-01", 1);
      const w = await s.claim();
      await s.worker();
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, $3, $4)", [T1, id, w.fence, s.page({ requested_url: "https://tampawebsiteservices.com/" })])).toBe(
        "22023",
      );
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, $3, $4)", [T1, id, w.fence, s.page({ final_url: "http://10.0.0.5/" })])).toBe("22023");
      await s.savePage(id, w.fence);
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, $3, $4)", [T1, id, w.fence, s.page()])).toBe("54000");
      await s.draft(id, w.fence);
      expect(await attempt(s.c, "select worker.save_audit_draft($1, $2, $3, 'full', '{\"observations\": []}')", [T1, id, w.fence])).toBe("23505");
    }));

  it("a report is only full when every page was fully read (AUD-M04-17, W01-04)", () =>
    scenario(async (s) => {
      const id = await s.start();
      const w = await s.claim();
      await s.worker();
      // No page read yet: only a blocked report is possible.
      expect(await attempt(s.c, "select worker.save_audit_draft($1, $2, $3, 'partial', '{\"observations\": []}')", [T1, id, w.fence])).toBe("22023");
      await s.savePage(id, w.fence);
      await s.savePage(id, w.fence, s.page({ outcome: "failed", sha256: null, http_status: 503, bytes: 0, reason: "HTTP 503" }));
      expect(await attempt(s.c, "select worker.save_audit_draft($1, $2, $3, 'full', '{\"observations\": []}')", [T1, id, w.fence])).toBe("22023");
      expect(await s.draft(id, w.fence, "partial")).toBe(1);
    }));

  it("staff cannot call worker functions, and the worker cannot review", () =>
    scenario(async (s) => {
      const id = await s.start();
      await s.staff(U.ownerA);
      expect(await attempt(s.c, "select worker.save_audit_page($1, $2, 1, '{}')", [T1, id])).toBe("42501");
      await s.worker();
      expect(await attempt(s.c, "select public.review_audit_report($1, $2, 1, 'accept')", [T1, id])).toBe("42501");
    }));
});

describe("independent review (W01-09, AUD-M04-15/17/18)", () => {
  it("a reviewer accepts; the audit is completed and approved", () =>
    scenario(async (s) => {
      const id = await s.ready();
      expect(await s.review(id, 1, "accept")).toBeNull();
      expect((await s.task(id)).status).toBe("completed");
      expect(await s.state(id)).toMatchObject({ latest_version: 1, decision: "accept", decided_by: U.reviewerA, approved: true });
    }));

  it("nobody reviews an audit they started or edited", () =>
    scenario(async (s) => {
      const own = await s.ready("full", U.ownerA);
      expect(await s.review(own, 1, "accept", U.ownerA)).toBe("42501");
      const id = await s.ready();
      expect(await s.review(id, 1, "accept", U.analystA)).toBe("42501"); // analysts cannot review at all
      await s.admin();
      await s.c.query("insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'analyst', $3)", [T1, U.reviewerA, U.ownerA]);
      const v2 = await s.revise(id, 1, U.reviewerA);
      expect(await s.review(id, v2, "accept", U.reviewerA)).toBe("42501"); // edited it, so cannot review it
      expect(await s.review(id, v2, "accept", U.ownerA)).toBeNull(); // someone independent can
    }));

  it("an owner reviewing needs MFA; other workspaces cannot review", () =>
    scenario(async (s) => {
      const id = await s.ready();
      await s.staff(U.ownerA, "aal1");
      expect(await attempt(s.c, "select public.review_audit_report($1, $2, 1, 'accept', 'ok')", [T1, id])).toBe("42501");
      expect(await s.review(id, 1, "accept", U.ownerB)).toBe("42501");
    }));

  it("every reviewer needs two-factor sign-in to record a decision", () =>
    scenario(async (s) => {
      const id = await s.ready();
      await s.staff(U.reviewerA, "aal1");
      expect(await attempt(s.c, "select public.review_audit_report($1, $2, 1, 'accept', 'ok')", [T1, id])).toBe("42501");
      expect((await s.task(id)).status).toBe("review");
      expect(await s.review(id, 1, "accept", U.reviewerA)).toBeNull(); // same reviewer with two-factor
    }));

  it("acceptance must match the report: partial is accepted only as partial", () =>
    scenario(async (s) => {
      const id = await s.ready("partial");
      expect(await s.review(id, 1, "accept")).toBe("22023");
      expect(await s.review(id, 1, "accept_partial")).toBeNull();
      expect(await s.state(id)).toMatchObject({ latest_outcome: "partial", decision: "accept_partial", approved: true });
      const full = await s.ready("full");
      expect(await s.review(full, 1, "accept_partial")).toBe("22023");
    }));

  it("rejecting or asking for changes needs a reason", () =>
    scenario(async (s) => {
      const id = await s.ready();
      expect(await s.review(id, 1, "reject", U.reviewerA, null)).toBe("22023");
      expect(await s.review(id, 1, "request_revision", U.reviewerA, "  ")).toBe("22023");
      expect(await s.review(id, 1, "request_revision", U.reviewerA, "Second observation lacks a source")).toBeNull();
      expect((await s.task(id)).status).toBe("review");
      const v2 = await s.revise(id, 1);
      expect(await s.review(id, v2, "reject", U.reviewerA, "Still unsupported")).toBeNull();
      const t = await s.task(id);
      expect(t.status).toBe("failed");
      expect(t.block_reason).toBe("rejected in review");
    }));

  it("a revision after approval removes the approval; the old version cannot be re-approved (AUD-M04-15)", () =>
    scenario(async (s) => {
      const id = await s.ready();
      expect(await s.review(id, 1, "accept")).toBeNull();
      const v2 = await s.revise(id, 1);
      expect(v2).toBe(2);
      expect((await s.task(id)).status).toBe("review");
      expect(await s.state(id)).toMatchObject({ latest_version: 2, decision: null, approved: false });
      expect(await s.review(id, 1, "accept")).toBe("40001");
      // The v1 approval is still on record, unchanged.
      await s.admin();
      const hist = await s.c.query("select report_version, decision from public.audit_reviews where task_id = $1 order by report_version", [id]);
      expect(hist.rows).toEqual([{ report_version: 1, decision: "accept" }]);
    }));

  it("two people editing at once: the second edit must start from the latest version", () =>
    scenario(async (s) => {
      const id = await s.ready();
      await s.revise(id, 1, U.analystA);
      await s.staff(U.ownerA);
      expect(
        await attempt(s.c, "select public.revise_audit_report($1, $2, 1, 'full', '{\"observations\": []}', 'my edit')", [T1, id]),
      ).toBe("40001");
      expect(await attempt(s.c, "select public.revise_audit_report($1, $2, 2, 'full', '{\"observations\": []}', '')", [T1, id])).toBe("22023");
      expect(await attempt(s.c, "select public.revise_audit_report($1, $2, 2, 'full', '{\"observations\": []}', 'ok')", [T1, id])).toBeNull();
      await s.staff(U.reviewerA);
      expect(await attempt(s.c, "select public.revise_audit_report($1, $2, 3, 'full', '{\"observations\": []}', 'x')", [T1, id])).toBe("42501");
    }));
});

describe("records are permanent and private", () => {
  it("pages, versions and reviews cannot be changed or deleted, even by the database owner", () =>
    scenario(async (s) => {
      const id = await s.ready();
      await s.review(id, 1, "accept");
      await s.admin();
      for (const sql of [
        "update public.audit_reports set outcome = 'partial' where task_id = $1",
        "delete from public.audit_reports where task_id = $1",
        "update public.audit_reviews set decision = 'reject' where task_id = $1",
        "delete from public.audit_pages where task_id = $1",
      ]) {
        expect(await attempt(s.c, sql, [id]), sql).toBe("42501");
      }
    }));

  it("staff cannot write the tables directly, and other workspaces see nothing", () =>
    scenario(async (s) => {
      const id = await s.ready();
      await s.staff(U.ownerA);
      expect(
        await attempt(
          s.c,
          "insert into public.audit_reviews (tenant_id, task_id, report_version, reviewer_id, decision) values ($1, $2, 1, $3, 'accept')",
          [T1, id, U.ownerA],
        ),
      ).toBe("42501");
      for (const u of [U.ownerB, U.analystB, U.outsider]) {
        await s.staff(u);
        for (const t of ["audit_pages", "audit_reports", "audit_reviews"]) {
          expect((await s.c.query(`select count(*)::int n from public.${t}`)).rows[0].n, `${u} ${t}`).toBe(0);
        }
        expect((await s.c.query("select * from public.audit_report_state($1, $2)", [T1, id])).rows).toEqual([]);
      }
      await s.staff(U.ownerB);
      expect(await attempt(s.c, "select public.review_audit_report($1, $2, 1, 'accept', 'x')", [T2, id])).toBe("P0002");
    }));
});
