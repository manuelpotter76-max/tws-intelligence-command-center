import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, attempt, errorCode, pool, seed, T1, T2, U } from "./helpers";

beforeAll(seed);
afterAll(() => pool.end());

type Q = { query: (q: string, v?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
const n = async (c: Q, sql: string, v?: unknown[]) => Number((await c.query(sql, v)).rows[0]?.n);

describe("MFA gates privileged roles in the database (M0.5 s4)", () => {
  it("an owner without MFA (aal1) has no owner powers", async () => {
    await as(
      U.ownerA,
      async (c) => {
        expect(await n(c, "select count(*) n from public.memberships")).toBe(1); // only their own row
        expect(await attempt(c, "select public.invite_member($1, 'outsider@example.test', 'analyst')", [T1])).toBe("42501");
        expect(await attempt(c, "select public.set_member_status($1, $2, 'revoked')", [T1, U.analystA])).toBe("42501");
      },
      { aal: "aal1" },
    );
  });

  it("a scoped admin without MFA cannot read the audit log", async () => {
    expect(await as(U.adminA, (c) => n(c, "select count(*) n from public.audit_events"), { aal: "aal1" })).toBe(0);
  });

  it("an analyst keeps normal access without MFA (non-privileged role)", async () => {
    expect(await as(U.analystA, (c) => n(c, "select count(*) n from public.prospects"), { aal: "aal1" })).toBe(1);
  });

  it("the same owner with MFA (aal2) sees the whole tenant", async () => {
    expect(await as(U.ownerA, (c) => n(c, "select count(*) n from public.memberships"))).toBe(5);
  });
});

describe("invite_member", () => {
  it("adds an existing account with a role and writes the audit log", async () => {
    await as(U.ownerA, async (c) => {
      const id = (await c.query("select public.invite_member($1, 'OUTSIDER@example.test', 'analyst') id", [T1])).rows[0]
        ?.id;
      expect(id).toBe(U.outsider);
      expect(await n(c, "select count(*) n from public.memberships where user_id = $1 and status = 'active'", [U.outsider])).toBe(1);
      expect(
        await n(c, "select count(*) n from public.audit_events where action = 'member.invite' and target = $1", [U.outsider]),
      ).toBe(1);
    });
  });

  it("the invited person can then see the tenant", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.invite_member($1, 'outsider@example.test', 'analyst')", [T1]);
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U.outsider, aal: "aal1" })]);
      expect(await n(c, "select count(*) n from public.prospects")).toBe(1);
    });
  });

  it("re-inviting a revoked member restores them and bumps their permission version", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.invite_member($1, 'revokedA@example.test', 'analyst')", [T1]);
      const r = (
        await c.query("select status, permission_version from public.memberships where user_id = $1", [U.revokedA])
      ).rows[0];
      expect(r).toEqual({ status: "active", permission_version: 3 });
    });
  });

  it("rejects unknown emails with a clear error", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.invite_member($1, 'nobody@example.test', 'analyst')", [T1]))),
    ).toBe("P0002");
  });

  it("rejects unknown roles", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.invite_member($1, 'outsider@example.test', 'god')", [T1]))),
    ).toBe("22023");
  });

  it("an owner cannot invite themselves (no self-escalation)", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.invite_member($1, 'ownerA@example.test', 'reviewer')", [T1]))),
    ).toBe("42501");
  });

  it("non-owners and other tenants' owners cannot invite", async () => {
    expect(
      await as(U.analystA, (c) => errorCode(c.query("select public.invite_member($1, 'outsider@example.test', 'analyst')", [T1]))),
    ).toBe("42501");
    expect(
      await as(U.ownerB, (c) => errorCode(c.query("select public.invite_member($1, 'outsider@example.test', 'owner')", [T1]))),
    ).toBe("42501");
  });

  it("anonymous callers cannot execute it at all", async () => {
    expect(
      await as(null, (c) => errorCode(c.query("select public.invite_member($1, 'outsider@example.test', 'owner')", [T1]))),
    ).toBe("42501");
  });
});

describe("set_member_status", () => {
  it("revoke writes the audit log and blocks the person immediately", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.set_member_status($1, $2, 'revoked')", [T1, U.reviewerA]);
      expect(
        await n(c, "select count(*) n from public.audit_events where action = 'member.revoke' and target = $1", [U.reviewerA]),
      ).toBe(1);
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U.reviewerA, aal: "aal2" })]);
      expect(await n(c, "select count(*) n from public.prospects")).toBe(0);
    });
  });

  it("restoring a revoked member is logged as a restore", async () => {
    await as(U.ownerA, async (c) => {
      await c.query("select public.set_member_status($1, $2, 'active')", [T1, U.revokedA]);
      expect(await n(c, "select count(*) n from public.audit_events where action = 'member.restore'")).toBe(1);
    });
  });

  it("changing to the current status is rejected (no silent no-op)", async () => {
    expect(
      await as(U.ownerA, (c) => errorCode(c.query("select public.set_member_status($1, $2, 'active')", [T1, U.analystA]))),
    ).toBe("P0002");
  });
});

describe("tenant_members", () => {
  it("owners see every member with email and roles", async () => {
    const rows = await as(U.ownerA, async (c) => (await c.query("select * from public.tenant_members($1)", [T1])).rows);
    expect(rows).toHaveLength(5);
    expect(rows.find((r) => r.user_id === U.analystA)).toMatchObject({ email: "analystA@example.test", roles: ["analyst"] });
  });

  it("non-owners see only themselves", async () => {
    const rows = await as(U.analystA, async (c) => (await c.query("select * from public.tenant_members($1)", [T1])).rows);
    expect(rows.map((r) => r.user_id)).toEqual([U.analystA]);
  });

  it("never returns another tenant's members", async () => {
    expect(await as(U.ownerA, async (c) => (await c.query("select * from public.tenant_members($1)", [T2])).rowCount)).toBe(0);
  });

  it("a revoked member sees nothing, not even themselves", async () => {
    expect(await as(U.revokedA, async (c) => (await c.query("select * from public.tenant_members($1)", [T1])).rowCount)).toBe(0);
  });
});
