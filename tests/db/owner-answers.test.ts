import type pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { attempt, pool, seed, T1, U } from "./helpers";

// L02 step 1 (ADR-0006): owner answers and the AI update. Synthetic data only.

beforeEach(seed);
afterAll(() => pool.end());

const URL1 = "https://www.bayshore-synthetic.example.com/";
const SHA = "a".repeat(64);
const Q1 = "Whether calls are answered during business hours is unknown.";
const OTHER = "Other information from the owner";
const claims = (sub: string, aal = "aal2") => JSON.stringify({ sub, role: "authenticated", aal });

async function scenario(fn: (c: pg.PoolClient) => Promise<void>) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await fn(c);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}
async function staff(c: pg.PoolClient, sub: string) {
  await c.query("reset role");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claims', $1, true)", [claims(sub)]);
}
async function worker(c: pg.PoolClient) {
  await c.query("reset role");
  await c.query("set local role app_worker");
  await c.query("select set_config('request.jwt.claims', '', true)");
}

/** A review in "review" with version 1 whose draft asks one question. */
async function ready(c: pg.PoolClient, by: string = U.analystA) {
  await staff(c, by);
  const id = (await c.query("select public.start_audit($1, $2, 'answers-key-01', 100) id", [T1, URL1])).rows[0].id as string;
  await worker(c);
  const w = (await c.query("select * from worker.claim_task('w1', 60)")).rows[0];
  await c.query("select worker.save_audit_page($1, $2, $3, $4)", [
    T1, id, w.fence,
    { requested_url: URL1, final_url: URL1, outcome: "ok", http_status: 200, content_type: "text/html", bytes: 10, truncated: false, sha256: SHA, hops: [], fetched_at: "2026-12-02T12:00:00Z" },
  ]);
  await c.query("select worker.save_audit_draft($1, $2, $3, 'full', $4)", [T1, id, w.fence, { observations: [], draft: { findings: [], opportunities: [], unknowns: [Q1] } }]);
  await c.query("select worker.complete_task($1, $2, $3, 'review')", [T1, id, w.fence]);
  return id;
}
const answer = (c: pg.PoolClient, id: string, version: number, answers: object) =>
  attempt(c, "select public.save_audit_answers($1, $2, $3, $4)", [T1, id, version, JSON.stringify(answers)]);

describe("recording answers", () => {
  it("owners and analysts record answers to this version's questions; they are permanent and logged", () =>
    scenario(async (c) => {
      const id = await ready(c);
      await staff(c, U.analystA);
      expect(await answer(c, id, 1, [{ question: Q1, answer: "Office until 5pm, then a cell phone." }, { question: OTHER, answer: "They run Google Ads." }, { question: Q1, answer: "  " }])).toBeNull();
      await c.query("reset role");
      const rows = (await c.query("select question, answer, answered_by, report_version from public.audit_answers where task_id = $1 order by id", [id])).rows;
      expect(rows).toEqual([
        { question: Q1, answer: "Office until 5pm, then a cell phone.", answered_by: U.analystA, report_version: 1 },
        { question: OTHER, answer: "They run Google Ads.", answered_by: U.analystA, report_version: 1 },
      ]);
      expect((await c.query("select count(*)::int n from public.audit_events where action = 'audit.answers'")).rows[0].n).toBe(1);
      expect(await attempt(c, "update public.audit_answers set answer = 'changed' where task_id = $1", [id])).toBe("42501");
      expect(await attempt(c, "delete from public.audit_answers where task_id = $1", [id])).toBe("42501");
    }));

  it("refuses made-up questions, empty answers, old versions, reviewers and other workspaces", () =>
    scenario(async (c) => {
      const id = await ready(c);
      await staff(c, U.analystA);
      expect(await answer(c, id, 1, [{ question: "A question nobody asked?", answer: "x" }])).toBe("22023");
      expect(await answer(c, id, 1, [{ question: Q1, answer: "" }])).toBe("22023");
      expect(await answer(c, id, 2, [{ question: Q1, answer: "x" }])).toBe("40001");
      for (const u of [U.reviewerA, U.ownerB, U.outsider]) {
        await staff(c, u);
        expect(await answer(c, id, 1, [{ question: Q1, answer: "x" }]), u).toBe("42501");
      }
    }));
});

