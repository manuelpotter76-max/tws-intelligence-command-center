import type pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { as, attempt, errorCode, pool, seed, T1, T2, U } from "./helpers";

beforeEach(seed);
afterAll(() => pool.end());

const claims = (sub: string) => JSON.stringify({ sub, role: "authenticated", aal: "aal2" });

/** One transaction where the test can switch between staff, worker and superuser. Rolled back. */
async function scenario(fn: (s: Scenario) => Promise<void>) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await fn(new Scenario(c));
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

class Scenario {
  constructor(readonly c: pg.PoolClient) {}
  async staff(sub: string) {
    await this.c.query("reset role");
    await this.c.query("set local role authenticated");
    await this.c.query("select set_config('request.jwt.claims', $1, true)", [claims(sub)]);
  }
  async worker() {
    await this.c.query("reset role");
    await this.c.query("set local role app_worker");
    await this.c.query("select set_config('request.jwt.claims', '', true)");
  }
  async admin() {
    await this.c.query("reset role");
  }
  async enqueue(key: string, cents = 100, payload: object = { url: "https://plumbing.example.test" }) {
    const r = await this.c.query("select public.enqueue_task($1, 'noop_test', $2, $3, $4) id", [T1, key, payload, cents]);
    return r.rows[0].id as string;
  }
  async claim(worker = "w1", lease = 60) {
    const r = await this.c.query("select * from worker.claim_task($1, $2)", [worker, lease]);
    return r.rows[0] as { task_id: string; fence: string; reserved_cents: number } | undefined;
  }
  async task(id: string) {
    await this.admin();
    return (await this.c.query("select * from public.tasks where id = $1", [id])).rows[0];
  }
  async committed() {
    await this.admin();
    return Number((await this.c.query("select private.month_committed_cents($1) n", [T1])).rows[0].n);
  }
  async expireLease(id: string) {
    await this.admin();
    await this.c.query("update public.tasks set lease_expires_at = now() - interval '1 second' where id = $1", [id]);
  }
}

describe("JOB01 / JOB02 idempotency", () => {
  it("the same key and payload returns the same task, reserving only once", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const a = await s.enqueue("key-000001");
      const b = await s.enqueue("key-000001");
      expect(b).toBe(a);
      await s.admin();
      expect((await s.c.query("select count(*)::int n from public.tasks")).rows[0].n).toBe(1);
      expect(await s.committed()).toBe(100);
    }));

  it("the same key with a different payload is a conflict", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      await s.enqueue("key-000002", 100, { url: "https://a.example.test" });
      expect(
        await attempt(s.c, "select public.enqueue_task($1, 'noop_test', 'key-000002', $2, 100)", [
          T1,
          { url: "https://b.example.test" },
        ]),
      ).toBe("23505");
    }));

  it("reviewers, other tenants and anonymous callers cannot start tasks", async () => {
    const sql = "select public.enqueue_task($1, 'noop_test', 'key-000003', '{}', 100)";
    expect(await as(U.reviewerA, (c) => errorCode(c.query(sql, [T1])))).toBe("42501");
    expect(await as(U.analystB, (c) => errorCode(c.query(sql, [T1])))).toBe("42501");
    expect(await as(null, (c) => errorCode(c.query(sql, [T1])))).toBe("42501");
  });

  it("a workspace with no budget cannot start paid work", async () => {
    expect(
      await as(U.analystB, (c) => errorCode(c.query("select public.enqueue_task($1, 'noop_test', 'key-000004', '{}', 0)", [T2]))),
    ).toBe("P0002");
  });
});

