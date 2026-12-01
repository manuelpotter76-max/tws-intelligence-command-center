import { describe, expect, it } from "vitest";
import { checkCounts, parseDocument, PARSER_VERSION } from "@/knowledge/parse";

// Synthetic fixtures only. KNO-M03-03, 06, 07 and chunk/citation spans.
const SHA = "a".repeat(40);
const enc = new TextEncoder();

function bytesOf(text: string, start: number, end: number): string {
  return new TextDecoder().decode(enc.encode(text).slice(start, end));
}

const DOCTRINE = [
  "# 02 Marketing Doctrine",
  "",
  "Version: 1.0 | Status: provisional, owner review pending",
  "",
  "- TWS-001: Understand beliefs – reduce resistance.",
  "- TWS-002: Research precedes creative. [Recovered paraphrase; original wording pending.]",
  "",
  "## Research 022 draft principles",
  "",
  "| ID | Principle |",
  "|---|---|",
  "| TWS-003 | Evaluate creativity through relevance. |",
  "",
  "```",
  "- TWS-999: inside a code fence, not a definition",
  "```",
].join("\n");

const EXPERIMENTS = [
  "# 05 Experiment Register",
  "",
  "| ID | Comparison | Primary metric | Status |",
  "|---|---|---|---|",
  "| EXP-001 | A vs B | CAC | Proposed |",
  "| EXP-002 | C vs D | Pending original recovery | Proposed; recovered paraphrase |",
  "",
  "| EXP-003 | Validated winner vs control | Revenue | Proposed |",
].join("\n");

const RESEARCH = [
  "# 01 Master Research Register",
  "",
  "## Research 001: Foundations",
  "Self-generated reasons may reduce resistance. Mentions TWS-001 and EXP-001.",
  "",
  "Status: condensed prior research; source verification pending",
  "",
  "## Research 002: Next",
  "Text.",
  "",
  "### Research 014: Drucker",
  "Archive: [index](x.md). Status: provisional, condensed.",
].join("\n");

const TOOLS = [
  "# Toolkit",
  "",
  "## TWS-DT-074 Conversion Path Review (D18)",
  "Purpose: check a click-to-call link exists. See Research 022.",
  "",
  "## TWS-DT-075 Next Tool",
  "Body.",
].join("\n");

describe("parseDocument entries (KNO-M03-03)", () => {
  const d = parseDocument("doctrine/marketing-doctrine.md", SHA, DOCTRINE);

  it("finds bullet and table doctrine, ignores fenced code", () => {
    expect(d.entries.map((e) => e.id)).toEqual(["TWS-001", "TWS-002", "TWS-003"]);
  });

  it("spans reproduce the original text byte for byte, including multibyte characters", () => {
    for (const e of d.entries) expect(bytesOf(DOCTRINE, e.startByte, e.endByte)).toBe(e.text);
    expect(d.entries[0]!.startLine).toBe(5);
    expect(d.entries[2]!.tableHeader).toBe("| ID | Principle |");
    expect(d.entries[2]!.headingPath).toEqual(["02 Marketing Doctrine", "Research 022 draft principles"]);
  });

  it("keeps the document status and labels doctrine as provisional", () => {
    expect(d.docStatus).toBe("Status: provisional, owner review pending");
    expect(d.entries.every((e) => e.evidence === "provisional_doctrine")).toBe(true);
  });
});

describe("source limitations travel with entries (KNO-M03-07)", () => {
  it("recovered paraphrase note on a doctrine entry", () => {
    const d = parseDocument("doctrine/marketing-doctrine.md", SHA, DOCTRINE);
    expect(d.entries[1]!.limitations).toEqual(["Recovered paraphrase; original wording pending."]);
    expect(d.entries[0]!.limitations).toEqual([]);
  });

  it("condensed research status, including mid-line status", () => {
    const d = parseDocument("knowledge-library/research-register.md", SHA, RESEARCH);
    const by = Object.fromEntries(d.entries.map((e) => [e.id, e]));
    expect(by["RES-001"]!.limitations).toContain("Status: condensed prior research; source verification pending");
    expect(by["RES-014"]!.limitations).toContain("Status: provisional, condensed.");
  });

  it("recovery flags in experiment table cells", () => {
    const d = parseDocument("experiments/marketing-experiment-register.md", SHA, EXPERIMENTS);
    expect(d.entries[1]!.limitations).toEqual(["Pending original recovery", "Proposed; recovered paraphrase"]);
  });
});

describe("experiments (KNO-M03-06)", () => {
  const d = parseDocument("experiments/marketing-experiment-register.md", SHA, EXPERIMENTS);

  it("rows after a blank line keep the table header", () => {
    expect(d.entries.map((e) => e.id)).toEqual(["EXP-001", "EXP-002", "EXP-003"]);
    expect(d.entries[2]!.tableHeader).toBe("| ID | Comparison | Primary metric | Status |");
  });

  it("a proposed experiment is never classed as a measured result, whatever its wording", () => {
    expect(d.entries.every((e) => e.evidence === "proposed_experiment")).toBe(true);
    expect(d.entries[2]!.text).toContain("Validated winner");
    expect(d.entries[2]!.evidence).toBe("proposed_experiment");
  });
});

