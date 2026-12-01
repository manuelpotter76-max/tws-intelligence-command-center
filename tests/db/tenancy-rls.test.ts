import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, attempt, DENIED, errorCode, P1, P2, pool, seed, T1, T2, U } from "./helpers";

beforeAll(seed);
afterAll(() => pool.end());

const count = async (c: { query: (q: string, v?: unknown[]) => Promise<{ rows: { n: string }[] }> }, sql: string, v?: unknown[]) =>
  Number((await c.query(sql, v)).rows[0]?.n);

describe("DBSEC-02 anonymous callers get nothing", () => {
  it.each(["tenants", "memberships", "role_grants", "prospects", "audit_events"])(
    "anon cannot read %s",
    async (table) => {
      expect(await as(null, (c) => errorCode(c.query(`select * from public.${table}`)))).toBe("42501");
    },
  );

  it("anon cannot insert a prospect", async () => {
    const code = await as(null, (c) =>
      errorCode(
        c.query("insert into public.prospects (tenant_id, business_name, created_by) values ($1, 'x', $2)", [
          T1,
          U.analystA,
        ]),
      ),
    );
    expect(code).toBe("42501");
  });

  it("anon cannot call the authorization helpers", async () => {
    expect(await as(null, (c) => errorCode(c.query("select private.is_active_member($1)", [T1])))).toBe("42501");
  });
});

describe("SEC01 / DBSEC-03 cross-tenant isolation", () => {
  it("tenant A analyst sees only tenant A", async () => {
    await as(U.analystA, async (c) => {
      expect((await c.query("select id from public.tenants")).rows.map((r) => r.id)).toEqual([T1]);
      expect((await c.query("select id from public.prospects")).rows.map((r) => r.id)).toEqual([P1]);
    });
  });

  it("reading tenant B by id returns nothing (no leak, no error)", async () => {
    await as(U.analystA, async (c) => {
      expect(await count(c, "select count(*) n from public.prospects where tenant_id = $1", [T2])).toBe(0);
      expect(await count(c, "select count(*) n from public.prospects where id = $1", [P2])).toBe(0);
      expect(await count(c, "select count(*) n from public.memberships where tenant_id = $1", [T2])).toBe(0);
    });
  });

  it("a join across tenants returns nothing from tenant B", async () => {
    const n = await as(U.analystA, (c) =>
      count(
        c,
        "select count(*) n from public.prospects p join public.memberships m on m.user_id = p.created_by where p.tenant_id = $1",
        [T2],
      ),
    );
    expect(n).toBe(0);
  });

  it("cannot insert a prospect into tenant B", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(
        c.query("insert into public.prospects (tenant_id, business_name, created_by) values ($1, 'Injected', $2)", [
          T2,
          U.analystA,
        ]),
      ),
    );
    expect(DENIED).toContain(code);
  });

  it("cannot update a tenant B prospect (0 rows touched)", async () => {
    const res = await as(U.analystA, (c) =>
      c.query("update public.prospects set business_name = 'hacked' where id = $1", [P2]),
    );
    expect(res.rowCount).toBe(0);
  });

  it("cannot move an own prospect into tenant B", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(c.query("update public.prospects set tenant_id = $1 where id = $2", [T2, P1])),
    );
    expect(DENIED).toContain(code);
  });

  it("cannot attribute a prospect to someone outside the tenant", async () => {
    const code = await as(U.ownerA, (c) =>
      errorCode(
        c.query("insert into public.prospects (tenant_id, business_name, created_by) values ($1, 'x', $2)", [
          T1,
          U.analystB,
        ]),
      ),
    );
    expect(DENIED).toContain(code);
  });

  it("cannot write an audit event into tenant B", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(
        c.query("insert into public.audit_events (tenant_id, actor_id, action) values ($1, $2, 'x')", [
          T2,
          U.analystA,
        ]),
      ),
    );
    expect(DENIED).toContain(code);
  });

  it("an authenticated user with no membership sees nothing", async () => {
    await as(U.outsider, async (c) => {
      for (const t of ["tenants", "memberships", "role_grants", "prospects", "audit_events"]) {
        expect(await count(c, `select count(*) n from public.${t}`)).toBe(0);
      }
    });
  });
});

