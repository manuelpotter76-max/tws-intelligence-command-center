import pg from "pg";

/**
 * DB security test harness.
 *
 * Seeds synthetic tenants and users as the database superuser, then runs each
 * check as a real Supabase API role (`anon` or `authenticated` with a JWT
 * subject), exactly as PostgREST does. Every check runs in a transaction that
 * is rolled back, so tests can't leak state into each other.
 */

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for db tests");
if (url.includes("upiviyzekrvwkwsdrunj")) {
  throw new Error("Refusing to test against the TampaWebsiteServices.com database");
}

export const pool = new pg.Pool({ connectionString: url, max: 4 });

/** Synthetic fixtures. No real people or businesses. */
export const T1 = "11111111-1111-4111-8111-111111111111"; // TWS internal
export const T2 = "22222222-2222-4222-8222-222222222222"; // a client workspace

export const U = {
  ownerA: "a0000000-0000-4000-8000-00000000000a",
  analystA: "a0000000-0000-4000-8000-00000000000b",
  reviewerA: "a0000000-0000-4000-8000-00000000000c",
  adminA: "a0000000-0000-4000-8000-00000000000d",
  revokedA: "a0000000-0000-4000-8000-00000000000e",
  ownerB: "b0000000-0000-4000-8000-00000000000a",
  analystB: "b0000000-0000-4000-8000-00000000000b",
  outsider: "c0000000-0000-4000-8000-00000000000c",
} as const;

export const P1 = "f1000000-0000-4000-8000-000000000001"; // prospect in T1
export const P2 = "f2000000-0000-4000-8000-000000000002"; // prospect in T2

export async function seed(): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(
      "truncate knowledge.chunks, knowledge.entries, knowledge.documents, knowledge.active_pointer, knowledge.snapshots, public.retrieval_runs, public.knowledge_grants cascade",
    );
    await c.query("insert into knowledge.active_pointer (singleton, snapshot_id) values (true, null)");
    await c.query(
      "truncate public.usage_ledger, public.tasks, public.budget_limits, public.audit_events, public.prospects, public.role_grants, public.memberships, public.tenants, auth.users cascade",
    );
    for (const [name, id] of Object.entries(U)) {
      await c.query("insert into auth.users (id, email) values ($1, $2)", [id, `${name}@example.test`]);
    }
    await c.query(
      "insert into public.tenants (id, name, kind) values ($1, 'TWS internal (synthetic)', 'internal'), ($2, 'Client B (synthetic)', 'client')",
      [T1, T2],
    );
    const members: [string, string, string[]][] = [
      [T1, U.ownerA, ["owner"]],
      [T1, U.analystA, ["analyst"]],
      [T1, U.reviewerA, ["reviewer"]],
      [T1, U.adminA, ["scoped_admin"]],
      [T1, U.revokedA, ["analyst"]],
      [T2, U.ownerB, ["owner"]],
      [T2, U.analystB, ["analyst"]],
    ];
    for (const [tenant, user, roles] of members) {
      await c.query("insert into public.memberships (tenant_id, user_id) values ($1, $2)", [tenant, user]);
      const owner = tenant === T1 ? U.ownerA : U.ownerB;
      for (const role of roles) {
        await c.query(
          "insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, $3, $4)",
          [tenant, user, role, owner],
        );
      }
    }
    await c.query(
      "update public.memberships set status = 'revoked' where tenant_id = $1 and user_id = $2",
      [T1, U.revokedA],
    );
    await c.query(
      "insert into public.prospects (tenant_id, id, business_name, website_url, created_by) values ($1, $2, 'Synthetic Plumbing Co', 'https://plumbing.example.test', $3), ($4, $5, 'Synthetic Roofing LLC', 'https://roofing.example.test', $6)",
      [T1, P1, U.analystA, T2, P2, U.analystB],
    );
    await c.query(
      "insert into public.audit_events (tenant_id, actor_id, action) values ($1, $2, 'seed'), ($3, $4, 'seed')",
      [T1, U.ownerA, T2, U.ownerB],
    );
    // T1 has a budget ($10/month, $3/task); T2 deliberately has none.
    await c.query(
      "insert into public.budget_limits (tenant_id, monthly_cap_cents, per_task_cap_cents, updated_by) values ($1, 1000, 300, $2)",
      [T1, U.ownerA],
    );
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Run `fn` as a Supabase API caller. `userId = null` means anonymous.
 * Always rolled back.
 */
export async function as<T>(
  userId: string | null,
  fn: (c: pg.PoolClient) => Promise<T>,
  opts: { aal?: "aal1" | "aal2" } = {},
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    if (userId) {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: userId, role: "authenticated", aal: opts.aal ?? "aal2" }),
      ]);
    } else {
      await c.query("set local role anon");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "anon" })]);
    }
    return await fn(c);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

/** Resolves to the Postgres error code if the statement fails, else null. */
export async function errorCode(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? "unknown";
  }
}

/**
 * Like errorCode, but for several attempts inside one transaction: each runs
 * in its own savepoint, so one refusal doesn't abort the checks after it.
 */
export async function attempt(c: pg.PoolClient, sql: string, params: unknown[] = []): Promise<string | null> {
  await c.query("savepoint attempt");
  const code = await errorCode(c.query(sql, params));
  await c.query(code ? "rollback to savepoint attempt" : "release savepoint attempt");
  return code;
}

/** Codes that mean "the database refused": privilege/RLS denial or FK block. */
export const DENIED = ["42501", "23503"];