describe("research and tool sections", () => {
  it("a research section ends before the next heading of the same level", () => {
    const d = parseDocument("knowledge-library/research-register.md", SHA, RESEARCH);
    const r1 = d.entries.find((e) => e.id === "RES-001")!;
    expect(r1.startLine).toBe(3);
    expect(r1.endLine).toBe(6);
    expect(r1.kind).toBe("research");
  });

  it("tool headings become entries with framework evidence", () => {
    const d = parseDocument("methodology/milestone-6f-1-customer-acquisition-intelligence-toolkit.md", SHA, TOOLS);
    expect(d.entries.map((e) => [e.id, e.kind, e.evidence])).toEqual([
      ["TWS-DT-074", "tool", "provisional_framework"],
      ["TWS-DT-075", "tool", "provisional_framework"],
    ]);
  });
});

describe("chunks", () => {
  it("cover the document, record mentions and contained entries", () => {
    const d = parseDocument("knowledge-library/research-register.md", SHA, RESEARCH);
    const c = d.chunks.find((x) => x.entryIds.includes("RES-001"))!;
    expect(c.mentions).toEqual(expect.arrayContaining(["EXP-001", "RES-001", "TWS-001"]));
    expect(bytesOf(RESEARCH, c.startByte, c.endByte)).toBe(c.text);
  });

  it("split large tables at row boundaries and repeat the header", () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| EXP-${String(i + 1).padStart(3, "0")} | Option ${i} vs control | CAC | Proposed |`);
    const text = ["# Reg", "", "| ID | Comparison | Primary metric | Status |", "|---|---|---|---|", ...rows].join("\n");
    const d = parseDocument("experiments/marketing-experiment-register.md", SHA, text, 300);
    expect(d.chunks.length).toBeGreaterThan(3);
    for (const c of d.chunks.slice(1)) expect(c.text.startsWith("| ID | Comparison")).toBe(true);
    const all = d.chunks.flatMap((c) => c.entryIds);
    expect(new Set(all).size).toBe(200);
    expect(all.length).toBe(200);
  });

  it("never cuts a line, even when one line is larger than the target", () => {
    const long = "word ".repeat(2000).trim();
    const d = parseDocument("methodology/x.md", SHA, `# T\n\n${long}\n`, 100);
    expect(d.chunks.some((c) => c.text.includes(long))).toBe(true);
    expect(d.chunks.every((c) => c.text.split("\n").every((l) => l === long || l.length < 50))).toBe(true);
  });

  it("chunk IDs are stable for the same source and change with the source version", () => {
    const a = parseDocument("doctrine/marketing-doctrine.md", SHA, DOCTRINE).chunks.map((c) => c.chunkId);
    const b = parseDocument("doctrine/marketing-doctrine.md", SHA, DOCTRINE).chunks.map((c) => c.chunkId);
    const c = parseDocument("doctrine/marketing-doctrine.md", "b".repeat(40), DOCTRINE).chunks.map((x) => x.chunkId);
    expect(a).toEqual(b);
    expect(a.some((id, i) => id === c[i])).toBe(false);
    expect(PARSER_VERSION).toMatch(/^kno-parse-/);
  });
});

describe("checkCounts (KNO-M03-03)", () => {
  const docs = [
    parseDocument("doctrine/marketing-doctrine.md", SHA, DOCTRINE),
    parseDocument("experiments/marketing-experiment-register.md", SHA, EXPERIMENTS),
    parseDocument("knowledge-library/research-register.md", SHA, RESEARCH),
    parseDocument("research/phase-04/research-001-copy.md", SHA, "# Research 001: Archive copy\nStatus: condensed archive\n"),
    parseDocument("methodology/milestone-6f-1-toolkit.md", SHA, TOOLS),
  ];

  it("passes when counts match; research may have several sources", () => {
    const r = checkCounts(docs, { doctrine: 3, experiment: 3, research: 3, tool: 2 });
    expect(r.problems).toEqual([]);
    expect(r.researchSources["RES-001"]).toBe(2);
  });

  it("fails on a lost ID", () => {
    const r = checkCounts(docs, { doctrine: 4, experiment: 3, research: 3, tool: 2 });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toContain("doctrine: expected 4");
  });

  it("fails on a duplicated doctrine definition", () => {
    const dup = parseDocument("doctrine/extra.md", SHA, "- TWS-001: Again.\n");
    const r = checkCounts([...docs, dup], { doctrine: 3, experiment: 3, research: 3, tool: 2 });
    expect(r.duplicates.map((d) => d.id)).toEqual(["TWS-001"]);
    expect(r.ok).toBe(false);
  });
});
