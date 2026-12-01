import type pg from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { attempt, seed, T1, T2, U } from "./helpers";
import { actAs, tx } from "./knowledge-helpers";

// M3 synthetic import (DATA02) and calculation runs (DBSEC-15 lineage). Synthetic data only.

const SHA = "e".repeat(64);
type Row = { event_id: string; metric: string; cohort: string; occurred_on: string; value: string; is_test?: string };

const good = (over: Partial<Row> = {}, i = 1): Row => ({
  event_id: `ev-${i}`,
  metric: "leads",
  cohort: "2026-11-web",
  occurred_on: "2026-11-15",
  value: "1",
  ...over,
});

async function importBatch(c: pg.PoolClient, rows: Row[], tenant = T1, cohort = "2026-11-web") {
  const { rows: r } = await c.query(
    "select public.import_synthetic_batch($1, 'Synthetic November web leads', $2, '2026-11-01', '2026-11-30', $3, $4) as r",
    [tenant, cohort, SHA, JSON.stringify(rows)],
  );
  return r[0].r as { batch_id: string; status: string; problems: { line: number; problem: string }[]; test_events_excluded: number };
}

beforeEach(async () => {
  await seed();
});

describe("synthetic import (DATA02)", () => {
  it("accepts a clean batch, excludes test events, and stores totals with lineage", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      const r = await importBatch(c, [
        good({ metric: "media_spend", value: "5000.50" }, 1),
        good({ metric: "leads", value: "40" }, 2),
        good({ metric: "leads", value: "10" }, 3),
        good({ metric: "sales", value: "3" }, 4),
        good({ metric: "leads", value: "999", is_test: "true" }, 5),
      ]);
      expect(r.status).toBe("accepted");
      expect(r.problems).toEqual([]);
      expect(r.test_events_excluded).toBe(1);
      const totals = await c.query("select metric, total::text, event_count from public.metric_results where batch_id = $1 order by metric", [
        r.batch_id,
      ]);
      expect(totals.rows).toEqual([
        { metric: "leads", total: "50", event_count: 2 },
        { metric: "media_spend", total: "5000.50", event_count: 1 },
        { metric: "sales", total: "3", event_count: 1 },
      ]);
      const events = await c.query("select event_id from public.metric_events where batch_id = $1 order by event_id", [r.batch_id]);
      expect(events.rows.map((e) => e.event_id)).toEqual(["ev-1", "ev-2", "ev-3", "ev-4"]);
      const b = await c.query("select status, rows_received, rows_accepted, test_excluded, synthetic from public.import_batches where id = $1", [
        r.batch_id,
      ]);
      expect(b.rows[0]).toEqual({ status: "accepted", rows_received: 5, rows_accepted: 4, test_excluded: 1, synthetic: true });
    });
  });

  it("rejects the whole batch and reports every problem with its line", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      const r = await importBatch(c, [
        good({}, 1),
        good({ cohort: "2026-10-web" }, 2), // mismatched cohort
        good({ metric: "impressions" }, 3), // unknown metric
        good({ occurred_on: "2026-12-02" }, 4), // outside period
        good({ occurred_on: "2026-02-30" }, 5), // impossible date
        good({ value: "2.5" }, 6), // fractional count
        good({ value: "-5" }, 7), // negative
        good({ value: "1e3" }, 8), // exponent
        { ...good({}, 9), event_id: "ev-1" }, // duplicate inside the batch
      ]);
      expect(r.status).toBe("rejected");
      const byLine = (n: number) => r.problems.filter((p) => p.line === n).map((p) => p.problem);
      expect(byLine(2)[0]).toContain("does not match batch cohort");
      expect(byLine(3)[0]).toContain("unknown metric impressions");
      expect(byLine(4)).toContain("date outside the batch period");
      expect(byLine(5)).toContain("invalid date");
      expect(byLine(6)).toContain("count must be a whole number");
      expect(byLine(7)).toContain("value must be a plain decimal, zero or more");
      expect(byLine(8)).toContain("value must be a plain decimal, zero or more");
      expect(byLine(1)[0]).toContain("duplicate event_id");
      expect(byLine(9)[0]).toContain("duplicate event_id");
      const stored = await c.query("select count(*)::int as n from public.metric_events where batch_id = $1", [r.batch_id]);
      expect(stored.rows[0].n).toBe(0);
      const results = await c.query("select count(*)::int as n from public.metric_results where batch_id = $1", [r.batch_id]);
      expect(results.rows[0].n).toBe(0);
    });
  });

  it("an event already imported in this workspace blocks the new batch (reconcile by hand)", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      expect((await importBatch(c, [good({}, 1), good({}, 2)])).status).toBe("accepted");
      const again = await importBatch(c, [good({}, 2), good({}, 3)]);
      expect(again.status).toBe("rejected");
      expect(again.problems).toEqual([{ line: 1, problem: "event_id already imported in this workspace: ev-2" }]);
      // The same event ID in another workspace is a different event.
      await actAs(c, U.analystB);
      expect((await importBatch(c, [good({}, 2)], T2)).status).toBe("accepted");
    });
  });

  it("a batch of only test events is rejected", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      const r = await importBatch(c, [good({ is_test: "true" }, 1)]);
      expect(r.status).toBe("rejected");
      expect(r.problems).toEqual([{ line: 0, problem: "no non-test rows" }]);
    });
  });

  it("only owners and analysts of the workspace can import; every import is audited", async () => {
    await tx(async (c) => {
      for (const [user, tenant] of [
        [U.reviewerA, T1],
        [U.analystB, T1],
        [U.revokedA, T1],
      ] as const) {
        await actAs(c, user);
        expect(
          await attempt(c, "select public.import_synthetic_batch($1, 'x label', 'c', '2026-11-01', '2026-11-30', $2, '[]'::jsonb)", [tenant, SHA]),
        ).toBe("42501");
      }
      await actAs(c, null);
      expect(
        await attempt(c, "select public.import_synthetic_batch($1, 'x label', 'c', '2026-11-01', '2026-11-30', $2, '[]'::jsonb)", [T1, SHA]),
      ).toBe("42501");
      await actAs(c, U.ownerA);
      const r = await importBatch(c, [good({}, 1)]);
      await c.query("reset role");
      const a = await c.query("select action from public.audit_events where target = $1", [r.batch_id]);
      expect(a.rows.map((x) => x.action)).toEqual(["import.accepted"]);
    });
  });

  it("other workspaces cannot see a batch; reviewers can", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      await importBatch(c, [good({}, 1)]);
      await actAs(c, U.reviewerA);
      expect((await c.query("select id from public.import_batches")).rowCount).toBe(1);
      expect((await c.query("select * from public.metric_events")).rowCount).toBe(1);
      await actAs(c, U.analystB);
      expect((await c.query("select id from public.import_batches")).rowCount).toBe(0);
      expect((await c.query("select * from public.metric_events")).rowCount).toBe(0);
      expect((await c.query("select * from public.metric_results")).rowCount).toBe(0);
    });
  });

  it("batches, events and totals are append-only, even for the database owner", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      const r = await importBatch(c, [good({}, 1)]);
      expect(await attempt(c, "update public.metric_events set value = 5")).toBe("42501");
      await c.query("reset role");
      expect(await attempt(c, "update public.metric_events set value = 5 where batch_id = $1", [r.batch_id])).toBe("42501");
      expect(await attempt(c, "delete from public.metric_results where batch_id = $1", [r.batch_id])).toBe("42501");
      expect(await attempt(c, "update public.import_batches set status = 'rejected' where id = $1", [r.batch_id])).toBe("42501");
    });
  });
});

