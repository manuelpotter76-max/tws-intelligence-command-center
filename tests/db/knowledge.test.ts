import type pg from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { parseDocument, PARSER_VERSION, type ParsedDocument } from "@/knowledge/parse";
import { attempt, errorCode, pool, seed, T1, T2, U } from "./helpers";

// M2 knowledge storage, lifecycle and grants. Synthetic corpus only.
// KNO-M03-02 (DB side), KNO-M03-09 (grant revocation), KNO-M03-13 (rollback), DBSEC-04/05.

const COMMIT = "c".repeat(40);
const MANIFEST = "d".repeat(40);
const sha = (n: number) => n.toString(16).padStart(40, "0");
const sha256 = (n: number) => n.toString(16).padStart(64, "0");

const CORPUS: Record<string, string> = {
  "doctrine/marketing-doctrine.md":
    "# Doctrine\n\nStatus: provisional\n\n- TWS-001: Make it easy to call. [Recovered paraphrase; original wording pending.]\n- TWS-002: Test before scaling.\n",
  "experiments/marketing-experiment-register.md":
    "# Experiments\n\n| ID | Comparison | Primary metric | Status |\n|---|---|---|---|\n| EXP-001 | Click-to-call vs none | Calls | Proposed |\n",
  "knowledge-library/research-register.md":
    "# Register\n\n## Research 001: Mobile calling friction\nPhone links reduce friction on mobile.\n\nStatus: condensed prior research; source verification pending\n",
  "methodology/milestone-6f-1-customer-acquisition-intelligence-toolkit.md":
    "# Toolkit\n\n## TWS-DT-074 Conversion Path Review (D18)\nCheck that a click-to-call link exists on mobile pages.\n",
};
const EXPECTED = { doctrine: 2, experiment: 1, research: 1, tool: 1 };

function parsed(version = 1): ParsedDocument[] {
  return Object.entries(CORPUS).map(([path, text], i) => parseDocument(path, sha(version * 100 + i), text));
}

async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    return await fn(c);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

async function actAs(c: pg.PoolClient, user: string | null, aal: "aal1" | "aal2" = "aal2") {
  await c.query("reset role");
  await c.query(user ? "set local role authenticated" : "set local role anon");
  await c.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify(user ? { sub: user, role: "authenticated", aal } : { role: "anon" }),
  ]);
}

/** Stage a corpus as the restricted importer role. Returns snapshot id and final state. */
async function stage(
  c: pg.PoolClient,
  opts: { version?: number; expected?: typeof EXPECTED; docs?: ParsedDocument[] } = {},
): Promise<{ id: string; state: string }> {
  const docs = opts.docs ?? parsed(opts.version ?? 1);
  await c.query("reset role");
  await c.query("set local role knowledge_importer");
  const { rows } = await c.query(
    "select knowledge.stage_begin($1, $2, $3, $4, $5, '{}'::jsonb) as id",
    ["fixture/repo", COMMIT, MANIFEST, PARSER_VERSION, JSON.stringify(opts.expected ?? EXPECTED)],
  );
  const id = rows[0].id as string;
  await c.query("select knowledge.stage_documents($1, $2)", [
    id,
    JSON.stringify(
      docs.map((d, i) => ({
        path: d.path,
        blob_sha: sha(i + 1),
        sha256: sha256(i + 1),
        bytes: 100,
        title: d.title,
        doc_status: d.docStatus,
        namespace: d.evidence,
      })),
    ),
  ]);
  const entries = docs.flatMap((d) =>
    d.entries.map((e) => ({
      entry_id: e.id,
      kind: e.kind,
      namespace: e.evidence,
      path: e.path,
      heading_path: e.headingPath,
      start_line: e.startLine,
      end_line: e.endLine,
      start_byte: e.startByte,
      end_byte: e.endByte,
      body: e.text,
      table_header: e.tableHeader ?? null,
      limitations: e.limitations,
    })),
  );
  await c.query("select knowledge.stage_entries($1, $2)", [id, JSON.stringify(entries)]);
  const chunks = docs.flatMap((d) =>
    d.chunks.map((k) => ({
      chunk_id: k.chunkId,
      path: k.path,
      heading_path: k.headingPath,
      start_line: k.startLine,
      end_line: k.endLine,
      start_byte: k.startByte,
      end_byte: k.endByte,
      body: k.text,
      approx_tokens: k.approxTokens,
      entry_ids: k.entryIds,
      mentions: k.mentions,
    })),
  );
  await c.query("select knowledge.stage_chunks($1, $2)", [id, JSON.stringify(chunks)]);
  const fin = await c.query("select knowledge.stage_finish($1) as state", [id]);
  await c.query("reset role");
  return { id, state: fin.rows[0].state as string };
}

const pointer = async (c: pg.PoolClient) => {
  await c.query("reset role");
  const { rows } = await c.query("select snapshot_id, version from knowledge.active_pointer");
  return rows[0] as { snapshot_id: string | null; version: string };
};
const stateOf = async (c: pg.PoolClient, id: string) => {
  await c.query("reset role");
  return (await c.query("select state from knowledge.snapshots where id = $1", [id])).rows[0].state as string;
};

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
