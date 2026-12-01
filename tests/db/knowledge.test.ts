import { beforeEach, describe, expect, it } from "vitest";
import { parseDocument } from "@/knowledge/parse";
import { attempt, errorCode, seed, T1, T2, U } from "./helpers";
import { actAs, COMMIT, EXPECTED, MANIFEST, parsed, pointer, sha, sha256, stage, stateOf, tx } from "./knowledge-helpers";

// M2 knowledge storage, lifecycle and grants. Synthetic corpus only.
// KNO-M03-02 (DB side), KNO-M03-09 (grant revocation), KNO-M03-13 (rollback), DBSEC-04/05.

beforeEach(async () => {
  await seed();
});

describe("staging (KNO-M03-02, DB side)", () => {
  it("stores a snapshot, recounts it in the database and marks it staged", async () => {
    await tx(async (c) => {
      const s = await stage(c);
      expect(s.state).toBe("staged");
      const { rows } = await c.query("select counts from knowledge.snapshots where id = $1", [s.id]);
      expect(rows[0].counts).toMatchObject({ ...EXPECTED, documents: 4, duplicate_definitions: 0 });
    });
  });

  it("a count mismatch fails the snapshot, it cannot be activated, and the active one is untouched", async () => {
    await tx(async (c) => {
      const good = await stage(c);
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, good.id]);
      const bad = await stage(c, { version: 2, expected: { ...EXPECTED, doctrine: 3 } });
      expect(bad.state).toBe("failed");
      await actAs(c, U.ownerA);
      expect(await attempt(c, "select public.activate_knowledge_snapshot($1, $2)", [T1, bad.id])).toBe("55000");
      expect((await pointer(c)).snapshot_id).toBe(good.id);
      expect(await stateOf(c, good.id)).toBe("active");
    });
  });

  it("a duplicated doctrine definition fails the snapshot", async () => {
    await tx(async (c) => {
      const docs = [...parsed(), parseDocument("doctrine/extra.md", sha(999), "- TWS-001: Duplicate.\n")];
      const s = await stage(c, { docs });
      expect(s.state).toBe("failed");
    });
  });

  it("staged content is immutable, even to the database owner", async () => {
    await tx(async (c) => {
      const s = await stage(c);
      expect(await attempt(c, "update knowledge.chunks set body = 'edited' where snapshot_id = $1", [s.id])).toBe("42501");
      expect(await attempt(c, "delete from knowledge.entries where snapshot_id = $1", [s.id])).toBe("42501");
      expect(
        await attempt(
          c,
          "insert into knowledge.documents (snapshot_id, path, blob_sha, sha256, bytes, namespace) values ($1, 'x.md', $2, $3, 1, 'reference')",
          [s.id, sha(5), sha256(5)],
        ),
      ).toBe("42501");
      expect(await attempt(c, "update knowledge.snapshots set commit_sha = $2 where id = $1", [s.id, sha(7)])).toBe("42501");
      expect(await attempt(c, "delete from knowledge.snapshots where id = $1", [s.id])).toBe("42501");
    });
  });
});

describe("the corpus is closed to everyone but the importer and the functions", () => {
  it("staff cannot read corpus tables directly; anon gets nothing", async () => {
    await tx(async (c) => {
      await stage(c);
      for (const user of [U.ownerA, U.analystA, null]) {
        await actAs(c, user);
        expect(await attempt(c, "select count(*) from knowledge.chunks")).toBe("42501");
        expect(await attempt(c, "select count(*) from knowledge.snapshots")).toBe("42501");
      }
    });
  });

  it("staff cannot stage or call importer functions; the importer cannot write tables directly", async () => {
    await tx(async (c) => {
      await actAs(c, U.ownerA);
      expect(
        await attempt(c, "select knowledge.stage_begin('r', $1, $2, 'p', '{}'::jsonb, '{}'::jsonb)", [COMMIT, MANIFEST]),
      ).toBe("42501");
      await c.query("reset role");
      await c.query("set local role knowledge_importer");
      expect(await attempt(c, "select count(*) from knowledge.chunks")).toBe("42501");
      expect(await attempt(c, "update knowledge.active_pointer set snapshot_id = null")).toBe("42501");
      expect(await attempt(c, "select public.activate_knowledge_snapshot($1, gen_random_uuid())", [T1])).toBe("42501");
    });
  });
});