describe("calculation runs (lineage)", () => {
  const run = (c: pg.PoolClient, tenant: string, batch: string | null) =>
    c.query(
      "select public.record_calculation_run($1, '7C/funnel-costs', 'calc-1.0', 'success', $2, $3, '[]', '[]', $4, $5) as id",
      [tenant, JSON.stringify({ spend: "5000", leads: "50" }), JSON.stringify({ cpl: { value: "100.00" } }), batch, JSON.stringify(batch ? { spend: "media_spend", leads: "leads" } : {})],
    );

  it("owners and analysts record runs linked to an accepted batch; reviewers read them", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystA);
      const b = await importBatch(c, [good({ metric: "media_spend", value: "5000" }, 1), good({ metric: "leads", value: "50" }, 2)]);
      const { rows } = await run(c, T1, b.batch_id);
      await actAs(c, U.reviewerA);
      const r = await c.query("select tool, batch_id, lineage, created_by from public.calculation_runs where id = $1", [rows[0].id]);
      expect(r.rows[0]).toMatchObject({ tool: "7C/funnel-costs", batch_id: b.batch_id, lineage: { spend: "media_spend", leads: "leads" }, created_by: U.analystA });
      expect(await attempt(c, "select public.record_calculation_run($1, 'x', 'calc-1.0', 'success', '{}', '{}', '[]', '[]', null, '{}')", [T1])).toBe("42501");
    });
  });

  it("a run cannot cite another workspace's batch or a rejected batch", async () => {
    await tx(async (c) => {
      await actAs(c, U.analystB);
      const other = await importBatch(c, [good({}, 1)], T2);
      await actAs(c, U.analystA);
      const rejected = await importBatch(c, [good({ metric: "nope" }, 1)]);
      for (const batch of [other.batch_id, rejected.batch_id]) {
        expect(
          await attempt(
            c,
            "select public.record_calculation_run($1, '7C/funnel-costs', 'calc-1.0', 'success', '{}', '{}', '[]', '[]', $2, '{}')",
            [T1, batch],
          ),
        ).toBe("P0002");
      }
    });
  });

  it("runs are append-only and invisible to other workspaces", async () => {
    await tx(async (c) => {
      await actAs(c, U.ownerA);
      const { rows } = await run(c, T1, null);
      await c.query("reset role");
      expect(await attempt(c, "update public.calculation_runs set outputs = '{}' where id = $1", [rows[0].id])).toBe("42501");
      await actAs(c, U.ownerB);
      expect((await c.query("select * from public.calculation_runs")).rowCount).toBe(0);
    });
  });
});