describe("updating recommendations", () => {
  async function answeredAndQueued(c: pg.PoolClient) {
    const id = await ready(c);
    await staff(c, U.analystA);
    expect(await answer(c, id, 1, [{ question: Q1, answer: "Office until 5pm." }])).toBeNull();
    const upd = (await c.query("select public.request_audit_update($1, $2, 'update-key-01', 50) id", [T1, id])).rows[0].id as string;
    return { id, upd };
  }

  it("needs at least one answer, and only one update at a time", () =>
    scenario(async (c) => {
      const id = await ready(c);
      await staff(c, U.analystA);
      expect(await attempt(c, "select public.request_audit_update($1, $2, 'update-key-00', 50)", [T1, id])).toBe("55000");
      await answer(c, id, 1, [{ question: Q1, answer: "Office until 5pm." }]);
      expect(await attempt(c, "select public.request_audit_update($1, $2, 'update-key-01', 50)", [T1, id])).toBeNull();
      expect(await attempt(c, "select public.request_audit_update($1, $2, 'update-key-02', 50)", [T1, id])).toBe("55000");
      await staff(c, U.reviewerA);
      expect(await attempt(c, "select public.request_audit_update($1, $2, 'update-key-03', 50)", [T1, id])).toBe("42501");
    }));

  it("the worker reads the report and answers, then saves the next version and sends it back to review", () =>
    scenario(async (c) => {
      const { id, upd } = await answeredAndQueued(c);
      await worker(c);
      const w = (await c.query("select * from worker.claim_task('w1', 60)")).rows[0];
      expect(w.task_id).toBe(upd);
      expect(w.kind).toBe("w01_followup");
      const input = (await c.query("select worker.audit_followup_input($1, $2, $3) v", [T1, upd, w.fence])).rows[0].v;
      expect(input).toMatchObject({ parent_task: id, base_version: 1, base_outcome: "full", answers: [{ id: "A-01", question: Q1, answer: "Office until 5pm." }] });
      const v = (await c.query("select worker.save_audit_followup($1, $2, $3, 'full', $4) v", [T1, upd, w.fence, { observations: [], answers: input.answers }])).rows[0].v;
      expect(v).toBe(2);
      await c.query("select worker.complete_task($1, $2, $3, 'completed')", [T1, upd, w.fence]);
      await c.query("reset role");
      const r = (await c.query("select author_kind, author_id, source_task, based_on_version from public.audit_reports where task_id = $1 and version = 2", [id])).rows[0];
      expect(r).toEqual({ author_kind: "worker", author_id: null, source_task: upd, based_on_version: 1 });
      expect((await c.query("select status from public.tasks where id = $1", [id])).rows[0].status).toBe("review");
    }));

  it("refuses to overwrite a report that changed after the update was requested", () =>
    scenario(async (c) => {
      const { id, upd } = await answeredAndQueued(c);
      await staff(c, U.ownerA);
      await c.query("select public.revise_audit_report($1, $2, 1, 'full', '{\"observations\": []}', 'manual fix')", [T1, id]);
      await worker(c);
      const w = (await c.query("select * from worker.claim_task('w1', 60)")).rows[0];
      expect(await attempt(c, "select worker.save_audit_followup($1, $2, $3, 'full', '{\"observations\": []}')", [T1, upd, w.fence])).toBe("40001");
    }));

  it("a worker version after 1 must come from an update task", () =>
    scenario(async (c) => {
      const id = await ready(c);
      await c.query("reset role");
      expect(
        await attempt(
          c,
          "insert into public.audit_reports (tenant_id, task_id, version, author_kind, outcome, content, content_hash) values ($1, $2, 2, 'worker', 'full', '{\"observations\": []}', $3)",
          [T1, id, SHA],
        ),
      ).toBe("23514");
    }));
});

describe("independent review after answers", () => {
  it("someone who only entered answers (did not start, edit or ask for an update) still cannot approve", () =>
    scenario(async (c) => {
      const id = await ready(c, U.analystA);
      await staff(c, U.ownerA);
      expect(await answer(c, id, 1, [{ question: Q1, answer: "Office until 5pm." }])).toBeNull();
      expect(await attempt(c, "select public.review_audit_report($1, $2, 1, 'accept', 'ok')", [T1, id])).toBe("42501");
      await staff(c, U.reviewerA);
      expect(await attempt(c, "select public.review_audit_report($1, $2, 1, 'accept', 'ok')", [T1, id])).toBeNull();
    }));

  it("whoever answered or asked for the update cannot approve; a reviewer who did neither can", () =>
    scenario(async (c) => {
      const id = await ready(c, U.analystA);
      await staff(c, U.ownerA); // the owner answers and asks for the update
      expect(await answer(c, id, 1, [{ question: Q1, answer: "Office until 5pm." }])).toBeNull();
      const upd = (await c.query("select public.request_audit_update($1, $2, 'update-key-09', 50) id", [T1, id])).rows[0].id as string;
      await worker(c);
      const w = (await c.query("select * from worker.claim_task('w1', 60)")).rows[0];
      expect(w.task_id).toBe(upd);
      await c.query("select worker.save_audit_followup($1, $2, $3, 'full', '{\"observations\": []}')", [T1, upd, w.fence]);
      await staff(c, U.ownerA);
      expect(await attempt(c, "select public.review_audit_report($1, $2, 2, 'accept', 'ok')", [T1, id])).toBe("42501");
      await staff(c, U.reviewerA);
      expect(await attempt(c, "select public.review_audit_report($1, $2, 2, 'accept', 'ok')", [T1, id])).toBeNull();
    }));
});
