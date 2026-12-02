import type pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { attempt, pool, seed, T1, U } from "./helpers";
import { actAs, stage, tx } from "./knowledge-helpers";

// M4-6: the worker's own login (audit_worker) and the library methods it may use. Synthetic data only.

beforeEach(seed);
afterAll(() => pool.end());

const URL1 = "https://www.bayshore-synthetic.example.com/";

async function asWorkerLogin(c: pg.PoolClient) {
  await c.query("reset role");
  await c.query("set local role audit_worker");
  await c.query("select set_config('request.jwt.claims', '', true)");
}

/** Start an audit as the analyst and claim it as the worker login. */
async function claimed(c: pg.PoolClient) {
  await actAs(c, U.analystA);
  const id = (await c.query("select public.start_audit($1, $2, 'worker-login-01', 100) id", [T1, URL1])).rows[0].id as string;
  await asWorkerLogin(c);
  const w = (await c.query("select * from worker.claim_task('w1', 60)")).rows[0];
  expect(w.task_id).toBe(id);
  return { id, fence: w.fence as string };
}

describe("audit_worker login", () => {
  it("exists, can sign in only once a password is set, and is not powerful", () =>
    tx(async (c) => {
      const r = await c.query("select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolconnlimit from pg_roles where rolname = 'audit_worker'");
      expect(r.rows[0]).toEqual({ rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false, rolconnlimit: 5 });
      const memberOf = await c.query("select b.rolname from pg_auth_members m join pg_roles a on a.oid = m.member join pg_roles b on b.oid = m.roleid where a.rolname = 'audit_worker'");
      expect(memberOf.rows.map((x) => x.rolname)).toEqual(["app_worker"]);
    }));

  it("can only use worker functions: no tables, no staff functions, no library tables", () =>
    tx(async (c) => {
      await asWorkerLogin(c);
      for (const sql of [
        "select * from public.tasks",
        "select * from public.audit_reports",
        "select * from public.memberships",
        "insert into public.audit_events (tenant_id, actor_id, action) values ('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-00000000000a', 'x')",
        "select * from knowledge.entries",
        "select public.start_audit('11111111-1111-4111-8111-111111111111', 'https://a.example.com/', 'k-00000001', 1)",
        "select public.review_audit_report('11111111-1111-4111-8111-111111111111', gen_random_uuid(), 1, 'accept')",
        "select private.has_role('11111111-1111-4111-8111-111111111111', array['owner'])",
      ]) {
        expect(await attempt(c, sql), sql).toBe("42501");
      }
      expect((await c.query("select * from worker.claim_task('w1', 60)")).rows).toEqual([]);
    }));
});

describe("library methods for drafting", () => {
  it("without an audit_drafting grant, nothing is returned and the refusal is recorded", () =>
    tx(async (c) => {
      const s = await stage(c);
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, s.id]);
      // A grant for a different purpose does not count.
      await c.query("select public.grant_knowledge($1, $1, 'analyst', 'w01_review', array['provisional_framework'], null)", [T1]);
      const t = await claimed(c);
      expect((await c.query("select * from worker.audit_methods($1, $2, $3)", [T1, t.id, t.fence])).rows).toEqual([]);
      await c.query("reset role");
      const run = await c.query("select status, actor_id, purpose from public.retrieval_runs order by id desc limit 1");
      expect(run.rows[0]).toEqual({ status: "unauthorized", actor_id: U.analystA, purpose: "audit_drafting" });
    }));

  it("with a grant, returns only the fixed framework methods from the active snapshot, and records the run", () =>
    tx(async (c) => {
      const s = await stage(c);
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, s.id]);
      await c.query("select public.grant_knowledge($1, $1, 'analyst', 'audit_drafting', array['provisional_framework', 'provisional_doctrine'], null)", [T1]);
      const t = await claimed(c);
      const rows = (await c.query("select entry_id, namespace, snapshot_id from worker.audit_methods($1, $2, $3)", [T1, t.id, t.fence])).rows;
      expect(rows).toEqual([{ entry_id: "TWS-DT-074", namespace: "provisional_framework", snapshot_id: s.id }]); // doctrine TWS-001 is not in the fixed list
      await c.query("reset role");
      const run = await c.query("select status, returned, cardinality(missing_ids) missing from public.retrieval_runs order by id desc limit 1");
      expect(run.rows[0]).toEqual({ status: "partial", returned: ["TWS-DT-074"], missing: 7 });
    }));

  it("needs the current lease like every worker function", () =>
    tx(async (c) => {
      const t = await claimed(c);
      expect(await attempt(c, "select * from worker.audit_methods($1, $2, $3)", [T1, t.id, Number(t.fence) + 1])).toBe("40001");
    }));
});