describe("JOB04 / DBSEC-09 budget caps", () => {
  it("refuses a task above the per-task cap", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      expect(await attempt(s.c, "select public.enqueue_task($1, 'noop_test', 'key-000010', '{}', 301)", [T1])).toBe("54000");
    }));

  it("refuses work once the monthly cap would be exceeded", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      await s.enqueue("key-000011", 300);
      await s.enqueue("key-000012", 300);
      await s.enqueue("key-000013", 300);
      expect(await attempt(s.c, "select public.enqueue_task($1, 'noop_test', 'key-000014', '{}', 200)", [T1])).toBe("54000");
      await s.enqueue("key-000015", 100); // exactly at the $10 cap is allowed
      expect(await s.committed()).toBe(1000);
    }));

  it("10 simultaneous requests for $2 each against a $10 cap: exactly 5 succeed", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const c = await pool.connect();
        try {
          await c.query("begin");
          await c.query("set local role authenticated");
          await c.query("select set_config('request.jwt.claims', $1, true)", [claims(U.analystA)]);
          const code = await errorCode(
            c.query("select public.enqueue_task($1, 'noop_test', $2, '{}', 200)", [T1, `race-${String(i).padStart(4, "0")}`]),
          );
          await c.query(code ? "rollback" : "commit");
          return code;
        } finally {
          c.release();
        }
      }),
    );
    expect(results.filter((r) => r === null)).toHaveLength(5);
    expect(results.filter((r) => r === "54000")).toHaveLength(5);
    const n = await pool.query("select private.month_committed_cents($1) n", [T1]);
    expect(Number(n.rows[0].n)).toBe(1000);
  });

  it("only owners with MFA can change the budget, and it is logged", async () => {
    expect(await as(U.analystA, (c) => errorCode(c.query("select public.set_budget($1, 5000, 500)", [T1])))).toBe("42501");
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.set_budget($1, 5000, 500)", [T1])), { aal: "aal1" }),
    ).toBe("42501");
    await as(U.ownerA, async (c) => {
      await c.query("select public.set_budget($1, 5000, 500)", [T1]);
      const n = await c.query("select count(*)::int n from public.audit_events where action = 'budget.set'");
      expect(n.rows[0].n).toBe(1);
    });
  });
});

describe("JOB03 / DBSEC-10 leases and fencing", () => {
  it("staff cannot call worker functions", async () => {
    expect(await as(U.ownerA, (c) => errorCode(c.query("select * from worker.claim_task('x', 60)")))).toBe("42501");
  });

  it("a claim starts the task with fence 1", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000020");
      await s.worker();
      const claim = await s.claim();
      expect(claim?.task_id).toBe(id);
      expect(Number(claim?.fence)).toBe(1);
      const t = await s.task(id);
      expect([t.status, t.attempts, t.lease_owner]).toEqual(["running", 1, "w1"]);
      await s.worker();
      expect(await s.claim("w2")).toBeUndefined(); // nothing else to claim while the lease is live
    }));

  it("after a lease expires, the old worker cannot write; the new one can", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000021", 300);
      await s.worker();
      const first = await s.claim("w1");
      await s.expireLease(id);
      await s.worker();
      const second = await s.claim("w2");
      expect(Number(second?.fence)).toBe(2);
      expect(await attempt(s.c, "select worker.record_usage($1, $2, $3, 10)", [T1, id, first?.fence])).toBe("40001");
      expect(await attempt(s.c, "select worker.complete_task($1, $2, $3, 'completed')", [T1, id, first?.fence])).toBe("40001");
      const left = await s.c.query("select worker.record_usage($1, $2, $3, 10) r", [T1, id, second?.fence]);
      expect(left.rows[0].r).toBe(290);
    }));

  it("a task that keeps losing its lease fails after max attempts and frees its budget", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000022", 200);
      for (let i = 0; i < 2; i++) {
        await s.worker();
        await s.claim();
        await s.expireLease(id);
      }
      await s.worker();
      expect(await s.claim()).toBeUndefined();
      const t = await s.task(id);
      expect(t.status).toBe("failed");
      expect(await s.committed()).toBe(0);
    }));
});

describe("Spending and completion", () => {
  it("usage counts against the reservation; finishing releases the rest", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000030", 300);
      await s.worker();
      const { fence } = (await s.claim())!;
      await s.c.query("select worker.record_usage($1, $2, $3, 45, 'model tokens')", [T1, id, fence]);
      await s.c.query("select worker.complete_task($1, $2, $3, 'review')", [T1, id, fence]);
      const t = await s.task(id);
      expect([t.status, t.spent_cents, t.reserved_cents]).toEqual(["review", 45, 45]);
      expect(await s.committed()).toBe(45);
    }));

  it("overspending blocks the task instead of exceeding its reservation", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000031", 100);
      await s.worker();
      const { fence } = (await s.claim())!;
      await s.c.query("select worker.record_usage($1, $2, $3, 80)", [T1, id, fence]);
      const r = await s.c.query("select worker.record_usage($1, $2, $3, 30) r", [T1, id, fence]);
      expect(r.rows[0].r).toBe(-1);
      const t = await s.task(id);
      expect([t.status, t.spent_cents, t.block_reason]).toEqual(["blocked", 80, "budget reservation exhausted"]);
      expect(await s.committed()).toBe(80);
    }));
});