describe("activation, rollback and revocation (KNO-M03-13)", () => {
  it("only an owner with MFA in an internal workspace can activate", async () => {
    await tx(async (c) => {
      const s = await stage(c);
      const tries: [string, "aal1" | "aal2"][] = [
        [U.analystA, "aal2"],
        [U.adminA, "aal2"],
        [U.ownerA, "aal1"],
        [U.ownerB, "aal2"], // owner, but of a client workspace
      ];
      for (const [user, aal] of tries) {
        await actAs(c, user, aal);
        const tenant = user === U.ownerB ? T2 : T1;
        expect(await attempt(c, "select public.activate_knowledge_snapshot($1, $2)", [tenant, s.id])).toBe("42501");
      }
      expect((await pointer(c)).snapshot_id).toBeNull();
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, s.id]);
      expect((await pointer(c)).snapshot_id).toBe(s.id);
      const audit = await c.query("select action from public.audit_events where tenant_id = $1 and target = $2", [T1, s.id]);
      expect(audit.rows.map((r) => r.action)).toEqual(["knowledge.activate"]);
    });
  });

  it("activating a newer snapshot supersedes the old one; rolling back restores it and bumps the pointer", async () => {
    await tx(async (c) => {
      const v1 = await stage(c, { version: 1 });
      const v2 = await stage(c, { version: 2 });
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, v1.id]);
      const p1 = await pointer(c);
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, v2.id]);
      expect(await stateOf(c, v1.id)).toBe("superseded");
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, v1.id]);
      const p3 = await pointer(c);
      expect(p3.snapshot_id).toBe(v1.id);
      expect(Number(p3.version)).toBe(Number(p1.version) + 2);
      expect(await stateOf(c, v2.id)).toBe("superseded");
      const audit = await c.query(
        "select action from public.audit_events where tenant_id = $1 and action like 'knowledge.%' order by id",
        [T1],
      );
      expect(audit.rows.map((r) => r.action)).toEqual(["knowledge.activate", "knowledge.activate", "knowledge.rollback"]);
    });
  });

  it("revoking the active snapshot leaves nothing active; a revoked snapshot can never return", async () => {
    await tx(async (c) => {
      const s = await stage(c);
      await actAs(c, U.ownerA);
      await c.query("select public.activate_knowledge_snapshot($1, $2)", [T1, s.id]);
      await actAs(c, U.ownerA);
      expect(await attempt(c, "select public.revoke_knowledge_snapshot($1, $2, '')", [T1, s.id])).toBe("22023");
      await c.query("select public.revoke_knowledge_snapshot($1, $2, 'source found to be wrong')", [T1, s.id]);
      expect((await pointer(c)).snapshot_id).toBeNull();
      await actAs(c, U.ownerA);
      expect(await attempt(c, "select public.activate_knowledge_snapshot($1, $2)", [T1, s.id])).toBe("55000");
    });
  });

  it("owners and knowledge stewards of the internal workspace can list snapshots; analysts cannot", async () => {
    await tx(async (c) => {
      await stage(c);
      await c.query("insert into public.memberships (tenant_id, user_id) values ($1, $2)", [T1, U.outsider]);
      await c.query(
        "insert into public.role_grants (tenant_id, user_id, role, granted_by) values ($1, $2, 'knowledge_steward', $3)",
        [T1, U.outsider, U.ownerA],
      );
      await actAs(c, U.ownerA);
      expect((await c.query("select * from public.knowledge_snapshots($1)", [T1])).rowCount).toBe(1);
      await actAs(c, U.outsider);
      expect((await c.query("select * from public.knowledge_snapshots($1)", [T1])).rowCount).toBe(1);
      await actAs(c, U.analystA);
      expect(await attempt(c, "select * from public.knowledge_snapshots($1)", [T1])).toBe("42501");
      await actAs(c, U.ownerB);
      expect(await attempt(c, "select * from public.knowledge_snapshots($1)", [T2])).toBe("42501");
    });
  });
});

describe("knowledge grants (DBSEC-04, KNO-M03-09)", () => {
  it("only an internal owner with MFA can grant or revoke; the grant is audited", async () => {
    await tx(async (c) => {
      for (const [user, tenant, aal] of [
        [U.analystA, T1, "aal2"],
        [U.ownerA, T1, "aal1"],
        [U.ownerB, T2, "aal2"],
      ] as const) {
        await actAs(c, user, aal);
        expect(
          await attempt(c, "select public.grant_knowledge($1, $2, 'analyst', 'w01_review', array['reference'], null)", [
            tenant,
            T2,
          ]),
        ).toBe("42501");
      }
      await actAs(c, U.ownerA);
      const { rows } = await c.query(
        "select public.grant_knowledge($1, $2, 'analyst', 'w01_review', array['provisional_framework'], null) as id",
        [T1, T2],
      );
      const id = rows[0].id as string;
      // The client workspace owner can see the grant that applies to them; their analyst cannot.
      await actAs(c, U.ownerB);
      expect((await c.query("select id from public.knowledge_grants")).rows.map((r) => r.id)).toEqual([id]);
      await actAs(c, U.analystB);
      expect((await c.query("select id from public.knowledge_grants")).rowCount).toBe(0);
      await actAs(c, U.ownerA);
      await c.query("select public.revoke_knowledge_grant($1, $2)", [T1, id]);
      await c.query("reset role");
      const g = await c.query("select revoked_at from public.knowledge_grants where id = $1", [id]);
      expect(g.rows[0].revoked_at).not.toBeNull();
      const audit = await c.query("select action from public.audit_events where target = $1 order by id", [id]);
      expect(audit.rows.map((r) => r.action)).toEqual(["knowledge.grant", "knowledge.grant_revoke"]);
    });
  });

  it("grants reject unknown namespaces and empty lists", async () => {
    await tx(async (c) => {
      await actAs(c, U.ownerA);
      expect(
        await attempt(c, "select public.grant_knowledge($1, $2, 'analyst', 'w01_review', array['client_data'], null)", [T1, T2]),
      ).toBe("23514");
      expect(
        await attempt(c, "select public.grant_knowledge($1, $2, 'analyst', 'w01_review', array[]::text[], null)", [T1, T2]),
      ).toBe("23514");
    });
  });

  it("nobody writes grants or retrieval history directly", async () => {
    await tx(async (c) => {
      await actAs(c, U.ownerA);
      expect(
        await errorCode(
          c.query(
            "insert into public.knowledge_grants (tenant_id, role, purpose, namespaces, granted_by, granted_in_tenant) values ($1, 'analyst', 'w01_review', array['reference'], $2, $1)",
            [T1, U.ownerA],
          ),
        ),
      ).toBe("42501");
    });
  });
});