describe("SEC02 / DBSEC-06 revoked membership is blocked immediately", () => {
  it("revoked user sees no tenant data", async () => {
    await as(U.revokedA, async (c) => {
      expect(await count(c, "select count(*) n from public.tenants")).toBe(0);
      expect(await count(c, "select count(*) n from public.prospects")).toBe(0);
    });
  });

  it("revoked user cannot write", async () => {
    const code = await as(U.revokedA, (c) =>
      errorCode(
        c.query("insert into public.prospects (tenant_id, business_name, created_by) values ($1, 'x', $2)", [
          T1,
          U.revokedA,
        ]),
      ),
    );
    expect(DENIED).toContain(code);
  });

  it("revoking an analyst cuts access within the same transaction", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.set_member_status($1, $2, 'revoked')", [T1, U.analystA]);
      const m = await c.query(
        "select permission_version, revoked_at from public.memberships where tenant_id = $1 and user_id = $2",
        [T1, U.analystA],
      );
      expect(m.rows[0].permission_version).toBe(2);
      expect(m.rows[0].revoked_at).not.toBeNull();
      // Switch identity inside the same transaction: the revocation is already in force.
      await c.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: U.analystA, aal: "aal2" }),
      ]);
      expect(await count(c, "select count(*) n from public.prospects")).toBe(0);
    });
  });
});

describe("DBSEC-07/08 roles and no self-escalation", () => {
  it("nobody can grant themselves a role, not even an owner", async () => {
    const code = await as(U.ownerA, (c) =>
      errorCode(
        c.query("insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'reviewer', $2)", [
          T1,
          U.ownerA,
        ]),
      ),
    );
    expect(code).toBe("42501");
  });

  it("an analyst cannot grant roles to anyone", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(
        c.query("insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'owner', $3)", [
          T1,
          U.reviewerA,
          U.analystA,
        ]),
      ),
    );
    expect(code).toBe("42501");
  });

  it("an owner cannot revoke or alter their own membership", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.set_member_status($1, $2, 'revoked')", [T1, U.ownerA]))),
    ).toBe("42501");
  });

  it("an owner cannot manage another tenant's members", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.set_member_status($1, $2, 'revoked')", [T2, U.analystB]))),
    ).toBe("42501");
  });

  it("direct writes to memberships and role grants are closed to everyone", async () => {
    await as(U.ownerA, async (c) => {
      expect(await attempt(c, "update public.memberships set status = 'revoked' where user_id = $1", [U.analystA])).toBe(
        "42501",
      );
      expect(
        await attempt(c, "insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'reviewer', $3)", [
          T1,
          U.analystA,
          U.ownerA,
        ]),
      ).toBe("42501");
    });
  });

  it("an owner can grant a role to another member of their tenant", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.invite_member($1, 'analystA@example.test', 'reviewer')", [T1]);
      expect(await count(c, "select count(*) n from public.role_grants where user_id = $1", [U.analystA])).toBe(2);
    });
  });

  it("a reviewer can read but not create prospects", async () => {
    await as(U.reviewerA, async (c) => {
      expect(await count(c, "select count(*) n from public.prospects")).toBe(1);
      const code = await errorCode(
        c.query("insert into public.prospects (tenant_id, business_name, created_by) values ($1, 'x', $2)", [
          T1,
          U.reviewerA,
        ]),
      );
      expect(code).toBe("42501");
    });
  });

  it("a scoped admin sees audit metadata but not prospects", async () => {
    await as(U.adminA, async (c) => {
      expect(await count(c, "select count(*) n from public.audit_events")).toBe(1);
      expect(await count(c, "select count(*) n from public.prospects")).toBe(0);
    });
  });

  it("an analyst cannot read the audit log", async () => {
    expect(await as(U.analystA, (c) => count(c, "select count(*) n from public.audit_events"))).toBe(0);
  });
});

describe("Audit log is append-only", () => {
  it("members can append events as themselves", async () => {
    await as(U.analystA, (c) =>
      c.query("insert into public.audit_events (tenant_id, actor_id, action) values ($1, $2, 'viewed')", [T1, U.analystA]),
    );
  });

  it("nobody can append events as someone else", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(
        c.query("insert into public.audit_events (tenant_id, actor_id, action) values ($1, $2, 'forged')", [T1, U.ownerA]),
      ),
    );
    expect(code).toBe("42501");
  });

  it("even the database superuser cannot edit or delete audit rows", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      expect(await errorCode(c.query("update public.audit_events set action = 'x'"))).toBe("42501");
      await c.query("rollback");
      await c.query("begin");
      expect(await errorCode(c.query("delete from public.audit_events"))).toBe("42501");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});

describe("Data integrity", () => {
  it("rejects non-http website URLs", async () => {
    const code = await as(U.analystA, (c) =>
      errorCode(
        c.query(
          "insert into public.prospects (tenant_id, business_name, website_url, created_by) values ($1, 'x', 'javascript:alert(1)', $2)",
          [T1, U.analystA],
        ),
      ),
    );
    expect(code).toBe("23514");
  });
});
