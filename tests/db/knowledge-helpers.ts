import type pg from "pg";
import { parseDocument, PARSER_VERSION, type ParsedDocument } from "@/knowledge/parse";
import { batches, chunkRows, documentRows, entryRows } from "@/knowledge/rows";
import { pool } from "./helpers";

// Shared fixtures for knowledge DB tests. Synthetic corpus only.

export const COMMIT = "c".repeat(40);
export const MANIFEST = "d".repeat(40);
export const sha = (n: number) => n.toString(16).padStart(40, "0");
export const sha256 = (n: number) => n.toString(16).padStart(64, "0");

export const CORPUS: Record<string, string> = {
  "doctrine/marketing-doctrine.md":
    "# Doctrine\n\nStatus: provisional\n\n- TWS-001: Make it easy to call. [Recovered paraphrase; original wording pending.]\n- TWS-002: Test before scaling.\n",
  "experiments/marketing-experiment-register.md":
    "# Experiments\n\n| ID | Comparison | Primary metric | Status |\n|---|---|---|---|\n| EXP-001 | Click-to-call vs none | Calls | Proposed |\n",
  "knowledge-library/research-register.md":
    "# Register\n\n## Research 001: Mobile calling friction\nPhone links reduce friction on mobile.\n\nStatus: condensed prior research; source verification pending\n",
  "methodology/milestone-6f-1-customer-acquisition-intelligence-toolkit.md":
    "# Toolkit\n\n## TWS-DT-074 Conversion Path Review (D18)\nCheck that a click-to-call link exists on mobile pages.\n",
};
export const EXPECTED = { doctrine: 2, experiment: 1, research: 1, tool: 1 };

export function parsed(version = 1): ParsedDocument[] {
  return Object.entries(CORPUS).map(([path, text], i) => parseDocument(path, sha(version * 100 + i), text));
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    return await fn(c);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

export async function actAs(c: pg.PoolClient, user: string | null, aal: "aal1" | "aal2" = "aal2") {
  await c.query("reset role");
  await c.query(user ? "set local role authenticated" : "set local role anon");
  await c.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify(user ? { sub: user, role: "authenticated", aal } : { role: "anon" }),
  ]);
}

/** Stage a corpus as the restricted importer role. Returns snapshot id and final state. */
export async function stage(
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
  const files = docs.map((d, i) => ({ path: d.path, blobSha: sha(i + 1), sha256: sha256(i + 1), bytes: 100 }));
  await c.query("select knowledge.stage_documents($1, $2)", [id, JSON.stringify(documentRows(files, docs))]);
  for (const part of batches(entryRows(docs), 3)) {
    await c.query("select knowledge.stage_entries($1, $2)", [id, JSON.stringify(part)]);
  }
  for (const part of batches(chunkRows(docs), 3)) {
    await c.query("select knowledge.stage_chunks($1, $2)", [id, JSON.stringify(part)]);
  }
  const fin = await c.query("select knowledge.stage_finish($1) as state", [id]);
  await c.query("reset role");
  return { id, state: fin.rows[0].state as string };
}

export const pointer = async (c: pg.PoolClient) => {
  await c.query("reset role");
  const { rows } = await c.query("select snapshot_id, version from knowledge.active_pointer");
  return rows[0] as { snapshot_id: string | null; version: string };
};
export const stateOf = async (c: pg.PoolClient, id: string) => {
  await c.query("reset role");
  return (await c.query("select state from knowledge.snapshots where id = $1", [id])).rows[0].state as string;
};

