/**
 * M4-6: the worker's database calls. Every call goes through a worker.*
 * function as the audit_worker login; there is no direct table access.
 */
import type pg from "pg";
import type { FetchResult } from "../audit/fetch";
import { WorkerStop, type Claim, type WorkerDb } from "./audit";

type Queryable = Pick<pg.Client, "query">;

/** Map the database's refusals to a clean stop. */
function stopOn(e: unknown): never {
  const code = (e as { code?: unknown })?.code;
  if (code === "57014") throw new WorkerStop("canceled");
  if (code === "40001") throw new WorkerStop("stale");
  throw e;
}

export async function claimTask(db: Queryable, workerId: string, leaseSeconds: number): Promise<Claim | null> {
  const r = await db.query("select * from worker.claim_task($1, $2)", [workerId.slice(0, 100), leaseSeconds]);
  const row = r.rows[0];
  if (!row) return null;
  return {
    tenantId: row.tenant_id,
    taskId: row.task_id,
    fence: String(row.fence),
    kind: row.kind,
    payload: row.payload ?? {},
    reservedCents: Number(row.reserved_cents),
  };
}

export function pgWorkerDb(db: Queryable): WorkerDb {
  const base = (c: Claim) => [c.tenantId, c.taskId, c.fence];
  return {
    async savePage(c, p: FetchResult & { extractVersion: string | null }) {
      const page = {
        requested_url: p.requestedUrl,
        final_url: p.finalUrl,
        outcome: p.outcome,
        http_status: p.httpStatus,
        content_type: p.contentType,
        bytes: p.bytes,
        truncated: p.truncated,
        sha256: p.sha256,
        extract_version: p.extractVersion,
        reason: p.reason,
        hops: p.hops,
        fetched_at: p.fetchedAt,
      };
      const r = await db.query("select worker.save_audit_page($1, $2, $3, $4) id", [...base(c), page]).catch(stopOn);
      return r.rows[0]?.id !== null;
    },
    async methods(c) {
      const r = await db.query("select * from worker.audit_methods($1, $2, $3)", base(c)).catch(stopOn);
      return {
        refs: r.rows.map((x) => ({ entryId: x.entry_id, status: x.namespace, excerpt: x.excerpt })),
        snapshotId: r.rows[0]?.snapshot_id ?? null,
      };
    },
    async recordUsage(c, cents, note) {
      const r = await db.query("select worker.record_usage($1, $2, $3, $4, $5) left", [...base(c), cents, note.slice(0, 200)]).catch(stopOn);
      return Number(r.rows[0].left);
    },
    async saveDraft(c, outcome, content, snapshotId) {
      const r = await db.query("select worker.save_audit_draft($1, $2, $3, $4, $5, $6) v", [...base(c), outcome, content, snapshotId]).catch(stopOn);
      return r.rows[0]?.v !== null;
    },
    async followupInput(c) {
      const r = await db.query("select worker.audit_followup_input($1, $2, $3) v", base(c)).catch(stopOn);
      const v = r.rows[0]?.v;
      if (!v) return null;
      return {
        parentTask: v.parent_task,
        baseVersion: Number(v.base_version),
        baseOutcome: v.base_outcome,
        content: v.content,
        answers: (v.answers ?? []).map((a: { id: string; question: string; answer: string }) => ({ id: a.id, question: a.question, answer: a.answer })),
      };
    },
    async saveFollowup(c, outcome, content, snapshotId) {
      const r = await db.query("select worker.save_audit_followup($1, $2, $3, $4, $5, $6) v", [...base(c), outcome, content, snapshotId]).catch(stopOn);
      return r.rows[0]?.v !== null;
    },
    async complete(c, status, reason) {
      await db.query("select worker.complete_task($1, $2, $3, $4, $5)", [...base(c), status, reason ?? null]).catch(stopOn);
    },
  };
}