describe("Cancellation and revocation", () => {
  it("canceling a queued task stops it and returns its money", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000040", 250);
      expect((await s.c.query("select public.cancel_task($1, $2) r", [T1, id])).rows[0].r).toBe("canceled");
      expect(await s.committed()).toBe(0);
      await s.worker();
      expect(await s.claim()).toBeUndefined();
    }));

  it("canceling a running task refuses the worker's next step and ends it as canceled", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000041", 250);
      await s.worker();
      const { fence } = (await s.claim())!;
      await s.staff(U.analystA);
      expect((await s.c.query("select public.cancel_task($1, $2) r", [T1, id])).rows[0].r).toBe("cancel_requested");
      await s.worker();
      expect(await attempt(s.c, "select worker.record_usage($1, $2, $3, 10)", [T1, id, fence])).toBe("57014");
      await s.c.query("select worker.complete_task($1, $2, $3, 'completed')", [T1, id, fence]);
      expect((await s.task(id)).status).toBe("canceled");
      expect(await s.committed()).toBe(0);
    }));

  it("a different analyst cannot cancel someone else's task", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000042");
      await s.admin();
      await s.c.query("insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'analyst', $3)", [
        T1,
        U.reviewerA,
        U.ownerA,
      ]);
      await s.staff(U.reviewerA);
      expect(await attempt(s.c, "select public.cancel_task($1, $2)", [T1, id])).toBe("42501");
    }));

  it("SEC02: if the requester is revoked before work starts, the task is blocked", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      const id = await s.enqueue("key-000043", 200);
      await s.staff(U.ownerA);
      await s.c.query("select public.set_member_status($1, $2, 'revoked')", [T1, U.analystA]);
      await s.worker();
      expect(await s.claim()).toBeUndefined();
      const t = await s.task(id);
      expect([t.status, t.block_reason]).toEqual(["blocked", "requester access revoked"]);
      expect(await s.committed()).toBe(0);
    }));
});

describe("Read access and integrity", () => {
  it("nobody can write tasks or the ledger directly", async () => {
    await as(U.ownerA, async (c) => {
      expect(
        await attempt(c, "insert into public.tasks (tenant_id, kind, idempotency_key, payload_hash, created_by, reserved_cents) values ($1, 'noop_test', 'key-000050', 'x', $2, 0)", [
          T1,
          U.ownerA,
        ]),
      ).toBe("42501");
      expect(await attempt(c, "update public.budget_limits set monthly_cap_cents = 999999")).toBe("42501");
    });
  });

  it("analysts see tasks but not spending; scoped admins see spending but not tasks", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      await s.enqueue("key-000051");
      expect((await s.c.query("select count(*)::int n from public.tasks")).rows[0].n).toBe(1);
      expect((await s.c.query("select count(*)::int n from public.usage_ledger")).rows[0].n).toBe(0);
      await s.staff(U.adminA);
      expect((await s.c.query("select count(*)::int n from public.tasks")).rows[0].n).toBe(0);
      expect((await s.c.query("select count(*)::int n from public.usage_ledger")).rows[0].n).toBe(1);
    }));

  it("the ledger can't be edited, even by the database superuser", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      await s.enqueue("key-000052");
      await s.admin();
      expect(await attempt(s.c, "update public.usage_ledger set cents = 0")).toBe("42501");
      expect(await attempt(s.c, "delete from public.usage_ledger")).toBe("42501");
    }));

  it("other tenants never see this tenant's tasks", () =>
    scenario(async (s) => {
      await s.staff(U.analystA);
      await s.enqueue("key-000053");
      await s.staff(U.ownerB);
      expect((await s.c.query("select count(*)::int n from public.tasks")).rows[0].n).toBe(0);
    }));
});
