import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Structure checks for the draft knowledge test questions (M0-07 section 2).
// These check the file is usable, not that the labels are right; the owner checks that.
const file = fileURLToPath(new URL("../../eval/knowledge-gold/dev-v0.json", import.meta.url));
const doc = JSON.parse(readFileSync(file, "utf8")) as {
  questions: { id: string; stratum: string; query: string; ids: string[]; expected_ids: string[]; expected_outcome: string; note: string }[];
  holdout: string;
};
const VALID_ID = /^(TWS-DT-(\d{3})|TWS-(\d{3})|EXP-(\d{3})|RES-(\d{3}))$/;
const exists = (id: string) => {
  const m = VALID_ID.exec(id);
  if (!m) return false;
  const [, , dt, tws, exp, res] = m;
  const n = Number(dt ?? tws ?? exp ?? res);
  return n >= 1 && n <= (dt ? 114 : tws ? 742 : exp ? 721 : 81); // RC.10 baseline counts
};

describe("knowledge test questions (draft)", () => {
  const q = doc.questions;
  it("has 60 uniquely numbered questions across the four groups", () => {
    expect(q).toHaveLength(60);
    expect(new Set(q.map((x) => x.id)).size).toBe(60);
    q.forEach((x, k) => expect(x.id).toBe(`KQ-${String(k + 1).padStart(3, "0")}`));
    const count = (s: string) => q.filter((x) => x.stratum === s).length;
    expect([count("exact_id"), count("concept"), count("missing_or_conflicting"), count("status_permission")]).toEqual([12, 30, 10, 8]);
  });
  it("every expected answer is a real entry in the pinned library", () => {
    for (const x of q) for (const id of x.expected_ids) expect(exists(id), `${x.id} ${id}`).toBe(true);
  });
  it("outcomes are consistent with the expected answers", () => {
    for (const x of q) {
      expect(["answer", "abstain", "missing", "partial", "unauthorized"]).toContain(x.expected_outcome);
      expect(x.query.length > 0 || x.ids.length > 0, x.id).toBe(true);
      expect(x.query.length).toBeLessThanOrEqual(500);
      if (["abstain", "missing", "unauthorized"].includes(x.expected_outcome)) expect(x.expected_ids, x.id).toEqual([]);
      if (x.stratum === "concept") expect(x.expected_ids.length, x.id).toBeGreaterThan(0);
    }
  });
  it("keeps the holdout out of the repository", () => {
    expect(doc.holdout).toMatch(/outside this repository/);
  });
});
