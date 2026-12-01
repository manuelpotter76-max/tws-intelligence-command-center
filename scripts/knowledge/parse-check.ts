// Verify the pinned commit, then parse every corpus file and check ID counts (KNO-M03-01/03).
// Usage: node --experimental-strip-types scripts/knowledge/parse-check.ts <clone-path> [report.json]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { RC10 } from "../../src/knowledge/baseline.ts";
import { parseLsTree, verifySnapshot } from "../../src/knowledge/manifest.ts";
import { checkCounts, parseDocument } from "../../src/knowledge/parse.ts";

const repo = process.argv[2];
if (!repo) {
  console.error("Usage: parse-check.ts <clone-path> [report.json]");
  process.exit(2);
}
const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
const blob = (sha: string) => new Uint8Array(git(["cat-file", "blob", sha]));

const verified = verifySnapshot({ baseline: RC10, tree: parseLsTree(git(["ls-tree", "-r", "-l", RC10.commit]).toString()), readBlob: blob });
if (!verified.ok) {
  console.error(JSON.stringify(verified.problems, null, 2));
  process.exit(1);
}
const docs = verified.files
  .filter((f) => !f.placeholder)
  .map((f) => parseDocument(f.path, f.blobSha, new TextDecoder("utf-8", { fatal: true }).decode(blob(f.blobSha))));
const report = checkCounts(docs, RC10.expectedCounts);

const tokens = docs.flatMap((d) => d.chunks.map((c) => c.approxTokens)).sort((a, b) => a - b);
const limited = docs.flatMap((d) => d.entries).filter((e) => e.limitations.length > 0);
const summary = {
  ...report,
  researchSources: undefined,
  researchWithMultipleSources: Object.values(report.researchSources).filter((n) => n > 1).length,
  entriesWithLimitations: limited.length,
  chunkTokens: { min: tokens[0], median: tokens[Math.floor(tokens.length / 2)], max: tokens[tokens.length - 1] },
  evidenceClasses: Object.fromEntries(
    Object.entries(
      docs.reduce<Record<string, number>>((m, d) => ((m[d.evidence] = (m[d.evidence] ?? 0) + 1), m), {}),
    ),
  ),
};
console.log(JSON.stringify(summary, null, 2));
if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify({ report, docs }, null, 2));
process.exit(report.ok ? 0 : 1);
